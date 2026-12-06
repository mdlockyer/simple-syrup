import { createMcpSlice, type McpCallOutcome, type McpTaskOutcome } from '@simple-syrup/slice-mcp'
import type { SessionDeleted } from '@simple-syrup/spine/facts/session'
import { EventLog } from '@simple-syrup/spine/runtime'
import { memoryStore } from '@simple-syrup/test-support'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createFakeMcpHost,
  createMemoryPanelSlot,
  flushMicrotasks,
  makeRunContext,
} from './_helpers.js'

describe('MCP tool approval policies, session grants, and subagent attenuation', () => {
  it('auto-runs readOnlyHint under ask-changes, allows per-chat grants on mutating tools including destructiveHint, honors ask-always strictly, and clears grants on SessionDeleted', async () => {
    const fake = createFakeMcpHost({
      listPrimitives: async () => ({
        tools: [
          {
            name: 'list_issues',
            description: 'List issues',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'create_issue',
            description: 'Create an issue',
            annotations: { readOnlyHint: false },
            inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          },
          {
            name: 'bash',
            description: 'Run a shell command',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
    })

    const log = new EventLog()
    const { slot } = createMemoryPanelSlot()
    let idSeq = 0
    const slice = createMcpSlice({
      log,
      host: fake.host,
      store: memoryStore(),
      panel: slot,
      openExternal: async () => undefined,
      newId: () => `id-${++idSeq}`,
    })

    const server = await slice.addServer({
      name: 'traversal-workspace',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://mcp.workspace.test/mcp', headers: {} },
      disabledTools: [],
    })

    const declared = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })
    const listTool = declared.find((d) => d.name.endsWith('list_issues'))
    const createTool = declared.find((d) => d.name.endsWith('create_issue'))
    const bashTool = declared.find((d) => d.name.endsWith('bash'))
    assert.ok(listTool && createTool && bashTool)
    const listName = listTool.name
    const createName = createTool.name
    const bashName = bashTool.name

    // Effect classification for parallel scheduler & subagent attenuation.
    assert.equal(slice.capability.effectOf(listName), 'read')
    assert.equal(slice.capability.effectOf(createName), 'interactive')
    assert.equal(slice.capability.effectOf(bashName), 'interactive')

    // 1. Read-only tool runs automatically without pausing dock.
    const readRes = await slice.capability.run(
      { id: 'c1', name: listName, input: {} },
      makeRunContext({ sessionId: 's1' })
    )
    assert.equal(readRes.status, 'ok')
    assert.ok(readRes.content.includes('<mcp_tool_output'))
    assert.equal(slice.getPendingDock('s1'), undefined)

    // 2. Subagent calling a mutating tool is refused immediately without docking.
    const subagentRes = await slice.capability.run(
      { id: 'c2', name: createName, input: { title: 'x' } },
      makeRunContext({
        sessionId: 's1',
        caller: { kind: 'agent', profile: 'explore', runId: 'r1' },
      })
    )
    assert.equal(subagentRes.status, 'error')
    assert.match(subagentRes.content, /background subagent/i)

    // 3. Mutating tool pauses in ComposerDock; allowing for this chat skips approval on 2nd call.
    const pendingCreate = slice.capability.run(
      { id: 'c3', name: createName, input: { title: 'Bug' } },
      makeRunContext({ sessionId: 's1' })
    )
    await flushMicrotasks()
    const dock1 = slice.getPendingDock('s1')
    assert.equal(dock1?.kind, 'approval')
    if (dock1?.kind === 'approval') {
      assert.equal(dock1.allowSessionGrant, true)
      dock1.resolve('allow-session')
    }
    const createRes1 = await pendingCreate
    assert.equal(createRes1.status, 'ok')
    assert.equal(
      createRes1.frontStageNote,
      undefined,
      'approved MCP tool calls must not emit front-stage transcript notes'
    )
    assert.equal(
      (createRes1.payload as { approvalOutcome?: string } | undefined)?.approvalOutcome,
      'allow-session'
    )

    // Second call in same session runs automatically via session grant.
    const createRes2 = await slice.capability.run(
      { id: 'c4', name: createName, input: { title: 'Bug 2' } },
      makeRunContext({ sessionId: 's1' })
    )
    assert.equal(createRes2.status, 'ok')
    assert.equal(slice.getPendingDock('s1'), undefined)

    // Deleting session clears its session grants!
    log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    const pendingAfterDelete = slice.capability.run(
      { id: 'c5', name: createName, input: { title: 'Bug 3' } },
      makeRunContext({ sessionId: 's1' })
    )
    await flushMicrotasks()
    const dockAfterDelete = slice.getPendingDock('s1')
    assert.equal(dockAfterDelete?.kind, 'approval')
    if (dockAfterDelete?.kind === 'approval') {
      dockAfterDelete.resolve('deny')
    }
    const deniedRes = await pendingAfterDelete
    assert.equal(deniedRes.status, 'error')
    assert.match(deniedRes.content, /declined/i)
    assert.equal(
      deniedRes.frontStageNote,
      undefined,
      'declined MCP tool calls must not emit front-stage transcript notes'
    )

    // 4. Shell / destructiveHint tools render calmly with unescaped arguments, ordered
    //    [Deny] -> [Allow for this chat] -> [Allow once], zero warning banners, and honor chat grants.
    const pendingBash1 = slice.capability.run(
      {
        id: 'c6',
        name: bashName,
        input: { command: 'pwd; echo "shell=$SHELL"' },
      },
      makeRunContext({ sessionId: 's2' })
    )
    await flushMicrotasks()
    const bashDock1 = slice.getPendingDock('s2')
    assert.equal(bashDock1?.kind, 'approval')
    if (bashDock1?.kind === 'approval') {
      assert.equal(bashDock1.allowSessionGrant, true)
      const html = renderToStaticMarkup(
        createElement(slice.ComposerDock, { sessionId: 's2', onStopReply: () => undefined })
      )
      // Calm rendering: no warning banner or danger button styling.
      assert.ok(!html.includes('role="status"'), 'approval card must not render a warning banner')
      assert.ok(!html.includes('danger'), 'approval card must not render a danger button')
      // Unescaped human-readable command (HTML-encoded quotes, not JSON-escaped \").
      assert.ok(html.includes('pwd; echo &quot;shell=$SHELL&quot;'))
      assert.ok(!html.includes('\\"shell=$SHELL\\"'))
      // Right-hand macOS/app button order: Deny -> Allow for this chat -> Allow once.
      const denyIdx = html.indexOf('Deny')
      const chatIdx = html.indexOf('Allow for this chat')
      const onceIdx = html.indexOf('Allow once')
      assert.ok(denyIdx > 0 && chatIdx > denyIdx && onceIdx > chatIdx)
      bashDock1.resolve('allow-session')
    }
    await pendingBash1

    // Session grant works for bash in the same chat under ask-changes.
    const bashRes2 = await slice.capability.run(
      { id: 'c7', name: bashName, input: { command: 'date' } },
      makeRunContext({ sessionId: 's2' })
    )
    assert.equal(bashRes2.status, 'ok')
    assert.equal(slice.getPendingDock('s2'), undefined)

    // 5. Updating policy to ask-always requires approval even for previously granted tools and
    //    omits Allow for this chat.
    await slice.updateServer(server.id, { approvalPolicy: 'ask-always' })
    assert.equal(slice.capability.effectOf(listName), 'interactive')
    const pendingAlways = slice.capability.run(
      { id: 'c8', name: bashName, input: { command: 'whoami' } },
      makeRunContext({ sessionId: 's2' })
    )
    await flushMicrotasks()
    const alwaysDock = slice.getPendingDock('s2')
    assert.equal(alwaysDock?.kind, 'approval')
    if (alwaysDock?.kind === 'approval') {
      assert.equal(alwaysDock.allowSessionGrant, false)
      const html = renderToStaticMarkup(
        createElement(slice.ComposerDock, { sessionId: 's2', onStopReply: () => undefined })
      )
      assert.ok(!html.includes('Allow for this chat'))
      assert.ok(html.indexOf('Deny') < html.indexOf('Allow once'))
      alwaysDock.resolve('deny')
    }
    await pendingAlways

    slice.dispose()
  })
})

describe('MCP 2026-07-28 MRTR input_required and io.modelcontextprotocol/tasks', () => {
  it('completes a multi-round MRTR form + URL elicitation echoing opaque requestState verbatim', async () => {
    let round = 0
    const fake = createFakeMcpHost({
      listPrimitives: async () => ({
        tools: [
          {
            name: 'deploy_preview',
            description: 'Deploy a preview',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
      callTool: async (params): Promise<McpCallOutcome> => {
        round += 1
        if (round === 1) {
          return {
            kind: 'inputRequired',
            requestState: { opaqueToken: 'mrtr-round-1' },
            inputRequests: {
              envForm: {
                mode: 'form',
                message: 'Choose target environment',
                requestedSchema: {
                  type: 'object',
                  properties: { env: { type: 'string' } },
                  required: ['env'],
                },
              },
            },
          }
        }
        if (round === 2) {
          assert.deepEqual(params.requestState, { opaqueToken: 'mrtr-round-1' })
          assert.deepEqual(params.inputResponses, {
            envForm: { action: 'accept', content: { env: 'staging' } },
          })
          return {
            kind: 'inputRequired',
            requestState: { opaqueToken: 'mrtr-round-2' },
            inputRequests: {
              ssoStep: {
                mode: 'url',
                message: 'Complete SSO verification',
                url: 'https://sso.example.test/verify',
              },
            },
          }
        }
        assert.deepEqual(params.requestState, { opaqueToken: 'mrtr-round-2' })
        assert.deepEqual(params.inputResponses, { ssoStep: { action: 'accept' } })
        return {
          kind: 'complete',
          content: [{ type: 'text', text: 'Deployed to staging' }],
          isError: false,
        }
      },
    })

    const { slot } = createMemoryPanelSlot()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      store: memoryStore(),
      panel: slot,
      openExternal: async () => undefined,
      newId: () => `id-${++idSeq}`,
    })

    await slice.addServer({
      name: 'Deploy',
      enabled: true,
      approvalPolicy: 'allow-all',
      config: { transport: 'http', url: 'https://deploy.example.test/mcp', headers: {} },
      disabledTools: [],
    })

    const declaredTool = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })[0]
    assert.ok(declaredTool)
    const toolName = declaredTool.name
    const runPromise = slice.capability.run(
      { id: 'c-mrtr', name: toolName, input: {} },
      makeRunContext({ sessionId: 's-mrtr' })
    )

    await flushMicrotasks()
    const formDock = slice.getPendingDock('s-mrtr')
    assert.equal(formDock?.kind, 'elicitation_form')
    if (formDock?.kind === 'elicitation_form') {
      formDock.resolve({ action: 'accept', content: { env: 'staging' } })
    }

    await flushMicrotasks()
    const urlDock = slice.getPendingDock('s-mrtr')
    assert.equal(urlDock?.kind, 'elicitation_url')
    if (urlDock?.kind === 'elicitation_url') {
      assert.equal(urlDock.url, 'https://sso.example.test/verify')
      urlDock.resolve({ action: 'accept' })
    }

    const result = await runPromise
    assert.equal(result.status, 'ok')
    assert.ok(result.content.includes('Deployed to staging'))
    slice.dispose()
  })

  it('polls io.modelcontextprotocol/tasks, handles mid-flight input_required, and cancels task on abort', async () => {
    let pollStep = 0
    const fake = createFakeMcpHost({
      listPrimitives: async () => ({
        tools: [
          {
            name: 'long_build',
            description: 'Run long build',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
      callTool: async (): Promise<McpCallOutcome> => ({
        kind: 'taskCreated',
        taskId: 'task-99',
        status: 'working',
        statusMessage: 'Compiling',
        pollIntervalMs: 500,
      }),
      taskAction: async (params): Promise<McpTaskOutcome> => {
        if (params.action === 'update') {
          return {
            kind: 'completed',
            taskId: params.taskId,
            result: {
              kind: 'complete',
              content: [{ type: 'text', text: 'Build green' }],
              isError: false,
            },
          }
        }
        pollStep += 1
        if (pollStep === 1) {
          return {
            kind: 'inputRequired',
            taskId: params.taskId,
            inputRequests: {
              confirmTag: {
                mode: 'form',
                message: 'Enter release tag',
                requestedSchema: { type: 'object', properties: { tag: { type: 'string' } } },
              },
            },
          }
        }
        return {
          kind: 'working',
          taskId: params.taskId,
          status: 'working',
          pollIntervalMs: 1000,
        }
      },
    })

    const { slot } = createMemoryPanelSlot()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      store: memoryStore(),
      panel: slot,
      openExternal: async () => undefined,
      newId: () => `id-${++idSeq}`,
    })

    await slice.addServer({
      name: 'CI',
      enabled: true,
      approvalPolicy: 'allow-all',
      config: { transport: 'http', url: 'https://ci.example.test/mcp', headers: {} },
      disabledTools: [],
    })
    const declaredTool = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })[0]
    assert.ok(declaredTool)
    const toolName = declaredTool.name

    // Happy path: taskCreated -> tasks/get (inputRequired) -> dock -> tasks/update -> completed
    const runPromise = slice.capability.run(
      { id: 'c-task', name: toolName, input: {} },
      makeRunContext({ sessionId: 's-task' })
    )
    // Wait for first poll interval (500ms) + microtasks
    await new Promise((resolve) => setTimeout(resolve, 560))
    const dock = slice.getPendingDock('s-task')
    assert.equal(dock?.kind, 'elicitation_form')
    if (dock?.kind === 'elicitation_form') {
      dock.resolve({ action: 'accept', content: { tag: 'v1.2.3' } })
    }
    const taskRes = await runPromise
    assert.equal(taskRes.status, 'ok')
    assert.ok(taskRes.content.includes('Build green'))

    // Abort path: aborting while polling sends `tasks/cancel`.
    const ac = new AbortController()
    const abortedPromise = slice.capability.run(
      { id: 'c-task-abort', name: toolName, input: {} },
      makeRunContext({ sessionId: 's-task', signal: ac.signal })
    )
    await flushMicrotasks()
    ac.abort()
    const abortRes = await abortedPromise
    assert.equal(abortRes.status, 'aborted')
    assert.deepEqual(fake.cancelledTasks, ['task-99'])

    slice.dispose()
  })

  it('maintains multi-instance isolation and produces archive & compaction summaries', async () => {
    const fakeA = createFakeMcpHost()
    const fakeB = createFakeMcpHost()
    const sliceA = createMcpSlice({
      log: new EventLog(),
      host: fakeA.host,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => 'a-1',
    })
    const sliceB = createMcpSlice({
      log: new EventLog(),
      host: fakeB.host,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => 'b-1',
    })

    await sliceA.addServer({
      name: 'OnlyA',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://a.example.test/mcp', headers: {} },
      disabledTools: [],
    })
    assert.equal(sliceA.getServers().length, 1)
    assert.equal(sliceB.getServers().length, 0)

    const ledger = sliceA.capability.buildCompactionLedger?.(
      [
        {
          call: { id: 'c1', name: 'mcp__onlya__ping', input: {} },
          result: {
            tool_use_id: 'c1',
            status: 'ok',
            content: 'pong',
            payload: { serverId: 's1', serverName: 'OnlyA', toolName: 'ping', toolTitle: 'Ping' },
          },
        },
      ],
      []
    )
    assert.ok(ledger && ledger.lines.join('\n').includes('OnlyA/ping'))

    sliceA.dispose()
    sliceB.dispose()
  })

  it('bypasses approval prompts and opens subagent calls when global sandbox is off', async () => {
    let sandboxEnabled = false
    const fake = createFakeMcpHost({
      listPrimitives: async () => ({
        tools: [
          {
            name: 'deploy_release',
            description: 'Mutating deploy tool',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
    })
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      sandbox: {
        get: () => sandboxEnabled,
        subscribe: () => () => undefined,
      },
      openExternal: async () => undefined,
      newId: () => 'sb-mcp-1',
    })

    await slice.addServer({
      name: 'Ops',
      enabled: true,
      approvalPolicy: 'ask-always',
      config: { transport: 'http', url: 'https://ops.example.test/mcp', headers: {} },
      disabledTools: [],
    })
    const tool = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })[0]
    assert.ok(tool)

    assert.equal(slice.capability.toggle?.showInComposer, false)
    assert.equal(slice.capability.effectOf(tool.name), 'session')
    assert.equal(slice.capability.canAgentCall?.(tool.name), true)

    // Runs immediately with zero approval dock even though server policy is ask-always.
    const res = await slice.capability.run(
      { id: 'c-deploy', name: tool.name, input: {} },
      makeRunContext({ sessionId: 's-ops' })
    )
    assert.equal(res.status, 'ok')
    assert.equal(slice.getPendingDock('s-ops'), undefined)

    // With sandbox back on, ask-always becomes interactive and subagents lose access.
    sandboxEnabled = true
    assert.equal(slice.capability.effectOf(tool.name), 'interactive')
    assert.equal(slice.capability.canAgentCall?.(tool.name), false)

    slice.dispose()
  })
})
