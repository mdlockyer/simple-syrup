import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_GROUP_EXPANSION_RESULTS,
  MAX_MANIFEST_FULL_TOOLS,
  TOOL_SEARCH_CAPABILITY_ID,
  TOOL_SEARCH_TOOL_NAME,
  createToolRegistry,
  getToolSearchInstructions,
  type DeferredToolMeta,
  type ToolCapability,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-chat/lib-tools'

const makeCtx = (overrides: Partial<ToolRunContext> = {}): ToolRunContext => ({
  sessionId: 's1',
  replyId: 'r1',
  signal: new AbortController().signal,
  caller: { kind: 'reply' },
  citedUrls: new Map(),
  isActive: () => true,
  onProgress: () => undefined,
  readReplyState: () => undefined,
  writeReplyState: () => undefined,
  ...overrides,
})

const makeDeferredCapability = (
  id: string,
  tools: readonly {
    readonly name: string
    readonly description: string
    readonly properties?: Record<string, unknown>
    readonly meta: DeferredToolMeta
  }[]
): ToolCapability => {
  const byName = new Map(tools.map((item) => [item.name, item]))
  return {
    id,
    declareTools: ({ enabledCapabilities }) =>
      enabledCapabilities[id] === false
        ? []
        : tools.map(
            (item): ToolDefinition => ({
              name: item.name,
              description: item.description,
              input_schema: { type: 'object', properties: item.properties ?? {} },
              defer_loading: true,
            })
          ),
    instructions: () => null,
    deferredMeta: (name) => byName.get(name)?.meta ?? null,
    handles: (name) => byName.has(name),
    effectOf: () => 'read',
    run: async () => ({ status: 'ok', content: 'ran' }),
  }
}

const makeEagerCapability = (id: string, toolName: string): ToolCapability => ({
  id,
  declareTools: () => [
    {
      name: toolName,
      description: `Eager ${toolName}`,
      input_schema: { type: 'object', properties: {} },
    },
  ],
  instructions: () => null,
  handles: (name) => name === toolName,
  effectOf: () => 'read',
  run: async () => ({ status: 'ok', content: 'eager' }),
})

