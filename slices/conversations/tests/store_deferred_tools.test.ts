import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyApiError,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
  type ModelSpec,
} from '@deepseek-chat/lib-agent'
import {
  TOOL_SEARCH_TOOL_NAME,
  createToolRegistry,
  type ToolCapability,
  type ToolDefinition,
} from '@deepseek-chat/lib-tools'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { memoryBlobStore, memoryStore } from '@deepseek-chat/test-support'
import { createTestSlice } from './harness.js'
import { memorySessionStore } from './memorySessionStore.js'

Object.assign(globalThis, {
  document: { visibilityState: 'hidden' },
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
})

const emitStream = (
  blocks: readonly (
    | { readonly kind: 'text'; readonly text: string }
    | {
        readonly kind: 'call'
        readonly id: string
        readonly name: string
        readonly input: unknown
      }
  )[],
  stopReason: 'end_turn' | 'tool_use'
): MessageStreamEvent[] => [
  {
    type: 'message_start',
    message: {
      id: 'm1',
      model: 'test-model',
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
    },
  },
  ...blocks.flatMap((block, index): MessageStreamEvent[] => [
    {
      type: 'content_block_start',
      index,
      content_block:
        block.kind === 'text'
          ? { type: 'text', text: '' }
          : { type: 'tool_use', id: block.id, name: block.name, input: {} },
    },
    {
      type: 'content_block_delta',
      index,
      delta:
        block.kind === 'text'
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    },
    { type: 'content_block_stop', index },
  ]),
  {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 10 },
  },
  { type: 'message_stop' },
]

const makeProvider = (
  spec: ModelSpec,
  script: (req: CreateMessageRequest, index: number) => MessageStreamEvent[]
): { readonly provider: ModelProvider; readonly requests: CreateMessageRequest[] } => {
  const requests: CreateMessageRequest[] = []
  const provider: ModelProvider = {
    id: spec.provider,
    label: spec.label,
    defaultModel: spec.id,
    models: [spec],
    isConfigured: () => true,
    modelSpec: () => spec,
    classifyError: classifyApiError,
    streamMessage: async function* (body) {
      const idx = requests.length
      requests.push(structuredClone(body))
      for (const event of script(body, idx)) {
        yield event
      }
    },
  }
  return { provider, requests }
}

const makeDynamicDeferredCap = (
  getActiveTools: () => readonly {
    readonly name: string
    readonly groupId: string
    readonly groupLabel: string
    readonly description?: string
  }[]
): ToolCapability => ({
  id: 'ext',
  declareTools: () =>
    getActiveTools().map(
      (item): ToolDefinition => ({
        name: item.name,
        description: item.description ?? `Run ${item.name}`,
        input_schema: { type: 'object', properties: { arg: { type: 'string' } } },
        defer_loading: true,
      })
    ),
  deferredMeta: (name) => {
    const found = getActiveTools().find((item) => item.name === name)
    if (!found) {
      return null
    }
    return {
      groupId: found.groupId,
      groupLabel: found.groupLabel,
      shortName: name.split('__').at(-1) ?? name,
      groupNote: `Group note for ${found.groupLabel}.`,
    }
  },
  instructions: () => 'External tools are available.',
  handles: (name) => name.startsWith('ext__'),
  effectOf: () => 'read',
  run: async (call) => ({ status: 'ok', content: `executed:${call.name}` }),
})

const FLASH_SPEC: ModelSpec = {
  id: 'deepseek-flash',
  provider: 'deepseek',
  label: 'DeepSeek Flash',
  contextWindow: 1_048_576,
  maxOutputTokens: 16_384,
  capabilities: {
    thinking: true,
    vision: true,
    documents: true,
    tools: true,
    promptCaching: true,
    deferredTools: true,
  },
}

const LEGACY_SPEC: ModelSpec = {
  ...FLASH_SPEC,
  id: 'deepseek-v4-pro',
  label: 'DeepSeek V4 Pro',
  capabilities: {
    ...FLASH_SPEC.capabilities,
    deferredTools: false,
  },
}

