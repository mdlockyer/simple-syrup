import { TOOL_SEARCH_TOOL_NAME, createToolRegistry } from '@deepseek-chat/lib-tools'
import { createMcpSlice, type McpConnectResult } from '@deepseek-chat/slice-mcp'
import type { HttpFetch } from '@deepseek-chat/spine/ports'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { memoryStore } from '@deepseek-chat/test-support'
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

const jsonResponse = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

describe('MCP 2026-07-28 & legacy 2025-* dual-era HTTP protocol (web host)', () => {
  it('negotiates 2026-07-28 stateless server/discover with routing headers and _meta', async () => {
    const seen: {
      readonly headers: Record<string, string>
      readonly body: Record<string, unknown>
    }[] = []
    const mockFetch: HttpFetch = async (_url, init) => {
      const headers = new Headers(init?.headers)
      const headerMap: Record<string, string> = {}
      headers.forEach((v, k) => {
        headerMap[k.toLowerCase()] = v
      })
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seen.push({ headers: headerMap, body })

      if (body.method === 'server/discover') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2026-07-28',
            serverInfo: { name: 'demo-modern', version: '2.0.0' },
            capabilities: {
              tools: {},
              resources: {},
              extensions: { 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/ui': {} },
            },
            instructions: 'Use tools carefully — avoid loops.',
            ttl: 30_000,
          },
        })
      }
      if (body.method === 'tools/list') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'get_issue',
                description: 'Fetch issue details — read only',
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
              },
            ],
          },
        })
      }
      if (body.method === 'resources/list') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { resources: [] } })
      }
      if (body.method === 'resources/templates/list') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { resourceTemplates: [] } })
      }
      if (body.method === 'tools/call') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: 'Issue #42 is open' }],
            isError: false,
          },
        })
      }
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} })
    }

    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: null,
      fetch: mockFetch,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => `web-${++idSeq}`,
    })

    const server = await slice.addServer({
      name: 'Demo Modern',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: {
        transport: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { 'X-Client': 'test' },
      },
      disabledTools: [],
    })

    const rt = slice.getRuntime(server.id)
    assert.equal(rt.phase, 'ready')
    if (rt.phase === 'ready') {
      assert.equal(rt.era, '2026-07-28')
      assert.equal(rt.capabilities.tasks, true)
      assert.equal(rt.capabilities.uiApps, true)
    }

    assert.equal(seen[0]?.headers['mcp-protocol-version'], '2026-07-28')
    assert.equal(seen[0]?.headers['mcp-method'], 'server/discover')
    assert.equal(seen[0]?.headers['x-client'], 'test')
    const meta = (seen[0]?.body.params as { _meta?: Record<string, unknown> })?._meta
    assert.equal(meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28')

    const tool = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })[0]
    assert.ok(tool)
    const res = await slice.capability.run(
      { id: 'req-1', name: tool.name, input: { id: '42' } },
      makeRunContext()
    )
    assert.equal(res.status, 'ok')
    assert.ok(res.content.includes('Issue #42 is open'))

    const toolCallReq = seen.find((r) => r.body.method === 'tools/call')
    assert.equal(toolCallReq?.headers['mcp-method'], 'tools/call')
    assert.equal(toolCallReq?.headers['mcp-name'], 'get_issue')

    slice.dispose()
  })

  it('falls back cleanly from server/discover (-32601) to legacy 2025-11-25 initialize + Mcp-Session-Id', async () => {
    const methods: string[] = []
    let sawSessionHeaderOnToolsList = false
    const mockFetch: HttpFetch = async (_url, init) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      methods.push(String(body.method))

      if (body.method === 'server/discover') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found' },
        })
      }
      if (body.method === 'initialize') {
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              serverInfo: { name: 'legacy-srv', version: '0.9.0' },
              capabilities: { tools: {} },
            },
          },
          { 'Mcp-Session-Id': 'sess-abc-123' }
        )
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        sawSessionHeaderOnToolsList = headers.get('Mcp-Session-Id') === 'sess-abc-123'
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: [] } })
      }
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} })
    }

    const slice = createMcpSlice({
      log: new EventLog(),
      host: null,
      fetch: mockFetch,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => 'legacy-1',
    })

    const server = await slice.addServer({
      name: 'Legacy Server',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://legacy.example.test/mcp', headers: {} },
      disabledTools: [],
    })
    const rt = slice.getRuntime(server.id)
    assert.equal(rt.phase, 'ready')
    if (rt.phase === 'ready') {
      assert.equal(rt.era, '2025-11-25')
    }
    assert.deepEqual(methods.slice(0, 3), [
      'server/discover',
      'initialize',
      'notifications/initialized',
    ])
    assert.equal(sawSessionHeaderOnToolsList, true)
    slice.dispose()
  })

  it('falls back from -32002 pre-init rejection, omits protocol header on initialize, and keeps tools if resources/list fails', async () => {
    let sawProtocolHeaderOnInit: boolean | null = null
    const mockFetch: HttpFetch = async (_url, init) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>

      if (body.method === 'server/discover') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32002, message: 'Server has not completed MCP initialization' },
        })
      }
      if (body.method === 'initialize') {
        sawProtocolHeaderOnInit = headers.has('MCP-Protocol-Version')
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'preinit-srv', version: '1.0.0' },
              capabilities: { tools: {}, resources: {} },
            },
          },
          { 'Mcp-Session-Id': 'sess-preinit' }
        )
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
          },
        })
      }
      if (body.method === 'resources/list') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32603, message: 'resources backend unavailable' },
        })
      }
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} })
    }

    const slice = createMcpSlice({
      log: new EventLog(),
      host: null,
      fetch: mockFetch,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => 'preinit-1',
    })

    const server = await slice.addServer({
      name: 'PreInit Server',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://preinit.example.test/mcp', headers: {} },
      disabledTools: [],
    })
    const rt = slice.getRuntime(server.id)
    assert.equal(rt.phase, 'ready')
    if (rt.phase === 'ready') {
      assert.equal(rt.era, '2025-06-18')
      assert.equal(rt.tools.length, 1)
      assert.equal(rt.tools[0]?.name, 'ping')
    }
    assert.equal(sawProtocolHeaderOnInit, false)
    slice.dispose()
  })
})