describe('libs/tools deferred tool loading & tool_search', () => {
  it('declares tool_search only when deferredSupported is true and deferred tools exist; strips defer_loading otherwise', () => {
    const eager = makeEagerCapability('core', 'read_item')
    const deferred = makeDeferredCapability('ext', [
      {
        name: 'ext__alpha__bash',
        description: 'Run shell command',
        meta: { groupId: 'g-alpha', groupLabel: 'Alpha', shortName: 'bash' },
      },
    ])
    const registry = createToolRegistry([eager, deferred])

    const unsupported = registry.declare({
      questionText: 'hi',
      enabledCapabilities: { core: true, ext: true },
      deferredSupported: false,
    })
    assert.equal(
      unsupported.some((t) => t.name === TOOL_SEARCH_TOOL_NAME),
      false,
      'tool_search omitted when deferredSupported is false'
    )
    const eagerExt = unsupported.find((t) => t.name === 'ext__alpha__bash')
    assert.ok(eagerExt)
    assert.equal(Object.hasOwn(eagerExt, 'defer_loading'), false, 'defer_loading stripped')

    const supportedNoDeferred = registry.declare({
      questionText: 'hi',
      enabledCapabilities: { core: true, ext: false },
      deferredSupported: true,
    })
    assert.equal(
      supportedNoDeferred.some((t) => t.name === TOOL_SEARCH_TOOL_NAME),
      false,
      'tool_search omitted when no deferred tools are active'
    )

    const supported = registry.declare({
      questionText: 'hi',
      enabledCapabilities: { core: true, ext: true },
      deferredSupported: true,
    })
    const searchTool = supported.find((t) => t.name === TOOL_SEARCH_TOOL_NAME)
    assert.ok(searchTool, 'tool_search declared when deferred tools exist')
    assert.equal(searchTool.defer_loading, undefined, 'tool_search itself is eager')
    const props = searchTool.input_schema.properties as Record<string, unknown>
    assert.equal(Object.keys(props)[0], 'summary', 'tool_search carries leading summary field')
    assert.equal(supported.find((t) => t.name === 'ext__alpha__bash')?.defer_loading, true)
    assert.equal(registry.effectOf(TOOL_SEARCH_TOOL_NAME), 'read')
    assert.equal(registry.capabilityIdOf(TOOL_SEARCH_TOOL_NAME), TOOL_SEARCH_CAPABILITY_ID)
  })

  it('supports exact names, group expansion, prefix wildcards, BM25 keyword + required terms, and already-eager hints', async () => {
    const eager = makeEagerCapability('core', 'read_local')
    const deferred = makeDeferredCapability('ext', [
      {
        name: 'ext__alpha__list_issues',
        description: 'List open repository issues and filter by label',
        properties: { repo: { type: 'string', description: 'Repository slug' } },
        meta: {
          groupId: 'alpha',
          groupLabel: 'Alpha Tracker',
          shortName: 'list_issues',
          groupNote: 'Always pass owner/repo — never bare names.',
        },
      },
      {
        name: 'ext__alpha__create_pull_request',
        description: 'Create a pull request from a branch',
        properties: { branch: { type: 'string', description: 'Source branch name' } },
        meta: {
          groupId: 'alpha',
          groupLabel: 'Alpha Tracker',
          shortName: 'create_pull_request',
          groupNote: 'Always pass owner/repo — never bare names.',
        },
      },
      {
        name: 'ext__beta__run_sql',
        description: 'Execute a read-only SQL query against analytics',
        properties: { sql: { type: 'string', description: 'SQL statement' } },
        meta: {
          groupId: 'beta',
          groupLabel: 'Beta DB',
          shortName: 'run_sql',
          keywords: ['postgres', 'database'],
          groupNote: 'Use LIMIT on exploratory queries.',
        },
      },
    ])
    const registry = createToolRegistry([eager, deferred])
    const declaredTools = registry.declare({
      questionText: 'check',
      enabledCapabilities: { core: true, ext: true },
      deferredSupported: true,
    })

    // Exact names + already-eager + missing + lazy groupNote (sanitized of em dash)
    const exactRes = await registry.run(
      {
        id: 'c1',
        name: TOOL_SEARCH_TOOL_NAME,
        input: {
          summary: 'Loading issue list tool',
          names: ['ext__alpha__list_issues', 'read_local', 'no_such_tool'],
        },
      },
      makeCtx({ declaredTools })
    )
    assert.equal(exactRes.status, 'ok')
    assert.deepEqual(exactRes.loadedTools, ['ext__alpha__list_issues'])
    assert.match(exactRes.content, /Already available directly: read_local/)
    assert.match(exactRes.content, /Not found in active deferred tools: no_such_tool/)
    assert.match(
      exactRes.content,
      /Alpha Tracker notes: Always pass owner\/repo - never bare names/
    )
    assert.ok(!exactRes.content.includes('—'), 'groupNote em dashes sanitized')

    // Second load from the SAME group with alreadyLoadedToolNames omits duplicate groupNote
    const secondAlphaRes = await registry.run(
      {
        id: 'c2',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Loading PR tool', names: ['create_pull_request'] },
      },
      makeCtx({
        declaredTools,
        alreadyLoadedToolNames: new Set(['ext__alpha__list_issues']),
      })
    )
    assert.deepEqual(secondAlphaRes.loadedTools, ['ext__alpha__create_pull_request'])
    assert.ok(
      !secondAlphaRes.content.includes('Alpha Tracker notes:'),
      'does not repeat groupNote once a tool from that group is already loaded'
    )

    // Keyword query with +required term
    const kwRes = await registry.run(
      {
        id: 'c3',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Searching database tools', query: '+postgres sql' },
      },
      makeCtx({ declaredTools })
    )
    assert.deepEqual(kwRes.loadedTools, ['ext__beta__run_sql'])
    assert.match(kwRes.content, /Beta DB notes: Use LIMIT/)

    // Required +term that matches nothing rejects tools matching only optional terms (`sql`)
    const missRes = await registry.run(
      {
        id: 'c4',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Searching missing tools', query: '+kubernetes sql' },
      },
      makeCtx({ declaredTools })
    )
    assert.equal(missRes.status, 'ok')
    assert.equal(missRes.loadedTools, undefined)
    assert.match(missRes.content, /No matching deferred tools found/)

    // Group name expansion & wildcard prefix
    const groupRes = await registry.run(
      {
        id: 'c5',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Loading Alpha group', names: ['Alpha Tracker'] },
      },
      makeCtx({ declaredTools })
    )
    assert.deepEqual(groupRes.loadedTools, [
      'ext__alpha__create_pull_request',
      'ext__alpha__list_issues',
    ])

    const wildcardRes = await registry.run(
      {
        id: 'c6',
        name: TOOL_SEARCH_TOOL_NAME,
        input: { summary: 'Loading beta prefix', names: ['ext__beta__*'] },
      },
      makeCtx({ declaredTools })
    )
    assert.deepEqual(wildcardRes.loadedTools, ['ext__beta__run_sql'])
  })

  it('formats deterministic <available_deferred_tools> manifests and caps previews above MAX_MANIFEST_FULL_TOOLS', () => {
    const many = Array.from({ length: MAX_MANIFEST_FULL_TOOLS + 10 }, (_, idx) => ({
      name: `ext__big__tool_${String(idx).padStart(3, '0')}`,
      description: `Tool ${idx}`,
      meta: { groupId: 'big', groupLabel: 'Big Server', shortName: `tool_${idx}` },
    }))
    const registry = createToolRegistry([makeDeferredCapability('ext', many)])
    const declared = registry.declare({
      questionText: 'hi',
      enabledCapabilities: { ext: true },
      deferredSupported: true,
    })

    const m1 = registry.formatDeferredManifest(declared)
    const m2 = registry.formatDeferredManifest([...declared].reverse())
    assert.ok(m1)
    assert.equal(m1, m2, 'manifest is strictly order-independent and deterministic')
    assert.match(m1, /^<available_deferred_tools>/)
    assert.match(m1, /\+\d+ more; search with `tool_search`/)
    assert.equal(registry.formatDeferredManifest([]), null)
  })

  it('caps large group expansion at MAX_GROUP_EXPANSION_RESULTS and presents quiet Activity summaries with no tally or frontStageNote', async () => {
    const many = Array.from({ length: MAX_GROUP_EXPANSION_RESULTS + 5 }, (_, idx) => ({
      name: `ext__bulk__op_${String(idx).padStart(2, '0')}`,
      description: `Bulk op ${idx}`,
      meta: { groupId: 'bulk', groupLabel: 'Bulk', shortName: `op_${idx}` },
    }))
    const registry = createToolRegistry([makeDeferredCapability('ext', many)])
    const declaredTools = registry.declare({
      questionText: 'hi',
      enabledCapabilities: { ext: true },
      deferredSupported: true,
    })

    const res = await registry.run(
      { id: 'b1', name: TOOL_SEARCH_TOOL_NAME, input: { names: ['Bulk'] } },
      makeCtx({ declaredTools })
    )
    assert.equal(res.loadedTools?.length, MAX_GROUP_EXPANSION_RESULTS)
    assert.match(res.content, /Truncated large match/)
    assert.equal(res.frontStageNote, undefined, 'never emits frontStageNote')

    const presenter = registry.presenterFor(TOOL_SEARCH_CAPABILITY_ID, TOOL_SEARCH_TOOL_NAME)
    assert.ok(presenter)
    const summary = presenter.summarize(
      { id: 'b1', name: TOOL_SEARCH_TOOL_NAME, input: { names: ['Bulk'] } },
      {
        tool_use_id: 'b1',
        capability: TOOL_SEARCH_CAPABILITY_ID,
        content: res.content,
        status: 'ok',
        loadedTools: res.loadedTools,
        payload: res.payload,
      },
      { streaming: false, locale: 'en-US' }
    )
    assert.equal(summary.lane, TOOL_SEARCH_CAPABILITY_ID)
    assert.equal(summary.tally, undefined, 'omits tally so front-stage pill stays uncluttered')
    assert.equal(summary.detail, `Loaded ${MAX_GROUP_EXPANSION_RESULTS} tools from Bulk`)
    assert.equal(summary.meta, `${MAX_GROUP_EXPANSION_RESULTS} tools`)

    // Zero em dashes in instructions and schema
    assert.ok(!getToolSearchInstructions('reply').includes('—'))
    assert.ok(!getToolSearchInstructions('agent').includes('—'))
    const described = registry.describe(TOOL_SEARCH_TOOL_NAME, 'reply')
    assert.ok(described && !described.description.includes('—'))
  })

  it('satisfies 100-seed randomized search invariants (only declared deferred tools returned, exact lookup always hits, deterministic order)', async () => {
    let seed = 0x5eed1234
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const words = ['alpha', 'beta', 'gamma', 'delta', 'read', 'write', 'query', 'sync', 'issue']
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)] as T

    for (let trial = 0; trial < 100; trial += 1) {
      const count = 3 + Math.floor(next() * 12)
      const deferredSpecs = Array.from({ length: count }, (_, idx) => {
        const g = pick(['srv_a', 'srv_b', 'srv_c'])
        const w1 = pick(words)
        const w2 = pick(words)
        return {
          name: `d__${g}__${w1}_${w2}_${idx}`,
          description: `Perform ${w1} on ${w2} resource ${idx}`,
          meta: { groupId: g, groupLabel: g.toUpperCase(), shortName: `${w1}_${w2}_${idx}` },
        }
      })
      const registry = createToolRegistry([
        makeEagerCapability('core', 'eager_only'),
        makeDeferredCapability('ext', deferredSpecs),
      ])
      const declaredTools = registry.declare({
        questionText: '',
        enabledCapabilities: { core: true, ext: true },
        deferredSupported: true,
      })
      const deferredSet = new Set(deferredSpecs.map((s) => s.name))

      // Exact lookup always finds its target and only returns declared deferred tools.
      const target = pick(deferredSpecs)
      const exact = await registry.run(
        { id: `t-${trial}`, name: TOOL_SEARCH_TOOL_NAME, input: { names: [target.name] } },
        makeCtx({ declaredTools })
      )
      assert.deepEqual(exact.loadedTools, [target.name])

      // Keyword search only returns tools in deferredSet, respects max_results, and is deterministic.
      const q = `${pick(words)} ${pick(words)}`
      const maxResults = 1 + Math.floor(next() * 6)
      const r1 = await registry.run(
        {
          id: `q1-${trial}`,
          name: TOOL_SEARCH_TOOL_NAME,
          input: { query: q, max_results: maxResults },
        },
        makeCtx({ declaredTools })
      )
      const r2 = await registry.run(
        {
          id: `q2-${trial}`,
          name: TOOL_SEARCH_TOOL_NAME,
          input: { query: q, max_results: maxResults },
        },
        makeCtx({ declaredTools })
      )
      const loaded1 = r1.loadedTools ?? []
      assert.deepEqual(loaded1, r2.loadedTools ?? [], 'keyword ranking is deterministic')
      assert.ok(loaded1.length <= maxResults, 'respects max_results cap')
      assert.equal(new Set(loaded1).size, loaded1.length, 'no duplicate tool names returned')
      for (const name of loaded1) {
        assert.ok(deferredSet.has(name), `returned tool ${name} must be in deferred catalog`)
      }
    }
  })
})
