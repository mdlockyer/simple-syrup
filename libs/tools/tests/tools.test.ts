import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createToolRegistry,
  withSummaryParam,
  type ToolCapability,
  type ToolRunContext,
} from '@simple-syrup/lib-tools'

const runCtx = (): ToolRunContext => ({
  sessionId: 's1',
  replyId: 'r1',
  signal: new AbortController().signal,
  caller: { kind: 'reply' },
  citedUrls: new Map(),
  isActive: () => true,
  onProgress: () => undefined,
  readReplyState: () => undefined,
  writeReplyState: () => undefined,
})

const makeEchoCapability = (id: string, toolName: string): ToolCapability => ({
  id,
  declareTools: ({ enabledCapabilities }) =>
    enabledCapabilities[id] === false
      ? []
      : [
          {
            name: toolName,
            description: `Echo tool for ${id}.`,
            input_schema: {
              type: 'object',
              required: ['value'],
              properties: { value: { type: 'string' } },
            },
          },
        ],
  instructions: (names) => (names.has(toolName) ? `Instructions for ${id}` : null),
  handles: (name) => name === toolName,
  effectOf: () => 'read',
  run: async (call) => ({
    status: 'ok',
    content: `echo:${JSON.stringify(call.input)}`,
  }),
  serializeForArchive: (call) => [{ type: 'MARKDOWN', content: `archived:${call.name}` }],
})

describe('lib-tools: withSummaryParam', () => {
  it('prepends required summary first without mutating input schema', () => {
    const original = {
      name: 'calc',
      description: 'Calculate an expression.',
      input_schema: {
        type: 'object',
        required: ['expr'],
        properties: { expr: { type: 'string' } },
      },
    }
    const wrapped = withSummaryParam(original)
    const props = wrapped.input_schema.properties as Record<string, unknown>
    assert.deepEqual(Object.keys(props), ['summary', 'expr'])
    assert.deepEqual(wrapped.input_schema.required, ['summary', 'expr'])
    // Original was not mutated
    assert.deepEqual(Object.keys(original.input_schema.properties), ['expr'])
  })

  it('keeps an existing summary property without duplicating it', () => {
    const custom = {
      name: 'custom',
      description: 'Custom.',
      input_schema: {
        type: 'object',
        required: ['summary', 'a'],
        properties: { summary: { type: 'string', description: 'Own' }, a: { type: 'number' } },
      },
    }
    const wrapped = withSummaryParam(custom)
    assert.deepEqual(wrapped.input_schema.required, ['summary', 'a'])
    const props = wrapped.input_schema.properties as Record<string, { description?: string }>
    assert.equal(props.summary?.description, 'Own')
  })
})

