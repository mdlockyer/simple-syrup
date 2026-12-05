import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyApiError,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
} from '@simple-syrup/lib-agent'
import {
  createToolRegistry,
  type AgentProfileSpec,
  type AgentToolResultEvidence,
  type ToolCapability,
  type ToolRunContext,
} from '@simple-syrup/lib-tools'
import type { KeyValueStore } from '@simple-syrup/spine/ports'
import { EventLog } from '@simple-syrup/spine/runtime'
import { createSubagentsSlice } from '@simple-syrup/slice-subagents'

const usage = {
  input_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
}

const makeStore = (initial: Record<string, string> = {}): KeyValueStore => {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      if (value === null) {
        map.delete(key)
      } else {
        map.set(key, value)
      }
    },
  }
}

const textEvents = (text: string): MessageStreamEvent[] => [
  { type: 'message_start', message: { id: 'm-txt', model: 'deepseek-flash', usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 5 },
  },
  { type: 'message_stop' },
]

const toolEvents = (
  calls: readonly { id: string; name: string; input: unknown }[]
): MessageStreamEvent[] => [
  { type: 'message_start', message: { id: 'm-tool', model: 'deepseek-flash', usage } },
  ...calls.flatMap((c, i): MessageStreamEvent[] => [
    {
      type: 'content_block_start',
      index: i,
      content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} },
    },
    {
      type: 'content_block_delta',
      index: i,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) },
    },
    { type: 'content_block_stop', index: i },
  ]),
  {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 5 },
  },
  { type: 'message_stop' },
]

const makeProvider = (
  handler: (body: CreateMessageRequest, signal: AbortSignal) => Promise<MessageStreamEvent[]>
): { provider: ModelProvider; requests: CreateMessageRequest[] } => {
  const requests: CreateMessageRequest[] = []
  const spec = {
    id: 'deepseek-flash',
    provider: 'deepseek' as const,
    label: 'DeepSeek Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    capabilities: {
      thinking: true,
      vision: true,
      documents: true,
      tools: true,
      promptCaching: true,
    },
  }
  const provider: ModelProvider = {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultModel: 'deepseek-flash',
    models: [spec],
    isConfigured: () => true,
    modelSpec: () => spec,
    classifyError: classifyApiError,
    streamMessage: async function* (body, signal) {
      requests.push(structuredClone(body))
      const events = await handler(body, signal)
      for (const ev of events) {
        yield ev
      }
    },
  }
  return { provider, requests }
}

const makeReadCap = (): ToolCapability => ({
  id: 'files',
  declareTools: () => [
    {
      name: 'read_file',
      description: 'Read a file.',
      input_schema: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } },
      },
    },
    {
      name: 'web_search',
      description: 'Search web.',
      input_schema: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } },
    },
  ],
  instructions: (names, audience) =>
    audience === 'agent' && names.has('read_file') ? 'Agent file reading guidance.' : null,
  handles: (name) => name === 'read_file' || name === 'web_search',
  effectOf: () => 'read',
  run: async (call) => ({
    status: 'ok',
    content: `FULL_CONTENT_FOR_${call.name}_${JSON.stringify(call.input)}_${'X'.repeat(2500)}`,
    sources:
      call.name === 'web_search'
        ? [
            {
              url: 'https://primary.example/doc',
              title: 'Primary Doc',
              snippet: '',
              siteName: 'primary.example',
              publishedAt: null,
            },
          ]
        : undefined,
  }),
})