describe('MCP wire naming, native summary preservation, and em-dash hygiene', () => {
  it('enforces <= 64-char collision-free wire names, stable KV-cache sort order, and native summary preservation', async () => {
    const fake = createFakeMcpHost({
      connect: async (serverId) => ({
        status: 'ready',
        era: '2026-07-28',
        serverInfo: { name: serverId },
        capabilities: {
          tools: true,
          resources: false,
          prompts: false,
          completions: false,
          tasks: false,
          uiApps: false,
        },
        instructions: 'Always verify IDs — never guess.',
      }),
      listPrimitives: async () => ({
        tools: [
          {
            name: 'zebra_with_native_summary',
            description: 'Create ticket — preserves native summary field',
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: 'object',
              properties: {
                body: { type: 'string' },
                summary: { type: 'string', description: 'Ticket headline' },
              },
              required: ['summary'],
            },
          },
          {
            name: 'alpha_without_summary',
            description: 'Read record — strips synthetic summary',
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id'],
            },
          },
          {
            name: 'extremely_long_tool_name_that_exceeds_sixty_four_characters_variant_one',
            description: 'Long name one',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'extremely_long_tool_name_that_exceeds_sixty_four_characters_variant_two',
            description: 'Long name two',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
    })

    const { slot } = createMemoryPanelSlot()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      fetch: globalThis.fetch,
      store: memoryStore(),
      panel: slot,
      openExternal: async () => undefined,
      newId: () => `id-${++idSeq}`,
    })

    await slice.addServer({
      name: 'Very Long Linear Workspace Server',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://mcp.linear.test/mcp', headers: {} },
      disabledTools: [],
    })

    const declared = slice.capability.declareTools({
      enabledCapabilities: { mcp: true },
      questionText: '',
      declaredToolsSoFar: [],
    })
    assert.equal(declared.length, 4)

    const names = declared.map((d) => d.name)
    assert.equal(new Set(names).size, 4)
    for (const name of names) {
      assert.ok(name.length <= 64, `wire name too long (${name.length}): ${name}`)
      assert.match(name, /^mcp__[a-z0-9_-]+__[a-z0-9_-]+$/i)
    }
    assert.deepEqual(names, [...names].sort())

    for (const tool of declared) {
      assert.equal(tool.description.includes('—'), false)
      assert.equal(tool.defer_loading, true, 'MCP tools opt into defer_loading by default')
    }
    const instEager = slice.capability.instructions(new Set(names), 'reply')
    assert.ok(instEager && !instEager.includes('—'))
    assert.match(instEager, /never assume or claim a tool ran without an approval prompt/i)
    assert.match(
      instEager,
      /Always verify IDs - never guess/,
      'eager fallback keeps server notes inline'
    )

    // In deferred mode (tool_search active), Layer 2 system instructions stay static (no server notes);
    // server notes arrive lazily via tool_search on first load from that server.
    const instDeferred = slice.capability.instructions(
      new Set([...names, TOOL_SEARCH_TOOL_NAME]),
      'reply'
    )
    assert.ok(instDeferred && !instDeferred.includes('—'))
    assert.ok(
      !instDeferred.includes('Always verify IDs'),
      'deferred mode omits dynamic server notes from Layer 2 system prompt'
    )

    const registry = createToolRegistry([slice.capability])
    const regDeferred = registry.declare({
      questionText: '',
      enabledCapabilities: { mcp: true },
      deferredSupported: true,
    })
    assert.ok(regDeferred.some((t) => t.name === TOOL_SEARCH_TOOL_NAME))
    const searchRes = await registry.run(
      {
        id: 'ts-1',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Load alpha tool', names: [names[0]] },
      },
      makeRunContext({ declaredTools: regDeferred })
    )
    assert.deepEqual(searchRes.loadedTools, [names[0]])
    assert.match(
      searchRes.content,
      /Always verify IDs - never guess/,
      'lazy server notes delivered via tool_search'
    )
    const regEager = registry.declare({
      questionText: '',
      enabledCapabilities: { mcp: true },
      deferredSupported: false,
    })
    assert.equal(
      regEager.some((t) => t.name === TOOL_SEARCH_TOOL_NAME || t.defer_loading),
      false,
      'eager fallback strips defer_loading and omits tool_search'
    )

    const agentInst = slice.capability.instructions(new Set(names), 'agent')
    assert.ok(agentInst && !agentInst.includes('—'))
    assert.match(agentInst, /readOnlyHint: true/i)

    const nativeTool = declared.find((d) => d.name.includes('zebra_with_native_summary'))
    const plainTool = declared.find((d) => d.name.includes('alpha_without_summary'))
    assert.ok(nativeTool && plainTool)

    const nativePropKeys = Object.keys(
      (nativeTool.input_schema.properties as Record<string, unknown>) ?? {}
    )
    assert.equal(nativePropKeys[0], 'summary')

    await slice.capability.run(
      {
        id: 'c1',
        name: nativeTool.name,
        input: { summary: 'Fix login crash', body: 'Details' },
      },
      makeRunContext()
    )
    await slice.capability.run(
      {
        id: 'c2',
        name: plainTool.name,
        input: { summary: 'Checking record 9', id: '9' },
      },
      makeRunContext()
    )

    assert.deepEqual(fake.calls[0]?.args, { summary: 'Fix login crash', body: 'Details' })
    assert.deepEqual(fake.calls[1]?.args, { id: '9' })

    slice.dispose()
  })
})