describe('lib-tools: createToolRegistry', () => {
  it('rejects duplicate capability IDs', () => {
    assert.throws(
      () => createToolRegistry([makeEchoCapability('dup', 'a'), makeEchoCapability('dup', 'b')]),
      /Duplicate ToolCapability id/
    )
  })

  it('declares tools in order with summary injected and emits composition notes only when all required capabilities are active', () => {
    const reg = createToolRegistry(
      [makeEchoCapability('alpha', 'alpha_run'), makeEchoCapability('beta', 'beta_run')],
      [{ requires: ['alpha', 'beta'], audience: 'reply', text: 'Combined alpha+beta note.' }]
    )

    const both = reg.declare({
      questionText: '',
      enabledCapabilities: { alpha: true, beta: true },
    })
    assert.deepEqual(
      both.map((t) => t.name),
      ['alpha_run', 'beta_run']
    )
    for (const tool of both) {
      const props = tool.input_schema.properties as Record<string, unknown>
      assert.equal(Object.keys(props)[0], 'summary')
    }
    assert.deepEqual(reg.instructions(new Set(['alpha_run', 'beta_run']), 'reply'), [
      'Instructions for alpha',
      'Instructions for beta',
      'Combined alpha+beta note.',
    ])
    // Note omitted when only alpha is active or audience mismatches
    assert.deepEqual(reg.instructions(new Set(['alpha_run']), 'reply'), ['Instructions for alpha'])
    assert.deepEqual(reg.instructions(new Set(['alpha_run', 'beta_run']), 'agent'), [
      'Instructions for alpha',
      'Instructions for beta',
    ])
  })

  it('routes calls, resolves unknown tools as errors, and delegates archive serialization', async () => {
    const reg = createToolRegistry([makeEchoCapability('alpha', 'alpha_run')])
    assert.equal(reg.capabilityIdOf('alpha_run'), 'alpha')
    assert.equal(reg.capabilityIdOf('missing'), null)
    assert.equal(reg.effectOf('alpha_run'), 'read')
    assert.equal(reg.effectOf('missing'), 'session')

    const ok = await reg.run({ id: '1', name: 'alpha_run', input: { value: 'hi' } }, runCtx())
    assert.equal(ok.status, 'ok')
    assert.equal(ok.capabilityId, 'alpha')
    assert.equal(ok.content, 'echo:{"value":"hi"}')

    const err = await reg.run({ id: '2', name: 'missing', input: {} }, runCtx())
    assert.equal(err.status, 'error')
    assert.match(err.content, /Unknown tool: missing/)

    assert.deepEqual(
      reg.serializeForArchive({ id: '1', name: 'alpha_run', input: {} }, undefined),
      [{ type: 'MARKDOWN', content: 'archived:alpha_run' }]
    )
    assert.equal(reg.serializeForArchive({ id: '2', name: 'missing', input: {} }, undefined), null)
  })

  it('aggregates capability compaction ledger sections in registration order and skips empty ones', () => {
    const withLedger: ToolCapability = {
      ...makeEchoCapability('alpha', 'alpha_run'),
      buildCompactionLedger: (entries) =>
        entries.length > 0
          ? { title: 'Alpha facts', lines: entries.map((e) => `- ${e.call.name}`) }
          : null,
    }
    const emptyLedger: ToolCapability = {
      ...makeEchoCapability('beta', 'beta_run'),
      buildCompactionLedger: () => ({ title: 'Empty', lines: [] }),
    }
    const reg = createToolRegistry([withLedger, emptyLedger])
    const sections = reg.buildCompactionLedger(
      new Map([
        ['alpha', [{ call: { id: 'c1', name: 'alpha_run', input: {} } }]],
        ['beta', [{ call: { id: 'c2', name: 'beta_run', input: {} } }]],
      ]),
      new Map()
    )
    assert.deepEqual(sections, [{ title: 'Alpha facts', lines: ['- alpha_run'] }])
  })

  it('exposes describe, agentProfile, presenterFor, toggles, snapshotEnabled, statesByCapability, and turnHooks (SPEC Guarantee 3)', () => {
    let alphaEnabled = true
    const presenter = {
      summarize: () => ({ lane: 'alpha', liveVerb: 'Running' }),
      renderActivity: () => null,
    }
    const profile = {
      thinking: false,
      system: 'Child prompt',
      tools: ['beta_run'],
      context: 'clean' as const,
      finish: {
        name: 'finish_alpha',
        description: 'Done.',
        input_schema: { type: 'object', properties: {} },
      },
      limits: { maxRounds: 2, maxToolCalls: 4 },
      task: () => ({ kind: 'ok' as const, message: 'go' }),
      complete: async () => ({ content: 'ok', sources: [] }),
    }
    const alpha: ToolCapability = {
      ...makeEchoCapability('alpha', 'alpha_run'),
      toggle: {
        id: 'alpha',
        label: () => 'Alpha',
        icon: null,
        isEnabled: () => alphaEnabled,
        setEnabled: (next) => {
          alphaEnabled = next
        },
        subscribe: () => () => undefined,
      },
      describe: (name, audience) =>
        name === 'alpha_run' && audience === 'reply'
          ? {
              name: 'alpha_run',
              description: 'Reply-only alpha tool.',
              input_schema: {
                type: 'object',
                required: ['value'],
                properties: { value: { type: 'string' } },
              },
            }
          : null,
      agentProfile: (name) => (name === 'alpha_run' ? profile : null),
      presenter,
      buildCompactionLedger: (_entries, states) =>
        states.length > 0 ? { title: 'Alpha states', lines: states.map((s) => String(s)) } : null,
      turnHooks: { onReplyHydrated: (s) => s },
    }
    const beta = makeEchoCapability('beta', 'beta_run')
    const reg = createToolRegistry([alpha, beta])

    // toggles & snapshotEnabled reflect live toggle state
    assert.deepEqual(
      reg.toggles.map((t) => t.id),
      ['alpha']
    )
    assert.deepEqual(reg.snapshotEnabled(), { alpha: true })
    reg.toggles[0]?.setEnabled(false)
    assert.deepEqual(reg.snapshotEnabled(), { alpha: false })

    // describe prefers explicit cap.describe(name, audience), falls back to declare(), and wraps summary
    const describedReply = reg.describe('alpha_run', 'reply')
    assert.ok(describedReply)
    assert.equal(describedReply.description, 'Reply-only alpha tool.')
    assert.equal(
      Object.keys(describedReply.input_schema.properties as Record<string, unknown>)[0],
      'summary'
    )
    const describedAgent = reg.describe('alpha_run', 'agent')
    assert.ok(describedAgent)
    assert.equal(describedAgent.description, 'Echo tool for alpha.')
    assert.equal(reg.describe('unknown', 'reply'), null)

    // agentProfile, presenterFor, turnHooks, and statesByCapability in buildCompactionLedger
    assert.equal(reg.agentProfile('alpha_run'), profile)
    assert.equal(reg.agentProfile('beta_run'), null)
    assert.equal(reg.presenterFor('alpha', 'alpha_run'), presenter)
    assert.equal(reg.presenterFor(undefined, 'alpha_run'), presenter)
    assert.equal(reg.presenterFor('beta', 'beta_run'), null)
    assert.deepEqual(
      reg.turnHooks.map((h) => h.capabilityId),
      ['alpha']
    )
    assert.deepEqual(reg.buildCompactionLedger(new Map(), new Map([['alpha', ['state-v1']]])), [
      { title: 'Alpha states', lines: ['state-v1'] },
    ])
  })

  it('expands impliedCapabilities transitively without cycles, collects declareAgentProfiles, and fires workflow composition notes', () => {
    const webCap = makeEchoCapability('web', 'web_find')
    const researchProfile = {
      id: 'deep',
      thinking: true,
      system: 'Deep role',
      tools: ['web_find'],
      context: 'clean' as const,
      finishMode: 'tool' as const,
      finish: {
        name: 'finish_deep',
        description: 'Finish deep run.',
        input_schema: { type: 'object', properties: {} },
      },
      limits: { maxRounds: 6, maxToolCalls: 8 },
      task: () => ({ kind: 'ok' as const, message: 'investigate' }),
      complete: async () => ({ content: 'done', sources: [] }),
    }
    const workflowCap: ToolCapability = {
      id: 'workflow',
      declareTools: () => [],
      declareAgentProfiles: ({ enabledCapabilities }) =>
        enabledCapabilities.workflow ? [researchProfile] : [],
      instructions: (_names, audience, enabled) =>
        audience === 'reply' && enabled?.workflow ? 'Workflow instructions' : null,
      handles: () => false,
      effectOf: () => 'session',
      agentProfile: (name) => (name === 'deep' ? researchProfile : null),
      run: async () => ({ status: 'error', content: 'unused' }),
    }
    let seenProfiles: readonly string[] = []
    const consumerCap: ToolCapability = {
      id: 'runner',
      declareTools: ({ declaredProfilesSoFar }) => {
        seenProfiles = (declaredProfilesSoFar ?? []).map((p) => p.id ?? '')
        return [
          {
            name: 'run_child',
            description: 'Run child.',
            input_schema: { type: 'object', properties: {} },
          },
        ]
      },
      instructions: (names, audience) =>
        audience === 'reply' && names.has('run_child') ? 'Runner instructions' : null,
      handles: (name) => name === 'run_child',
      effectOf: () => 'spawn',
      run: async () => ({ status: 'ok', content: 'started' }),
    }

    // Put consumer BEFORE workflow to verify 2-pass profile collection is order-independent,
    // and include a cycle in impliedCapabilities to verify termination.
    const reg = createToolRegistry(
      [consumerCap, webCap, workflowCap],
      [{ requires: ['workflow', 'runner'], audience: 'reply', text: 'Workflow + Runner note.' }],
      { workflow: ['web'], web: ['workflow'] }
    )

    // With workflow OFF and web OFF: web_find is omitted, no profiles, no workflow note.
    const offTools = reg.declare({
      questionText: 'hi',
      enabledCapabilities: { workflow: false, web: false },
    })
    assert.deepEqual(
      offTools.map((t) => t.name),
      ['run_child']
    )
    assert.deepEqual(seenProfiles, [])
    assert.deepEqual(
      reg.instructions(new Set(['run_child']), 'reply', { workflow: false, web: false }),
      ['Runner instructions']
    )

    // With workflow ON and web OFF: impliedCapabilities enables web for the turn, profile is
    // visible to runner regardless of order, and composition note fires.
    const onTools = reg.declare({
      questionText: 'hi',
      enabledCapabilities: { workflow: true, web: false },
    })
    assert.deepEqual(
      onTools.map((t) => t.name),
      ['run_child', 'web_find']
    )
    assert.deepEqual(seenProfiles, ['deep'])
    assert.deepEqual(
      reg.declareProfiles({
        questionText: 'hi',
        enabledCapabilities: { workflow: true, web: false },
      }),
      [researchProfile]
    )
    assert.deepEqual(
      reg.instructions(new Set(['run_child', 'web_find']), 'reply', {
        workflow: true,
        web: false,
      }),
      [
        'Runner instructions',
        'Instructions for web',
        'Workflow instructions',
        'Workflow + Runner note.',
      ]
    )
  })
})