describe('slice-subagents: general-purpose subagent, attenuation, straggler stop, & Settings', () => {
  it('runs pure-reasoning subagents (tools: []) in 1 round with finishMode text and supports context fork', async () => {
    const log = new EventLog()
    const baseHost = createToolRegistry([makeReadCap()])
    const { provider, requests } = makeProvider(async () =>
      textEvents('Critique: the migration skips rollback verification.')
    )
    const slice = createSubagentsSlice({ log, provider, toolHost: baseHost })
    const registry = createToolRegistry([makeReadCap(), slice.capability])

    let replyState: unknown
    const ctx: ToolRunContext = {
      sessionId: 's1',
      replyId: 'r1',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      declaredToolNames: new Set(['read_file', 'subagent', 'wait', 'post', 'stop_subagent']),
      enabledCapabilities: { files: true },
      forkMessages: () => [
        { role: 'user', content: 'Plan our database migration.' },
        { role: 'assistant', content: [{ type: 'text', text: 'Here is the 3-step plan.' }] },
      ],
    }

    const spawned = await registry.run(
      {
        id: 'call-pure-1',
        name: 'subagent',
        input: {
          summary: 'Getting a skeptical review of the migration plan',
          title: 'Skeptic review',
          task: 'Identify failure modes in the plan above.',
          context: 'fork',
          tools: [],
        },
      },
      ctx
    )
    assert.equal(spawned.status, 'ok')

    const waited = await registry.run(
      { id: 'call-wait-1', name: 'wait', input: { summary: 'Waiting', until: 'all' } },
      ctx
    )
    assert.equal(waited.status, 'ok')
    assert.match(waited.content, /Skeptic review/)
    assert.match(waited.content, /migration skips rollback verification/)
    assert.equal(requests.length, 1, 'pure-reasoning text child finishes in a single request')
    assert.deepEqual(requests[0]?.tools, [], 'pure-reasoning child receives zero tools')
    assert.equal(requests[0]?.messages.length, 3, 'forked history + appended task message')
    assert.match(String(requests[0]?.messages[0]?.content), /database migration/)

    // Presenter exposes human title and callId on LiveTrack
    const summary = slice.capability.presenter?.summarize(
      { id: 'call-pure-1', name: 'subagent', input: {} },
      { tool_use_id: 'call-pure-1', content: spawned.content, status: 'ok' },
      { streaming: false, capabilityState: replyState }
    )
    assert.equal(summary?.detail, 'Skeptic review')
    assert.equal(summary?.liveTracks?.[0]?.label, 'Skeptic review')
    assert.equal(summary?.liveTracks?.[0]?.callId, 'call-pure-1')
    assert.equal(summary?.liveTrackVerb?.(1), 'Running 1 subagent')
    assert.equal(summary?.liveTrackVerb?.(3), 'Running 3 subagents')

    // Compaction ledger records the completed run by title
    const ledger = slice.capability.buildCompactionLedger?.([], [replyState])
    assert.ok(ledger)
    assert.match(ledger.lines.join('\n'), /Skeptic review \(done\)/)
    slice.dispose()
  })

  it('strictly attenuates child tools to declaredToolNames and wraps up finishMode text cleanly on tool-call limit', async () => {
    const log = new EventLog()
    const baseHost = createToolRegistry([makeReadCap()])
    let round = 0
    const { provider, requests } = makeProvider(async () => {
      round += 1
      if (round === 1) {
        return toolEvents([
          { id: 't1', name: 'read_file', input: { path: 'a.md' } },
          { id: 't2', name: 'web_search', input: { q: 'sneaky' } },
        ])
      }
      if (round === 2) {
        return toolEvents([
          { id: 't3', name: 'read_file', input: { path: 'b.md' } },
          { id: 't4', name: 'read_file', input: { path: 'c.md' } },
          { id: 't5', name: 'read_file', input: { path: 'd.md' } },
          { id: 't6', name: 'read_file', input: { path: 'e.md' } },
          { id: 't7', name: 'read_file', input: { path: 'f.md' } },
        ])
      }
      return textEvents('Wrapped up findings from a.md through f.md.')
    })

    const slice = createSubagentsSlice({ log, provider, toolHost: baseHost })
    const registry = createToolRegistry([makeReadCap(), slice.capability])

    let replyState: unknown
    const ctx: ToolRunContext = {
      sessionId: 's1',
      replyId: 'r-atten',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      // Notice: web_search is NOT declared for this turn!
      declaredToolNames: new Set(['read_file', 'subagent', 'wait', 'post', 'stop_subagent']),
      enabledCapabilities: { files: true },
    }

    await registry.run(
      {
        id: 'spawn-atten',
        name: 'subagent',
        input: {
          summary: 'Inspecting files',
          title: 'File auditor',
          task: 'Read the files and report.',
          // Explicitly request an undeclared read tool ("web_search") to prove attenuation enforces
          // declaredToolNames even when the lead names a disabled tool directly.
          tools: ['read_file', 'web_search'],
          effort: 'quick', // maxToolCalls = 6
        },
      },
      ctx
    )
    const waited = await registry.run(
      { id: 'wait-atten', name: 'wait', input: { summary: 'Waiting', until: 'all' } },
      ctx
    )
    assert.equal(waited.status, 'ok')
    assert.match(waited.content, /exhausted \(toolCalls limit\)/)
    assert.match(waited.content, /Wrapped up findings/)

    const childToolNames = (requests[0]?.tools ?? []).map((t) => t.name)
    assert.ok(childToolNames.includes('read_file'), 'declared read tool granted')
    assert.ok(childToolNames.includes('post'), 'board post granted')
    assert.ok(!childToolNames.includes('web_search'), 'undeclared read tool strictly attenuated')
    // Wrap-up request after hitting toolCalls budget passes tools: [] for clean text synthesis.
    assert.deepEqual(requests.at(-1)?.tools, [])
    slice.dispose()
  })

  it('allows the lead to cancel a stalled straggler via stop_subagent and unblocks turn completion', async () => {
    const log = new EventLog()
    const baseHost = createToolRegistry([makeReadCap()])
    let calls = 0
    const { provider } = makeProvider(async (body, signal) => {
      calls += 1
      const prompt = JSON.stringify(body.messages)
      if (prompt.includes('Fast track')) {
        return textEvents('Fast track done.')
      }
      // Stalled track hangs until aborted
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        })
      })
      return textEvents('unreachable')
    })

    const slice = createSubagentsSlice({ log, provider, toolHost: baseHost })
    const registry = createToolRegistry([makeReadCap(), slice.capability])

    let replyState: unknown
    const ctx: ToolRunContext = {
      sessionId: 's1',
      replyId: 'r-stop',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      declaredToolNames: new Set(['subagent', 'wait', 'post', 'stop_subagent']),
    }

    const fastSpawn = await registry.run(
      {
        id: 'sp-fast',
        name: 'subagent',
        input: { summary: 'Fast', title: 'Fast track', task: 'Fast track analysis', tools: [] },
      },
      ctx
    )
    const slowSpawn = await registry.run(
      {
        id: 'sp-slow',
        name: 'subagent',
        input: { summary: 'Slow', title: 'Slow track', task: 'Slow track analysis', tools: [] },
      },
      ctx
    )
    const slowRunId = (slowSpawn.payload as { runId: string }).runId
    assert.ok(fastSpawn.status === 'ok' && slowRunId)

    // Wait(until: 'any') collects fast track while slow track is still running.
    const firstWait = await registry.run(
      { id: 'w1', name: 'wait', input: { summary: 'Collect first', until: 'any', timeout_s: 5 } },
      ctx
    )
    assert.match(firstWait.content, /Fast track done/)
    assert.match(firstWait.content, /1 subagent\(s\) still running/)

    // Before stopping, onTurnEndWithoutToolCalls would inject auto-wait.
    assert.ok(
      slice.capability.turnHooks?.onTurnEndWithoutToolCalls?.({
        sessionId: 's1',
        replyId: 'r-stop',
        readReplyState: () => replyState,
        writeReplyState: (next) => {
          replyState = next
        },
      })
    )

    // Lead cancels the stalled worker via stop_subagent.
    const stopRes = await registry.run(
      {
        id: 'stop-1',
        name: 'stop_subagent',
        input: { summary: 'Cancelling stalled worker', run_id: slowRunId, reason: 'Stalled' },
      },
      ctx
    )
    assert.equal(stopRes.status, 'ok')
    assert.match(stopRes.content, /0 subagent\(s\) still running/)
    assert.equal(calls, 2)

    // Now onTurnEndWithoutToolCalls returns null so the lead can finish immediately.
    assert.equal(
      slice.capability.turnHooks?.onTurnEndWithoutToolCalls?.({
        sessionId: 's1',
        replyId: 'r-stop',
        readReplyState: () => replyState,
        writeReplyState: (next) => {
          replyState = next
        },
      }),
      null
    )
    slice.dispose()
  })

  it('supports board findings without URL, passes untrimmed evidence to specialized profiles, and respects chat-demo:subagents toggle', async () => {
    const log = new EventLog()
    const store = makeStore()
    let receivedEvidence: readonly AgentToolResultEvidence[] = []
    const customProfile: AgentProfileSpec = {
      id: 'auditor',
      label: 'Auditor',
      description: 'Evidence-checked audit worker',
      thinking: false,
      system: 'Audit files carefully.',
      tools: ['read_file'],
      context: 'clean',
      finishMode: 'tool',
      finish: {
        name: 'finish_audit',
        description: 'Return audit verdict.',
        input_schema: {
          type: 'object',
          required: ['verdict'],
          properties: { verdict: { type: 'string' } },
        },
      },
      limits: { maxRounds: 4, maxToolCalls: 4 },
      task: (input) => ({
        kind: 'ok',
        message: `Audit: ${String((input as { task?: string }).task ?? '')}`,
      }),
      complete: async (output, run) => {
        receivedEvidence = run.toolResults ?? []
        return { content: String((output as { verdict?: string }).verdict ?? ''), sources: [] }
      },
    }
    const profileCap: ToolCapability = {
      id: 'audit-workflow',
      declareTools: () => [],
      declareAgentProfiles: ({ enabledCapabilities }) =>
        enabledCapabilities['audit-workflow'] ? [customProfile] : [],
      instructions: () => null,
      handles: () => false,
      effectOf: () => 'session',
      agentProfile: (name) => (name === 'auditor' ? customProfile : null),
      run: async () => ({ status: 'error', content: 'unused' }),
    }

    let step = 0
    const { provider } = makeProvider(async () => {
      step += 1
      if (step === 1) {
        return toolEvents([
          { id: 'rf-1', name: 'read_file', input: { path: 'spec.md' } },
          {
            id: 'bp-1',
            name: 'post',
            input: { kind: 'finding', text: 'Clause 3 has a mismatch', source: 'spec.md' },
          },
          {
            id: 'bp-2',
            name: 'post',
            input: { kind: 'finding', text: 'No URL needed for local finding' },
          },
        ])
      }
      return toolEvents([
        { id: 'fin-1', name: 'finish_audit', input: { verdict: 'All verified cleanly.' } },
      ])
    })

    const baseHost = createToolRegistry([makeReadCap(), profileCap])
    const slice = createSubagentsSlice({ log, provider, toolHost: baseHost, store })
    const registry = createToolRegistry([makeReadCap(), profileCap, slice.capability])

    // Default ON; profile enum appears only when audit-workflow is enabled.
    assert.equal(slice.isEnabled(), true)
    const declWithoutProfile = registry.declare({
      questionText: '',
      enabledCapabilities: { files: true, 'audit-workflow': false },
    })
    const subNoProf = declWithoutProfile.find((t) => t.name === 'subagent')
    assert.ok(subNoProf)
    assert.equal(
      'profile' in (subNoProf.input_schema.properties as Record<string, unknown>),
      false,
      'profile parameter omitted when no specialized profiles are active'
    )

    const declWithProfile = registry.declare({
      questionText: '',
      enabledCapabilities: { files: true, 'audit-workflow': true },
    })
    const subWithProf = declWithProfile.find((t) => t.name === 'subagent')
    const profileProp = (subWithProf?.input_schema.properties as { profile?: { enum?: string[] } })
      ?.profile
    assert.deepEqual(profileProp?.enum, ['general', 'auditor'])

    // Rejects inactive profile at runtime
    let replyState: unknown
    const baseCtx = (auditOn: boolean): ToolRunContext => ({
      sessionId: 's1',
      replyId: 'r-ev',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      declaredToolNames: new Set(['read_file', 'subagent', 'wait', 'post', 'stop_subagent']),
      enabledCapabilities: { files: true, 'audit-workflow': auditOn },
    })

    const rejected = await registry.run(
      {
        id: 'bad-prof',
        name: 'subagent',
        input: { summary: 'Try inactive', title: 'Audit', task: 'Check', profile: 'auditor' },
      },
      baseCtx(false)
    )
    assert.equal(rejected.status, 'error')
    assert.match(rejected.content, /Unknown or inactive subagent profile/)

    // Active profile receives full untrimmed evidence (> childToolResultDisplayChars) and URL-free board posts work
    const okSpawn = await registry.run(
      {
        id: 'ok-prof',
        name: 'subagent',
        input: {
          summary: 'Audit spec',
          title: 'Spec Auditor',
          task: 'Check spec',
          profile: 'auditor',
        },
      },
      baseCtx(true)
    )
    assert.equal(okSpawn.status, 'ok')
    const waited = await registry.run(
      { id: 'w-ev', name: 'wait', input: { summary: 'Wait', until: 'all' } },
      baseCtx(true)
    )
    assert.equal(waited.status, 'ok')
    assert.match(waited.content, /Spec Auditor/)
    assert.match(waited.content, /Clause 3 has a mismatch \(source: spec\.md\)/)
    assert.match(waited.content, /No URL needed for local finding/)
    assert.match(waited.content, /All verified cleanly/)

    const readEvidence = receivedEvidence.find((e) => e.toolName === 'read_file')
    assert.ok(readEvidence, 'profile.complete receives toolResults evidence')
    assert.ok(
      readEvidence.content.length > 2500,
      'evidence passed to complete() is untrimmed full content'
    )

    // Settings kill-switch hides subagents tools and persists under chat-demo:subagents
    slice.setEnabled(false)
    assert.equal(store.get('chat-demo:subagents'), 'false')
    const afterOff = registry
      .declare({ questionText: '', enabledCapabilities: { files: true } })
      .map((t) => t.name)
    assert.ok(!afterOff.includes('subagent'))
    assert.ok(!afterOff.includes('wait'))

    // Legacy `research` calls still resolve via presenter and archive serializer
    const legacySummary = slice.capability.presenter?.summarize(
      { id: 'legacy-1', name: 'research', input: { summary: 'Old research' } },
      { tool_use_id: 'legacy-1', content: 'Started', status: 'ok' },
      { streaming: false }
    )
    assert.equal(legacySummary?.lane, 'subagents')
    const legacyArchive = slice.capability.serializeForArchive?.(
      { id: 'legacy-1', name: 'research', input: {} },
      { tool_use_id: 'legacy-1', content: 'Old result', status: 'ok' }
    )
    assert.equal(legacyArchive?.[0]?.type, 'MARKDOWN')

    slice.dispose()
  })

  it('rejects explicit all-ineligible tools arrays and preserves completed results if stop_subagent races with profile.complete', async () => {
    const log = new EventLog()
    let releaseComplete: () => void = () => undefined
    const completeGate = new Promise<void>((resolve) => {
      releaseComplete = resolve
    })
    let enteredComplete = false
    let notifyEnteredComplete: () => void = () => undefined
    const enteredPromise = new Promise<void>((resolve) => {
      notifyEnteredComplete = resolve
    })

    const slowCompleteProfile: AgentProfileSpec = {
      id: 'finisher',
      label: 'Finisher',
      description: 'Waits in complete()',
      thinking: false,
      system: 'Finish cleanly.',
      tools: ['read_file'],
      context: 'clean',
      finishMode: 'text',
      limits: { maxRounds: 2, maxToolCalls: 2 },
      task: (input) => ({
        kind: 'ok',
        message: String((input as { task?: string }).task ?? ''),
      }),
      complete: async (output) => {
        enteredComplete = true
        notifyEnteredComplete()
        await completeGate
        return { content: `Completed: ${String(output)}`, sources: [] }
      },
    }
    const secondProfile: AgentProfileSpec = {
      ...slowCompleteProfile,
      id: 'reviewer',
      description: 'Second profile',
    }
    const nonReadCap: ToolCapability = {
      id: 'writer',
      declareTools: () => [
        {
          name: 'write_file',
          description: 'Write file',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      declareAgentProfiles: () => [slowCompleteProfile, secondProfile],
      instructions: () => null,
      handles: (name) => name === 'write_file',
      effectOf: () => 'artifact',
      agentProfile: (name) =>
        name === 'finisher' ? slowCompleteProfile : name === 'reviewer' ? secondProfile : null,
      run: async () => ({ status: 'ok', content: 'wrote' }),
    }

    let modelCalls = 0
    const { provider } = makeProvider(async () => {
      modelCalls += 1
      return textEvents('Important finalized answer.')
    })

    const baseHost = createToolRegistry([makeReadCap(), nonReadCap])
    const slice = createSubagentsSlice({ log, provider, toolHost: baseHost })
    const registry = createToolRegistry([makeReadCap(), nonReadCap, slice.capability])

    // Multiple specialized profiles are separated cleanly with '; ' and zero em dashes.
    const leadInstr = registry.instructions(
      new Set(['read_file', 'subagent', 'wait', 'post', 'stop_subagent']),
      'reply',
      { files: true, writer: true }
    )
    const subSection = leadInstr.find((s) => s.includes('Active specialized profiles')) ?? ''
    assert.match(subSection, /`finisher`: Waits in complete\(\); `reviewer`: Second profile/)
    assert.ok(!subSection.includes('—'))

    let replyState: unknown
    const ctx: ToolRunContext = {
      sessionId: 's-race',
      replyId: 'r-race',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      declaredToolNames: new Set([
        'read_file',
        'write_file',
        'subagent',
        'wait',
        'post',
        'stop_subagent',
      ]),
      enabledCapabilities: { files: true, writer: true },
    }

    // 1. Explicit all-disallowed or undeclared tools arrays fail loudly without spawning a model call.
    const badUndeclared = await registry.run(
      {
        id: 'bad-undeclared',
        name: 'subagent',
        input: {
          summary: 'Try undeclared',
          title: 'Bad tools',
          task: 'Run',
          tools: ['web_search'],
        },
      },
      ctx
    )
    assert.equal(badUndeclared.status, 'error')
    assert.match(badUndeclared.content, /none of the requested tools/i)

    const badArtifact = await registry.run(
      {
        id: 'bad-artifact',
        name: 'subagent',
        input: { summary: 'Try artifact', title: 'Bad write', task: 'Run', tools: ['write_file'] },
      },
      ctx
    )
    assert.equal(badArtifact.status, 'error')
    assert.match(badArtifact.content, /none of the requested tools/i)
    assert.equal(modelCalls, 0, 'invalid explicit tools never invoke provider')

    // 2. Concurrent stop_subagent while profile.complete() is settling preserves the finished result for wait.
    const spawned = await registry.run(
      {
        id: 'sp-race',
        name: 'subagent',
        input: {
          summary: 'Finishing race check',
          title: 'Race check',
          task: 'Produce result',
          profile: 'finisher',
        },
      },
      ctx
    )
    assert.equal(spawned.status, 'ok')
    const runId = (spawned.payload as { runId: string }).runId
    await enteredPromise
    assert.equal(enteredComplete, true)

    const stopPromise = registry.run(
      {
        id: 'stop-race',
        name: 'stop_subagent',
        input: { summary: 'Stopping slow worker', run_id: runId },
      },
      ctx
    )
    releaseComplete()
    const stopRes = await stopPromise
    assert.equal(stopRes.status, 'ok')
    assert.match(stopRes.content, /already ended \(finished\) before stop took effect/i)

    const waitRes = await registry.run(
      { id: 'wait-race', name: 'wait', input: { summary: 'Collecting', until: 'all' } },
      ctx
    )
    assert.equal(waitRes.status, 'ok')
    assert.match(waitRes.content, /Completed: Important finalized answer\./)

    slice.dispose()
  })
})