describe('conversations store: deferred tool loading, change-only manifest, stale-ref filtering, and token metering', () => {
  it('injects change-only <available_deferred_tools>, replays tool_reference blocks, filters stale refs on disconnect, and keeps auto-title prefix identical', async () => {
    let activeTools = [
      { name: 'ext__alpha__ping', groupId: 'alpha', groupLabel: 'Alpha' },
      { name: 'ext__alpha__stat', groupId: 'alpha', groupLabel: 'Alpha' },
    ]
    const cap = makeDynamicDeferredCap(() => activeTools)
    const registry = createToolRegistry([cap])

    const { provider, requests } = makeProvider(FLASH_SPEC, (req, idx) => {
      // Auto-title calls have thinking: disabled
      if (req.thinking?.type === 'disabled') {
        return emitStream([{ kind: 'text', text: 'Alpha Session' }], 'end_turn')
      }
      if (idx === 0) {
        return emitStream(
          [
            {
              kind: 'call',
              id: 'call-search-1',
              name: TOOL_SEARCH_TOOL_NAME,
              input: { summary: 'Loading ping tool', names: ['ext__alpha__ping'] },
            },
          ],
          'tool_use'
        )
      }
      if (idx === 1) {
        return emitStream(
          [
            {
              kind: 'call',
              id: 'call-ping-1',
              name: 'ext__alpha__ping',
              input: { summary: 'Pinging Alpha', arg: 'hi' },
            },
          ],
          'tool_use'
        )
      }
      return emitStream([{ kind: 'text', text: `Reply ${idx}` }], 'end_turn')
    })

    const slice = createTestSlice({
      log: new EventLog(),
      provider,
      store: memoryStore({ 'chat-demo:thinking': 'true' }),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: registry,
      platform: 'desktop',
      getLocationLabel: () => '',
      autoTitle: true,
    })

    await slice.commands.init()

    // Turn 1: emits <available_deferred_tools>, calls tool_search -> tool_reference -> ext__alpha__ping
    slice.commands.setDraft(null, 'Turn 1')
    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()
    await new Promise((r) => setTimeout(r, 20))

    const sid = slice.getState().activeId
    assert.ok(sid)

    const r1 = requests[0]
    const r2 = requests[1]
    const r3 = requests[2]
    const autoTitleReq = requests[3]
    assert.ok(r1 && r2 && r3 && autoTitleReq)

    // Round 1 declares deferred tools + eager tool_search, and includes <available_deferred_tools>
    assert.equal(r1.tools.find((t) => t.name === 'ext__alpha__ping')?.defer_loading, true)
    assert.equal(r1.tools.find((t) => t.name === TOOL_SEARCH_TOOL_NAME)?.defer_loading, undefined)
    assert.match(String(r1.messages[0]?.content), /<available_deferred_tools>/)
    assert.match(String(r1.messages[0]?.content), /ext__alpha__ping/)

    // Round 2 replays tool_reference inside tool_result.content
    const r2ToolUser = r2.messages[2]
    assert.equal(r2ToolUser?.role, 'user')
    assert.ok(r2ToolUser && Array.isArray(r2ToolUser.content))
    const r2ResultBlock = (r2ToolUser.content as Array<{ type: string; content: unknown }>)[0]
    assert.ok(
      r2ResultBlock && Array.isArray(r2ResultBlock.content),
      'tool_result content is block array'
    )
    assert.deepEqual(r2ResultBlock.content[0], {
      type: 'tool_reference',
      tool_name: 'ext__alpha__ping',
    })
    assert.equal(r2.system, r1.system, 'system prompt byte-identical across rounds')

    // Auto-title fork reuses the exact Turn 1 prefix (system, tools, messages[0..last-1])
    assert.equal(autoTitleReq.system, r3.system)
    assert.deepEqual(autoTitleReq.tools, r3.tools)
    assert.deepEqual(autoTitleReq.messages[0], r3.messages[0])
    assert.deepEqual(autoTitleReq.messages[2], r3.messages[2])

    // Turn 2 with UNCHANGED deferred tools: does NOT repeat <available_deferred_tools>
    const beforeT2 = requests.length
    slice.commands.setDraft(sid, 'Turn 2 unchanged')
    assert.equal(slice.commands.send(sid), true)
    await slice.commands.whenIdle()
    const t2Req = requests[beforeT2]
    assert.ok(t2Req)
    const t2UserText = String(t2Req.messages.at(-1)?.content)
    assert.equal(
      t2UserText.includes('<available_deferred_tools>'),
      false,
      'unchanged deferred manifest omitted on Turn 2 for KV-cache stability'
    )

    // Turn 3: disconnect ext__alpha__ping and add ext__beta__run
    activeTools = [
      { name: 'ext__alpha__stat', groupId: 'alpha', groupLabel: 'Alpha' },
      { name: 'ext__beta__run', groupId: 'beta', groupLabel: 'Beta' },
    ]
    const beforeT3 = requests.length
    slice.commands.setDraft(sid, 'Turn 3 after server swap')
    assert.equal(slice.commands.send(sid), true)
    await slice.commands.whenIdle()
    const t3Req = requests[beforeT3]
    assert.ok(t3Req)

    // Updated manifest emitted on Turn 3 user message
    const t3UserText = String(t3Req.messages.at(-1)?.content)
    assert.match(t3UserText, /<available_deferred_tools>/)
    assert.match(t3UserText, /ext__beta__run/)
    assert.equal(t3UserText.includes('ext__alpha__ping'), false)

    // CRITICAL INVARIANT: Historical tool_reference for removed ext__alpha__ping MUST be filtered out!
    const allRefsInT3: string[] = []
    for (const msg of t3Req.messages) {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_result' && Array.isArray(block.content)) {
            for (const sub of block.content) {
              if (sub.type === 'tool_reference') {
                allRefsInT3.push(sub.tool_name)
              }
            }
          }
        }
      }
    }
    assert.equal(
      allRefsInT3.includes('ext__alpha__ping'),
      false,
      'stale tool_reference for disconnected tool must never be sent on wire'
    )

    // Turn 4: disable ALL deferred tools -> emits empty transition notice once
    activeTools = []
    const beforeT4 = requests.length
    slice.commands.setDraft(sid, 'Turn 4 all off')
    assert.equal(slice.commands.send(sid), true)
    await slice.commands.whenIdle()
    const t4Req = requests[beforeT4]
    assert.ok(t4Req)
    assert.match(String(t4Req.messages.at(-1)?.content), /No deferred tools are currently active/)

    // Turn 5: still empty -> omits notice
    const beforeT5 = requests.length
    slice.commands.setDraft(sid, 'Turn 5 still off')
    assert.equal(slice.commands.send(sid), true)
    await slice.commands.whenIdle()
    const t5Req = requests[beforeT5]
    assert.ok(t5Req)
    assert.equal(
      String(t5Req.messages.at(-1)?.content).includes('<available_deferred_tools>'),
      false
    )

    slice.dispose()
  })

  it('filters stale tool_reference even inside an inProgress reply if a tool disappears mid-turn', async () => {
    let activeTools = [
      { name: 'ext__alpha__flaky', groupId: 'alpha', groupLabel: 'Alpha' },
      { name: 'ext__alpha__stable', groupId: 'alpha', groupLabel: 'Alpha' },
    ]
    const cap = makeDynamicDeferredCap(() => activeTools)
    const registry = createToolRegistry([cap])

    const { provider, requests } = makeProvider(FLASH_SPEC, (_req, idx) => {
      if (idx === 0) {
        return emitStream(
          [
            {
              kind: 'call',
              id: 'call-search-mid',
              name: TOOL_SEARCH_TOOL_NAME,
              input: {
                summary: 'Loading flaky and stable',
                names: ['ext__alpha__flaky', 'ext__alpha__stable'],
              },
            },
          ],
          'tool_use'
        )
      }
      return emitStream([{ kind: 'text', text: 'Handled disconnect mid-turn.' }], 'end_turn')
    })

    // Wrap run so right after tool_search finishes, ext__alpha__flaky disconnects before Round 2!
    const wrappedRegistry = {
      ...registry,
      run: async (
        call: Parameters<typeof registry.run>[0],
        ctx: Parameters<typeof registry.run>[1]
      ) => {
        const res = await registry.run(call, ctx)
        if (call.name === TOOL_SEARCH_TOOL_NAME) {
          activeTools = [{ name: 'ext__alpha__stable', groupId: 'alpha', groupLabel: 'Alpha' }]
        }
        return res
      },
    }

    const slice = createTestSlice({
      log: new EventLog(),
      provider,
      store: memoryStore({ 'chat-demo:thinking': 'false' }),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: wrappedRegistry,
      platform: 'desktop',
      getLocationLabel: () => '',
      autoTitle: false,
    })

    await slice.commands.init()
    slice.commands.setDraft(null, 'Run mid-turn disconnect')
    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()

    const r2 = requests[1]
    assert.ok(r2)
    const r2ToolUser = r2.messages[2]
    assert.ok(r2ToolUser && Array.isArray(r2ToolUser.content))
    const resultBlock = (r2ToolUser.content as Array<{ type: string; content: unknown }>)[0]
    assert.ok(resultBlock && Array.isArray(resultBlock.content))
    const refs = (resultBlock.content as Array<{ type: string; tool_name?: string }>)
      .filter((b) => b.type === 'tool_reference')
      .map((b) => b.tool_name)
    assert.deepEqual(
      refs,
      ['ext__alpha__stable'],
      'inProgress replay strips disconnected ext__alpha__flaky while keeping ext__alpha__stable'
    )
    slice.dispose()
  })

  it('excludes unloaded defer_loading schemas from compaction estimation and re-emits <available_deferred_tools> after manual compaction', async () => {
    // 60 huge deferred tools (~18K tokens of schemas) on a small 16K context model:
    // if deferred schemas were wrongly counted upfront, Turn 1 would overflow or trigger fit compaction!
    const hugeDesc = 'x'.repeat(1_200)
    const activeTools = Array.from({ length: 60 }, (_, idx) => ({
      name: `ext__huge__tool_${idx}`,
      groupId: 'huge',
      groupLabel: 'Huge',
      description: hugeDesc,
    }))
    const cap = makeDynamicDeferredCap(() => activeTools)
    const registry = createToolRegistry([cap])
    const tightSpec: ModelSpec = {
      ...FLASH_SPEC,
      contextWindow: 16_000,
      maxOutputTokens: 2_048,
    }

    const { provider, requests } = makeProvider(tightSpec, (req) => {
      if (req.thinking?.type === 'disabled') {
        return emitStream(
          [
            {
              kind: 'text',
              text: '## Goal\nTest deferred tools.\n\n## Next Steps\nContinue after checkpoint.',
            },
          ],
          'end_turn'
        )
      }
      return emitStream([{ kind: 'text', text: 'Ok!' }], 'end_turn')
    })

    const slice = createTestSlice({
      log: new EventLog(),
      provider,
      store: memoryStore({ 'chat-demo:thinking': 'true' }),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: registry,
      platform: 'desktop',
      getLocationLabel: () => '',
      autoTitle: false,
    })

    await slice.commands.init()
    slice.commands.setDraft(null, 'Hello')
    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()

    const sid = slice.getState().activeId
    assert.ok(sid)
    assert.equal(
      slice.getChatCheckpoints(sid).length,
      0,
      'huge unloaded deferred schemas did not trigger false compaction'
    )

    // Manual compaction rides prefix cleanly
    const compactOutcome = await slice.commands.compact(sid)
    assert.equal(compactOutcome, 'compacted')

    // Next turn after checkpoint automatically re-emits <available_deferred_tools>
    const beforePostCompact = requests.length
    slice.commands.setDraft(sid, 'After checkpoint')
    assert.equal(slice.commands.send(sid), true)
    await slice.commands.whenIdle()
    const postCompactReq = requests[beforePostCompact]
    assert.ok(postCompactReq)
    assert.match(
      String(postCompactReq.messages.at(-1)?.content),
      /<available_deferred_tools>/,
      're-emits deferred tool manifest after compaction checkpoint'
    )

    slice.dispose()
  })

  it('falls back cleanly to eager declarations on models with deferredTools: false', async () => {
    const cap = makeDynamicDeferredCap(() => [
      { name: 'ext__alpha__ping', groupId: 'alpha', groupLabel: 'Alpha' },
    ])
    const registry = createToolRegistry([cap])
    const { provider, requests } = makeProvider(LEGACY_SPEC, () =>
      emitStream([{ kind: 'text', text: 'Legacy reply' }], 'end_turn')
    )

    const slice = createTestSlice({
      log: new EventLog(),
      provider,
      store: memoryStore({ 'chat-demo:thinking': 'false' }),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: registry,
      platform: 'desktop',
      getLocationLabel: () => '',
      autoTitle: false,
    })

    await slice.commands.init()
    slice.commands.setDraft(null, 'Legacy turn')
    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()

    const req = requests[0]
    assert.ok(req)
    assert.equal(
      req.tools.some((t) => t.name === TOOL_SEARCH_TOOL_NAME),
      false
    )
    assert.equal(
      Object.hasOwn(req.tools.find((t) => t.name === 'ext__alpha__ping') ?? {}, 'defer_loading'),
      false
    )
    assert.equal(String(req.messages[0]?.content).includes('<available_deferred_tools>'), false)
    slice.dispose()
  })
})