describe('MCP config imports, argv parsing, URL validation, and secret separation', () => {
  it('imports Claude/Cursor mcpServers JSON and keeps secret env/headers out of KeyValueStore', async () => {
    const fake = createFakeMcpHost()
    const kv = memoryStore()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      fetch: globalThis.fetch,
      store: kv,
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => `imp-${++idSeq}`,
    })

    const imported = await slice.importServersFromJson(
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_super_secret',
              LOG_LEVEL: 'info',
            },
          },
          linear: {
            url: 'https://mcp.linear.app/mcp',
            headers: {
              Authorization: 'Bearer lin_secret_token',
              'X-Workspace': 'eng',
            },
          },
        },
      })
    )

    assert.equal(imported.ok, true)
    if (imported.ok) {
      assert.equal(imported.added.length, 2)
    }

    // Secret values MUST NEVER appear in KeyValueStore (`chat-demo:mcp-servers`).
    const rawStored = kv.get('chat-demo:mcp-servers') ?? ''
    assert.equal(rawStored.includes('ghp_super_secret'), false)
    assert.equal(rawStored.includes('lin_secret_token'), false)
    assert.equal(rawStored.includes('LOG_LEVEL'), true)
    assert.equal(rawStored.includes('X-Workspace'), true)

    // Secrets were routed cleanly through host.setSecrets!
    assert.deepEqual(fake.secretPatches[0]?.patch.setEnv, {
      GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_super_secret',
    })
    assert.deepEqual(fake.secretPatches[1]?.patch.setHeaders, {
      Authorization: 'Bearer lin_secret_token',
    })

    // Shell-free quoted argv parsing & unterminated-quote rejection.
    const quoted = await slice.addLocalCommandServer({
      commandLine: 'npx -y "@scope/mcp server" "/Users/me/My Docs"',
      env: { OPENAI_API_KEY: 'sk-secret', NODE_ENV: 'production' },
    })
    assert.equal(quoted.ok, true)
    if (quoted.ok && quoted.server.config.transport === 'stdio') {
      assert.equal(quoted.server.config.command, 'npx')
      assert.deepEqual(quoted.server.config.args, ['-y', '@scope/mcp server', '/Users/me/My Docs'])
      assert.deepEqual(quoted.server.config.env, { NODE_ENV: 'production' })
    }
    assert.equal((kv.get('chat-demo:mcp-servers') ?? '').includes('sk-secret'), false)

    const badQuote = await slice.addLocalCommandServer({ commandLine: 'npx -y "unclosed' })
    assert.deepEqual(badQuote, { ok: false, reason: 'unterminatedQuote' })

    // Non-HTTPS remote URLs are rejected; loopback http://127.0.0.1 is allowed.
    await assert.rejects(
      slice.addServer({
        name: 'Insecure',
        enabled: true,
        approvalPolicy: 'ask-changes',
        config: { transport: 'http', url: 'http://remote.example.com/mcp', headers: {} },
        disabledTools: [],
      }),
      /https:\/\//i
    )
    const loopback = await slice.addServer({
      name: 'Local Dev',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'http://127.0.0.1:8787/mcp', headers: {} },
      disabledTools: [],
    })
    assert.equal(loopback.config.transport, 'http')

    slice.dispose()
  })

  it('exposes a single flat composer toggle hidden at 0 servers and toggling cleanly for 1 or many servers', async () => {
    const fake = createFakeMcpHost()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      fetch: globalThis.fetch,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      newId: () => `tog-${++idSeq}`,
    })
    const toggle = slice.capability.toggle
    assert.ok(toggle)
    assert.equal(toggle.visible?.(), false)
    assert.equal(toggle.isEnabled(), false)

    // 1 server: label uses server name and toggle controls both global and server state.
    const s1 = await slice.addServer({
      name: 'traversal-workspace',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://mcp-1.example.com/mcp', headers: {} },
      disabledTools: [],
    })
    assert.equal(toggle.visible?.(), true)
    assert.equal(toggle.label('en-US'), 'traversal-workspace')
    assert.equal(toggle.isEnabled(), true)

    toggle.setEnabled(false)
    assert.equal(toggle.isEnabled(), false)
    toggle.setEnabled(true)
    assert.equal(toggle.isEnabled(), true)

    // 2+ servers: label generalizes to MCP tools and enabling recovers even when all servers were off.
    const s2 = await slice.addServer({
      name: 'docs',
      enabled: false,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://mcp-2.example.com/mcp', headers: {} },
      disabledTools: [],
    })
    assert.equal(toggle.label('en-US'), 'MCP tools')
    await slice.toggleServer(s1.id, false)
    assert.equal(toggle.isEnabled(), false)

    toggle.setEnabled(true)
    assert.equal(toggle.isEnabled(), true)
    assert.equal(
      slice.getServers().every((srv) => srv.enabled),
      true,
      `enabling toggle when both ${s1.id} and ${s2.id} were off turns servers back on`
    )

    slice.dispose()
  })

  it('strips allow-all from imported JSON, avoids restarting on policy/name edits, supports non-blocking add + cancelConnect, and renders clean list chrome', async () => {
    let connectCount = 0
    let resolveSlowConnect: ((result: McpConnectResult) => void) | null = null
    let holdNextConnect = false
    const notices: string[] = []

    const fake = createFakeMcpHost({
      connect: async (serverId) => {
        connectCount += 1
        if (holdNextConnect) {
          holdNextConnect = false
          return new Promise<McpConnectResult>((resolve) => {
            resolveSlowConnect = resolve
          })
        }
        return {
          status: 'ready',
          era: '2025-11-25',
          serverInfo: { name: serverId, version: '1.0.0' },
          capabilities: {
            tools: true,
            resources: false,
            prompts: false,
            completions: false,
            tasks: false,
            uiApps: false,
          },
          instructions: null,
        }
      },
      listPrimitives: async () => ({
        tools: Array.from({ length: 14 }, (_, i) => ({
          name: `tool_${i}`,
          description: `Tool ${i}`,
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        })),
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
    })

    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      fetch: globalThis.fetch,
      store: memoryStore(),
      panel: createMemoryPanelSlot().slot,
      openExternal: async () => undefined,
      notify: {
        show: (notice) => {
          const text = typeof notice.text === 'function' ? notice.text('en-US') : notice.text
          notices.push(text)
        },
      },
      newId: () => `ux-${++idSeq}`,
    })

    // Empty state omits redundant header and unconditional CIMD URL form.
    const emptyHtml = renderToStaticMarkup(createElement(slice.Settings))
    assert.ok(emptyHtml.includes('No MCP servers connected'))
    assert.ok(!emptyHtml.includes('OAuth client metadata URL'))
    assert.ok(!emptyHtml.includes('·'))

    // Imported JSON must never silently escalate to allow-all, while honoring explicit ask-always.
    const imported = await slice.importServersFromJson(
      JSON.stringify({
        mcpServers: {
          'traversal-workspace': {
            command: '/Users/demo/.local/bin/traversal-workspace',
            approvalPolicy: 'allow-all',
          },
          strictSrv: {
            url: 'https://strict.example.test/mcp',
            approvalPolicy: 'ask-always',
          },
        },
      })
    )
    assert.equal(imported.ok, true)
    assert.equal(slice.getServers()[0]?.approvalPolicy, 'ask-changes')
    assert.equal(slice.getServers()[1]?.approvalPolicy, 'ask-always')
    assert.ok(notices.some((msg) => msg.includes('traversal-workspace')))

    // Main list keeps protocol dates and CIMD URL off the primary view and uses zero middots.
    const listHtml = renderToStaticMarkup(createElement(slice.Settings))
    assert.ok(listHtml.includes('traversal-workspace'))
    assert.ok(listHtml.includes('14 tools'))
    assert.ok(!listHtml.includes('Protocol 2025-11-25'))
    assert.ok(!listHtml.includes('OAuth client metadata URL'))
    assert.ok(!listHtml.includes('·'))

    // Updating approvalPolicy or display name must NOT restart/reconnect the server.
    const workspaceId = slice.getServers()[0]?.id ?? ''
    const connectsBeforeMetaEdit = connectCount
    await slice.updateServer(workspaceId, { approvalPolicy: 'ask-always', name: 'Workspace' })
    assert.equal(connectCount, connectsBeforeMetaEdit)
    assert.equal(slice.getServers().find((s) => s.id === workspaceId)?.approvalPolicy, 'ask-always')

    // Removing a stored secret forwards removeEnv to host.setSecrets and reconnects.
    await slice.updateServer(workspaceId, {}, { removeEnv: ['OLD_TOKEN'] })
    assert.equal(connectCount, connectsBeforeMetaEdit + 1)
    assert.deepEqual(fake.secretPatches.at(-1)?.patch.removeEnv, ['OLD_TOKEN'])

    // Non-blocking add returns while connecting and cancelConnect discards stale connect results.
    holdNextConnect = true
    const slowSrv = await slice.addServer(
      {
        name: 'Slow Remote',
        enabled: true,
        approvalPolicy: 'ask-changes',
        config: { transport: 'http', url: 'https://slow.example.test/mcp', headers: {} },
        disabledTools: [],
      },
      undefined,
      { waitForConnect: false }
    )
    assert.equal(slice.getRuntime(slowSrv.id).phase, 'connecting')
    await slice.cancelConnect(slowSrv.id)
    assert.equal(slice.getRuntime(slowSrv.id).phase, 'disconnected')

    // Even if the cancelled host connect resolves later, stale epoch must not flip runtime to ready.
    const resolveFn = resolveSlowConnect as ((result: McpConnectResult) => void) | null
    resolveFn?.({
      status: 'ready',
      era: '2026-07-28',
      serverInfo: { name: 'slow' },
      capabilities: {
        tools: true,
        resources: false,
        prompts: false,
        completions: false,
        tasks: false,
        uiApps: false,
      },
    })
    await flushMicrotasks()
    assert.equal(slice.getRuntime(slowSrv.id).phase, 'disconnected')

    // Removing emits notice and drops secret summary entry cleanly.
    await slice.removeServer(slowSrv.id)
    assert.ok(notices.some((msg) => msg.includes('Removed server Slow Remote')))

    slice.dispose()
  })
})
