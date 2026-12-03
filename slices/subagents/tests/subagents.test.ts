import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ApiError,
  classifyApiError,
  createDeepSeekProvider,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
} from '@deepseek-chat/lib-agent'
import {
  createToolRegistry,
  type AgentProfileSpec,
  type ToolCapability,
  type ToolRunContext,
} from '@deepseek-chat/lib-tools'
import type { SessionDeleted, SessionHistoryReplaced } from '@deepseek-chat/spine/facts/session'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { createSubagentsSlice } from '@deepseek-chat/slice-subagents'

const sse = (events: unknown[]) =>
  new Response(
    events
      .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )

const usage = {
  input_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
}

const toolCallEvents = (
  calls: readonly { id: string; name: string; input: unknown }[]
): MessageStreamEvent[] => [
  { type: 'message_start', message: { id: 'm1', model: 'deepseek-flash', usage } },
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
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
]

const textOnlyEvents = (text: string): MessageStreamEvent[] => [
  { type: 'message_start', message: { id: 'm-text', model: 'deepseek-flash', usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
]

const toolCallStream = (calls: readonly { id: string; name: string; input: unknown }[]) =>
  sse([
    { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage } },
    ...calls.flatMap((c, i) => [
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
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage },
    { type: 'message_stop' },
  ])

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
const deferred = <T>(): Deferred<T> => {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const seeded = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const makeProvider = (
  handler: (body: CreateMessageRequest, signal: AbortSignal) => Promise<MessageStreamEvent[]>
): { provider: ModelProvider; requests: CreateMessageRequest[] } => {
  const requests: CreateMessageRequest[] = []
  const spec = {
    id: 'deepseek-flash',
    provider: 'deepseek' as const,
    label: 'Flash',
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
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
        if (signal.aborted) {
          throw new DOMException('Aborted', 'AbortError')
        }
        yield ev
      }
    },
  }
  return { provider, requests }
}

const makeProfile = (overrides: Partial<AgentProfileSpec> = {}): AgentProfileSpec => ({
  thinking: false,
  label: 'Test Researcher',
  system: 'Research carefully.',
  tools: ['read_item', 'write_item', 'spawn_researcher'],
  context: 'clean',
  finish: {
    name: 'finish_task',
    description: 'Return answer.',
    input_schema: {
      type: 'object',
      required: ['answer', 'sources'],
      properties: { answer: { type: 'string' }, sources: { type: 'array' } },
    },
  },
  limits: { maxRounds: 4, maxToolCalls: 6 },
  task: (input) => {
    const topic =
      input && typeof (input as { topic?: unknown }).topic === 'string'
        ? (input as { topic: string }).topic.trim()
        : ''
    return topic
      ? { kind: 'ok', message: `Investigate ${topic}` }
      : { kind: 'invalid', reason: 'missing topic' }
  },
  complete: async (output) => {
    const rec = output as {
      answer: string
      sources: { n: number; url: string; title: string }[]
    }
    return {
      content: rec.answer,
      sources: (rec.sources ?? []).map((s) => ({ ...s, verification: 'verified' as const })),
    }
  },
  ...overrides,
})

const makeProviderCap = (
  profile: AgentProfileSpec,
  onRun?: (call: {
    name: string
    input: unknown
  }) => Promise<{ status: 'ok' | 'error'; content: string }>
): ToolCapability => ({
  id: 'provider',
  declareTools: () => [
    {
      name: 'spawn_researcher',
      description: 'Spawn researcher',
      input_schema: {
        type: 'object',
        properties: { topic: { type: 'string' } },
        required: ['topic'],
      },
    },
    {
      name: 'read_item',
      description: 'Read item',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'write_item',
      description: 'Write item (disallowed)',
      input_schema: { type: 'object', properties: {} },
    },
  ],
  instructions: () => null,
  handles: (name) => name === 'read_item' || name === 'write_item',
  effectOf: (name) =>
    name === 'read_item' ? 'read' : name === 'spawn_researcher' ? 'spawn' : 'session',
  agentProfile: (name) => (name === 'spawn_researcher' ? profile : null),
  run: async (call) =>
    onRun ? onRun(call) : { status: 'ok', content: `item:${JSON.stringify(call.input)}` },
})

const discoverTools = (registry: ReturnType<typeof createToolRegistry>) => {
  const names = registry.declare({ questionText: '', enabledCapabilities: {} }).map((t) => t.name)
  const waitTool = names.find((n) => n === 'wait')
  const postTool = names.find((n) => n === 'post')
  assert.ok(waitTool && postTool, `expected wait & post declared, got: ${names.join(', ')}`)
  return { waitTool, postTool }
}

// ---------- tests ----------

describe('slice-subagents: spawn, read-only guard, citations, & turnHooks (SPEC 1, 3, 5)', () => {
  it('spawns a child, blocks non-read tools, delivers renumbered citations, and supports turnHooks', async () => {
    let childTurn = 0
    const forbiddenCalls: string[] = []
    const profile = makeProfile()
    const providerCap = makeProviderCap(profile, async (call) => {
      if (call.name !== 'read_item') {
        forbiddenCalls.push(call.name)
      }
      return { status: 'ok', content: `item:${JSON.stringify(call.input)}` }
    })

    const { provider, requests } = makeProvider(async () => {
      childTurn += 1
      if (childTurn === 1) {
        return toolCallEvents([
          { id: 'c1', name: 'read_item', input: { id: 'alpha' } },
          { id: 'c2', name: 'write_item', input: {} },
          {
            id: 'c3',
            name: 'post',
            input: { kind: 'finding', text: 'Found key metric', url: 'https://example.com/a' },
          },
        ])
      }
      return toolCallEvents([
        {
          id: 'c4',
          name: 'finish_task',
          input: {
            answer: 'Alpha result [1].',
            sources: [{ n: 1, url: 'https://example.com/a', title: 'Alpha Doc' }],
          },
        },
      ])
    })

    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: createToolRegistry([providerCap]),
    })
    const registry = createToolRegistry([providerCap, subagents.capability])
    const { waitTool } = discoverTools(registry)

    let persistedState: unknown
    const makeCtx = (): ToolRunContext => ({
      sessionId: 's1',
      replyId: 'r1',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map([['https://prior.example', 1]]),
      environmentContext: '<environment_context>\nDate: 2026-11-25\n</environment_context>',
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => persistedState as never,
      writeReplyState: (next) => {
        persistedState = next
      },
    })

    const spawned = await registry.run(
      { id: 'call-spawn', name: 'spawn_researcher', input: { topic: 'SSA' } },
      makeCtx()
    )
    assert.equal(spawned.status, 'ok')

    const hook = subagents.capability.turnHooks?.onTurnEndWithoutToolCalls?.({
      sessionId: 's1',
      replyId: 'r1',
      readReplyState: () => persistedState,
      writeReplyState: (next) => {
        persistedState = next
      },
    })
    assert.equal(hook?.syntheticCall.name, waitTool)

    const waited = await registry.run(
      { id: 'call-wait', name: waitTool, input: { until: 'all' } },
      makeCtx()
    )
    assert.equal(waited.status, 'ok')
    assert.match(waited.content, /Alpha result \[ref:2\]/)
    assert.match(waited.content, /Found key metric/)
    assert.equal(waited.sources?.[0]?.url, 'https://example.com/a')
    assert.equal(forbiddenCalls.length, 0)

    const firstReq = requests[0]
    assert.equal(firstReq?.model, 'deepseek-flash')
    assert.equal(firstReq?.messages[0]?.role, 'user')
    assert.match(
      String(firstReq?.messages[0]?.content ?? ''),
      /^<environment_context>[\s\S]*Investigate SSA/
    )

    const settled = subagents.capability.turnHooks?.onReplyHydrated?.({
      agents: [
        {
          runId: 'a1',
          profile: 'spawn_researcher',
          startedBy: 'c1',
          state: { status: 'running', round: 2 },
          blocks: [],
        },
      ],
      board: [],
    }) as { agents: { state: unknown }[] }
    assert.deepEqual(settled.agents[0]?.state, { status: 'stopped', reason: 'interrupted' })
    subagents.dispose()
  })
})

describe('slice-subagents: forced finish, retries, concurrency cap, & wait wakeup (SPEC 2-4)', () => {
  it('runs a forced-finish nudge with named tool_choice when child stops without finish_task, and omits tool_choice when thinking is on', async () => {
    // Case A: thinking=false, child returns prose without calling finish_task -> nudged with tool_choice
    let turnA = 0
    const profileA = makeProfile({ thinking: false, limits: { maxRounds: 3, maxToolCalls: 4 } })
    const capA = makeProviderCap(profileA)
    const { provider: provA, requests: reqsA } = makeProvider(async () => {
      turnA += 1
      if (turnA === 1) {
        return textOnlyEvents('I forgot to call finish_task.')
      }
      return toolCallEvents([
        {
          id: 'fin-a',
          name: 'finish_task',
          input: {
            answer: 'Forced answer [1].',
            sources: [{ n: 1, url: 'https://forced.test/a', title: 'A' }],
          },
        },
      ])
    })
    const sliceA = createSubagentsSlice({
      log: new EventLog(),
      provider: provA,
      toolHost: createToolRegistry([capA]),
    })
    const regA = createToolRegistry([capA, sliceA.capability])
    const { waitTool } = discoverTools(regA)
    let stateA: unknown
    const ctxA: ToolRunContext = {
      sessionId: 'sA',
      replyId: 'rA',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => stateA as never,
      writeReplyState: (next) => {
        stateA = next
      },
    }

    await regA.run({ id: 'spA', name: 'spawn_researcher', input: { topic: 'NoFinish' } }, ctxA)
    const waitedA = await regA.run({ id: 'wA', name: waitTool, input: { until: 'all' } }, ctxA)
    assert.equal(waitedA.status, 'ok')
    assert.match(waitedA.content, /Forced answer \[ref:1\]/)
    assert.deepEqual(reqsA[1]?.tool_choice, { type: 'tool', name: 'finish_task' })
    sliceA.dispose()

    // Case B: thinking=true, child exhausts maxRounds -> forced-finish omits named tool_choice
    let turnB = 0
    const profileB = makeProfile({ thinking: true, limits: { maxRounds: 1, maxToolCalls: 4 } })
    const capB = makeProviderCap(profileB)
    const { provider: provB, requests: reqsB } = makeProvider(async () => {
      turnB += 1
      if (turnB === 1) {
        return toolCallEvents([{ id: 'r-1', name: 'read_item', input: { id: '1' } }])
      }
      return toolCallEvents([
        {
          id: 'fin-b',
          name: 'finish_task',
          input: { answer: 'Wrapped after round cap.', sources: [] },
        },
      ])
    })
    const sliceB = createSubagentsSlice({
      log: new EventLog(),
      provider: provB,
      toolHost: createToolRegistry([capB]),
    })
    const regB = createToolRegistry([capB, sliceB.capability])
    let stateB: unknown
    const ctxB: ToolRunContext = {
      ...ctxA,
      sessionId: 'sB',
      replyId: 'rB',
      readReplyState: () => stateB as never,
      writeReplyState: (next) => {
        stateB = next
      },
    }
    await regB.run({ id: 'spB', name: 'spawn_researcher', input: { topic: 'Exhaust' } }, ctxB)
    const waitedB = await regB.run({ id: 'wB', name: waitTool, input: { until: 'all' } }, ctxB)
    assert.equal(waitedB.status, 'ok')
    assert.match(waitedB.content, /Wrapped after round cap/)
    assert.equal(reqsB[1]?.tool_choice, undefined, 'thinking=true must not send forced tool_choice')
    sliceB.dispose()
  })

  it('retries pre-content network failures and caps per-child concurrent read calls at maxParallelReadCalls', async () => {
    let inFlight = 0
    let peakInFlight = 0
    const releaseWave1 = deferred<undefined>()
    let wave1Seen = 0
    const profile = makeProfile()
    const cap = makeProviderCap(profile, async (call) => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      try {
        if (wave1Seen < 2) {
          wave1Seen += 1
          if (wave1Seen === 2) {
            releaseWave1.resolve(undefined)
          }
          await releaseWave1.promise
        }
        return { status: 'ok', content: `read:${JSON.stringify(call.input)}` }
      } finally {
        inFlight -= 1
      }
    })

    let attempts = 0
    const { provider } = makeProvider(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new ApiError('network', 'transient socket reset')
      }
      if (attempts === 2) {
        return toolCallEvents([
          { id: 'r1', name: 'read_item', input: { id: '1' } },
          { id: 'r2', name: 'read_item', input: { id: '2' } },
          { id: 'r3', name: 'read_item', input: { id: '3' } },
          { id: 'r4', name: 'read_item', input: { id: '4' } },
        ])
      }
      return toolCallEvents([
        { id: 'fin', name: 'finish_task', input: { answer: 'All 4 read.', sources: [] } },
      ])
    })

    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: createToolRegistry([cap]),
      params: { maxParallelReadCalls: 2, networkRetryLimit: 2, retryBaseDelayMs: 1 },
    })
    const registry = createToolRegistry([cap, subagents.capability])
    const { waitTool } = discoverTools(registry)
    let state: unknown
    const ctx: ToolRunContext = {
      sessionId: 's-conc',
      replyId: 'r-conc',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => state as never,
      writeReplyState: (next) => {
        state = next
      },
    }

    await registry.run({ id: 'sp', name: 'spawn_researcher', input: { topic: 'Concurrency' } }, ctx)
    const waited = await registry.run({ id: 'w', name: waitTool, input: { until: 'all' } }, ctx)
    assert.equal(waited.status, 'ok')
    assert.match(waited.content, /All 4 read/)
    assert.equal(attempts, 3, 'retried transient network failure once before succeeding')
    assert.equal(
      peakInFlight,
      2,
      'per-child parallel reads must hit and never exceed maxParallelReadCalls'
    )
    subagents.dispose()
  })

  it('wakes wait on a child question post and returns cleanly on timeout while child is still blocked', async () => {
    const blockRound2 = deferred<undefined>()
    let round = 0
    const profile = makeProfile()
    const cap = makeProviderCap(profile)
    const { provider } = makeProvider(async (_body, signal) => {
      round += 1
      if (round === 1) {
        return toolCallEvents([
          {
            id: 'q1',
            name: 'post',
            input: { kind: 'question', question: 'Need scope check?', assumption: 'Focus on v3' },
          },
        ])
      }
      await Promise.race([
        blockRound2.promise,
        new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        ),
      ])
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      return toolCallEvents([
        { id: 'fin', name: 'finish_task', input: { answer: 'Done.', sources: [] } },
      ])
    })

    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: createToolRegistry([cap]),
    })
    const registry = createToolRegistry([cap, subagents.capability])
    const { waitTool } = discoverTools(registry)
    let state: unknown
    const ctx: ToolRunContext = {
      sessionId: 's-wait',
      replyId: 'r-wait',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => state as never,
      writeReplyState: (next) => {
        state = next
      },
    }

    await registry.run(
      { id: 'sp', name: 'spawn_researcher', input: { topic: 'QuestionWake' } },
      ctx
    )
    // First wait wakes immediately on the child's question post.
    const wokeOnQuestion = await registry.run(
      { id: 'w1', name: waitTool, input: { until: 'any', timeout_s: 2 } },
      ctx
    )
    assert.equal(wokeOnQuestion.status, 'ok')
    assert.match(wokeOnQuestion.content, /Need scope check\?/)

    // Second wait times out cleanly while round 2 is still blocked.
    const timedOut = await registry.run(
      { id: 'w2', name: waitTool, input: { until: 'any', timeout_s: 0.03 } },
      ctx
    )
    assert.equal(timedOut.status, 'ok')
    assert.match(timedOut.content, /running|still/i)

    blockRound2.resolve(undefined)
    subagents.dispose()
  })
})

describe('slice-subagents: lifecycle teardown & multi-instance isolation (SPEC 5-6)', () => {
  it('aborts running children on onTurnSettled, SessionDeleted, SessionHistoryReplaced, and dispose(), with full 2-instance isolation', async () => {
    const spawnBlocked = (log: EventLog) => {
      const aborted = deferred<boolean>()
      const profile = makeProfile()
      const cap = makeProviderCap(profile)
      const { provider } = makeProvider(async (_body, signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            aborted.resolve(true)
            resolve()
          } else {
            signal.addEventListener(
              'abort',
              () => {
                aborted.resolve(true)
                resolve()
              },
              { once: true }
            )
          }
        })
        throw new DOMException('Aborted', 'AbortError')
      })
      const slice = createSubagentsSlice({ log, provider, toolHost: createToolRegistry([cap]) })
      const registry = createToolRegistry([cap, slice.capability])
      let state: unknown
      const runSpawn = (sessionId: string, replyId: string) =>
        registry.run(
          { id: 'sp', name: 'spawn_researcher', input: { topic: 'Blocked' } },
          {
            sessionId,
            replyId,
            signal: new AbortController().signal,
            caller: { kind: 'reply' },
            citedUrls: new Map(),
            isActive: () => true,
            onProgress: () => undefined,
            readReplyState: () => state as never,
            writeReplyState: (next) => {
              state = next
            },
          }
        )
      return { slice, registry, aborted, runSpawn, getState: () => state }
    }

    // 1. onTurnSettled('user') aborts active child.
    const t1 = spawnBlocked(new EventLog())
    await t1.runSpawn('s1', 'r1')
    t1.slice.capability.turnHooks?.onTurnSettled?.({
      sessionId: 's1',
      replyId: 'r1',
      reason: 'user',
      readReplyState: t1.getState,
      writeReplyState: () => undefined,
    })
    assert.equal(await t1.aborted.promise, true)
    t1.slice.dispose()

    // 2. SessionDeleted aborts matching session's child; SessionHistoryReplaced aborts all; dispose() aborts remaining.
    const log2 = new EventLog()
    const t2 = spawnBlocked(log2)
    await t2.runSpawn('s-del', 'r1')
    log2.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's-del' })
    assert.equal(await t2.aborted.promise, true)
    t2.slice.dispose()

    const log3 = new EventLog()
    const t3 = spawnBlocked(log3)
    await t3.runSpawn('s-rep', 'r1')
    log3.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
    assert.equal(await t3.aborted.promise, true)
    t3.slice.dispose()

    const t4 = spawnBlocked(new EventLog())
    await t4.runSpawn('s-disp', 'r1')
    t4.slice.dispose()
    assert.equal(await t4.aborted.promise, true)

    // 3. Two independent instances on the exact same (sessionId, replyId) never interfere.
    const instA = spawnBlocked(new EventLog())
    const instB = spawnBlocked(new EventLog())
    await instA.runSpawn('shared-s', 'shared-r')
    assert.equal(
      instB.slice.capability.turnHooks?.onTurnEndWithoutToolCalls?.({
        sessionId: 'shared-s',
        replyId: 'shared-r',
        readReplyState: () => undefined,
        writeReplyState: () => undefined,
      }),
      null,
      'instance B sees zero running children from instance A'
    )
    instA.slice.dispose()
    instB.slice.dispose()
  })
})

describe('slice-subagents: randomized caps, read-only guard, board isolation, & citations (SPEC 1-6)', () => {
  it('enforces caps, zero privilege escalation, audience-scoped drains, and contiguous non-empty citations across 20 seeds', async () => {
    const URL_POOL = [
      'https://alpha.test/1',
      'https://beta.test/2',
      'https://gamma.test/3',
      'https://delta.test/4',
      'https://epsilon.test/5',
      'https://zeta.test/6',
    ]

    for (let seed = 1; seed <= 20; seed += 1) {
      const rand = seeded(seed * 613 + 29)
      const nextInt = (max: number) => Math.floor(rand() * max)
      const maxRunningChildren = 2 + nextInt(2)
      const maxChildrenPerReply = maxRunningChildren + 1 + nextInt(3)
      const maxPostsPerChild = 2 + nextInt(2)
      const maxPostChars = 60 + nextInt(40)

      const forbiddenCalls: string[] = []
      let activeChildScripts = 0
      let peakActiveChildren = 0
      const childInboxesByTopic = new Map<string, string[]>()
      const childGates = new Map<string, Deferred<undefined>>()
      const childPlannedSources = new Map<string, { n: number; url: string; title: string }[]>()
      const childPostPayloads = new Map<
        string,
        { kind: 'finding' | 'question'; marker: string }[]
      >()

      const profile = makeProfile({
        limits: { maxRounds: 5, maxToolCalls: 12 },
        task: (input) => {
          const topic =
            input && typeof (input as { topic?: unknown }).topic === 'string'
              ? (input as { topic: string }).topic.trim()
              : ''
          return topic
            ? { kind: 'ok', message: `TOPIC:${topic}` }
            : { kind: 'invalid', reason: 'empty' }
        },
      })
      const providerCap = makeProviderCap(profile, async (call) => {
        if (call.name !== 'read_item') {
          forbiddenCalls.push(call.name)
        }
        return { status: 'ok', content: `ok:${JSON.stringify(call.input)}` }
      })

      const childHost = createToolRegistry([providerCap])
      const roundByTopic = new Map<string, number>()

      const subagents = createSubagentsSlice({
        log: new EventLog(),
        params: {
          maxRunningChildren,
          maxChildrenPerReply,
          maxPostsPerChild,
          maxPostChars,
          retryBaseDelayMs: 1,
          waitDefaultTimeoutS: 1,
        },
        provider: createDeepSeekProvider({
          apiOrigin: 'https://api.test',
          getApiKey: () => 'sk-test',
          fetch: async (_url, init) => {
            const body = JSON.parse(String(init.body)) as {
              messages: {
                role: string
                content: string | { type: string; text?: string; content?: string }[]
              }[]
            }
            const firstMsg = body.messages[0]?.content
            const topic =
              /TOPIC:(\S+)/.exec(typeof firstMsg === 'string' ? firstMsg : '')?.[1] ?? 'unknown'
            const round = (roundByTopic.get(topic) ?? 0) + 1
            roundByTopic.set(topic, round)

            const digests: string[] = []
            for (const msg of body.messages) {
              if (msg.role !== 'user') {
                continue
              }
              if (typeof msg.content === 'string' && msg.content.includes('On the board')) {
                digests.push(msg.content)
              } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                  const txt =
                    part.type === 'text'
                      ? part.text
                      : part.type === 'tool_result'
                        ? part.content
                        : undefined
                  if (txt && txt.includes('On the board')) {
                    digests.push(txt)
                  }
                }
              }
            }
            if (digests.length > 0) {
              childInboxesByTopic.set(topic, [
                ...(childInboxesByTopic.get(topic) ?? []),
                ...digests,
              ])
            }

            if (round === 1) {
              activeChildScripts += 1
              peakActiveChildren = Math.max(peakActiveChildren, activeChildScripts)
              const gate = childGates.get(topic)
              if (gate) {
                const signal = init.signal
                await Promise.race([
                  gate.promise,
                  new Promise<void>((resolve) => {
                    if (signal?.aborted) {
                      resolve()
                    } else {
                      signal?.addEventListener('abort', () => resolve(), { once: true })
                    }
                  }),
                ])
              }
              if (init.signal?.aborted) {
                activeChildScripts -= 1
                throw new DOMException('Aborted', 'AbortError')
              }

              const calls: { id: string; name: string; input: unknown }[] = [
                { id: `${topic}-r1`, name: 'read_item', input: { id: topic } },
                { id: `${topic}-bad1`, name: 'write_item', input: {} },
                { id: `${topic}-bad2`, name: 'spawn_researcher', input: { topic: 'nested' } },
              ]
              for (const [p, post] of (childPostPayloads.get(topic) ?? []).entries()) {
                calls.push({
                  id: `${topic}-p${p}`,
                  name: 'post',
                  input:
                    post.kind === 'finding'
                      ? { kind: 'finding', text: post.marker, url: URL_POOL[p % URL_POOL.length] }
                      : { kind: 'question', question: post.marker, assumption: 'continue' },
                })
              }
              calls.push({
                id: `${topic}-overlen`,
                name: 'post',
                input: { kind: 'finding', text: 'X'.repeat(maxPostChars + 5), url: URL_POOL[0] },
              })
              return toolCallStream(calls)
            }

            activeChildScripts -= 1
            const srcs = childPlannedSources.get(topic) ?? []
            const refs = srcs.map((s) => `[${s.n}]`).join(' ')
            return toolCallStream([
              {
                id: `${topic}-fin`,
                name: 'finish_task',
                input: { answer: `Done ${topic} ${refs}`, sources: srcs },
              },
            ])
          },
        }),
        toolHost: childHost,
      })

      const registry = createToolRegistry([providerCap, subagents.capability])
      const { waitTool, postTool } = discoverTools(registry)
      let persistedState: unknown
      const initialCited = new Map<string, number>([['https://prior.test/0', 1]])
      const refCited = new Map(initialCited)

      const makeCtx = (): ToolRunContext => ({
        sessionId: `s-${seed}`,
        replyId: `r-${seed}`,
        signal: new AbortController().signal,
        caller: { kind: 'reply' },
        citedUrls: refCited,
        isActive: () => true,
        onProgress: () => undefined,
        readReplyState: () => persistedState as never,
        writeReplyState: (next) => {
          persistedState = next
        },
      })

      assert.equal(
        (
          await registry.run(
            { id: 'bad', name: 'spawn_researcher', input: { topic: '   ' } },
            makeCtx()
          )
        ).status,
        'error'
      )

      const spawnedRunIds: { topic: string; runId: string }[] = []
      const directedTopics = new Set<string>()
      const deliveredRunIds = new Set<string>()
      const expectedRefUrls = new Map(initialCited)
      const deliveredSourceUrls = new Set<string>()
      const plannedAllUrls = new Set<string>()
      let spawnAttempt = 0
      let runningRef = 0

      while (spawnAttempt < maxChildrenPerReply + 2) {
        spawnAttempt += 1
        const topic = `t${seed}_${spawnAttempt}`
        const gate = deferred<undefined>()
        childGates.set(topic, gate)

        const srcCount = 1 + nextInt(3)
        const srcs: { n: number; url: string; title: string }[] = []
        const usedUrls = new Set<string>()
        for (let k = 0; k < srcCount; k += 1) {
          const url = URL_POOL[nextInt(URL_POOL.length)] ?? 'https://alpha.test/1'
          if (usedUrls.has(url)) {
            continue
          }
          usedUrls.add(url)
          srcs.push({ n: srcs.length + 1, url, title: `Doc ${url}` })
        }
        childPlannedSources.set(topic, srcs)

        const postCount = 1 + nextInt(maxPostsPerChild + 1)
        const plannedPosts: { kind: 'finding' | 'question'; marker: string }[] = []
        for (let p = 0; p < postCount; p += 1) {
          plannedPosts.push({
            kind: p === 0 && rand() < 0.4 ? 'question' : 'finding',
            marker: `M_${topic}_${p}`,
          })
        }
        childPostPayloads.set(topic, plannedPosts)

        const res = await registry.run(
          { id: `sp-${spawnAttempt}`, name: 'spawn_researcher', input: { topic } },
          makeCtx()
        )
        const shouldFailCap =
          runningRef >= maxRunningChildren || spawnedRunIds.length >= maxChildrenPerReply
        if (shouldFailCap) {
          assert.equal(
            res.status,
            'error',
            `seed ${seed}: cap should reject spawn #${spawnAttempt}`
          )
          const toRelease = spawnedRunIds.find((item) => !deliveredRunIds.has(item.runId))
          if (toRelease && spawnedRunIds.length < maxChildrenPerReply) {
            const dirUnknown = await registry.run(
              {
                id: `dir-unk-${spawnAttempt}`,
                name: postTool,
                input: {
                  kind: 'direction',
                  to: { kind: 'agent', runId: 'does-not-exist' },
                  text: 'hi',
                },
              },
              makeCtx()
            )
            assert.equal(dirUnknown.status, 'error')

            const privateMarker = `PRIV_FOR_${toRelease.topic}`
            const dirOk = await registry.run(
              {
                id: `dir-ok-${spawnAttempt}`,
                name: postTool,
                input: {
                  kind: 'direction',
                  to: { kind: 'agent', runId: toRelease.runId },
                  text: privateMarker,
                },
              },
              makeCtx()
            )
            assert.equal(dirOk.status, 'ok')
            directedTopics.add(toRelease.topic)

            childGates.get(toRelease.topic)?.resolve(undefined)
            const waited = await registry.run(
              {
                id: `wait-any-${spawnAttempt}`,
                name: waitTool,
                input: { until: 'any', timeout_s: 2 },
              },
              makeCtx()
            )
            assert.equal(waited.status, 'ok')
            assert.ok(!waited.content.includes(privateMarker))

            let payload = waited.payload as { deliveredIds?: string[] } | undefined
            if (!payload?.deliveredIds?.includes(toRelease.runId)) {
              const waited2 = await registry.run(
                {
                  id: `wait-any2-${spawnAttempt}`,
                  name: waitTool,
                  input: { until: 'any', timeout_s: 2 },
                },
                makeCtx()
              )
              payload = waited2.payload as { deliveredIds?: string[] } | undefined
              for (const src of waited2.sources ?? []) {
                deliveredSourceUrls.add(src.url)
                if (!expectedRefUrls.has(src.url)) {
                  expectedRefUrls.set(src.url, expectedRefUrls.size + 1)
                }
                refCited.set(src.url, expectedRefUrls.get(src.url) ?? 1)
              }
            }
            for (const src of waited.sources ?? []) {
              deliveredSourceUrls.add(src.url)
              if (!expectedRefUrls.has(src.url)) {
                expectedRefUrls.set(src.url, expectedRefUrls.size + 1)
              }
              refCited.set(src.url, expectedRefUrls.get(src.url) ?? 1)
            }
            for (const id of payload?.deliveredIds ?? []) {
              assert.equal(deliveredRunIds.has(id), false)
              deliveredRunIds.add(id)
              runningRef = Math.max(0, runningRef - 1)
            }
          }
          continue
        }

        assert.equal(res.status, 'ok')
        for (const s of srcs) {
          plannedAllUrls.add(s.url)
        }
        const runId = (res.payload as { runId: string }).runId
        spawnedRunIds.push({ topic, runId })
        runningRef += 1
      }

      for (const item of spawnedRunIds) {
        childGates.get(item.topic)?.resolve(undefined)
      }
      const finalWait = await registry.run(
        { id: 'wait-all-final', name: waitTool, input: { until: 'all', timeout_s: 3 } },
        makeCtx()
      )
      assert.equal(finalWait.status, 'ok')
      for (const id of (finalWait.payload as { deliveredIds?: string[] } | undefined)
        ?.deliveredIds ?? []) {
        assert.equal(deliveredRunIds.has(id), false)
        deliveredRunIds.add(id)
      }
      assert.equal(deliveredRunIds.size, spawnedRunIds.length)

      for (const src of finalWait.sources ?? []) {
        deliveredSourceUrls.add(src.url)
        if (!expectedRefUrls.has(src.url)) {
          expectedRefUrls.set(src.url, expectedRefUrls.size + 1)
        }
        const expectedIdx = expectedRefUrls.get(src.url)
        assert.ok(expectedIdx !== undefined && finalWait.content.includes(`[ref:${expectedIdx}]`))
      }
      // Every planned unique citation URL across all spawned children must actually be delivered (non-vacuous!).
      assert.ok(plannedAllUrls.size > 0)
      for (const url of plannedAllUrls) {
        assert.ok(deliveredSourceUrls.has(url), `seed ${seed}: missing delivered source ${url}`)
      }

      assert.ok(peakActiveChildren <= maxRunningChildren)
      assert.equal(forbiddenCalls.length, 0)
      for (const item of spawnedRunIds) {
        const seen = (childInboxesByTopic.get(item.topic) ?? []).join('\n')
        assert.ok(!seen.includes(`M_${item.topic}_`))
        if (directedTopics.has(item.topic)) {
          assert.ok(seen.includes(`PRIV_FOR_${item.topic}`))
        }
      }
      subagents.dispose()
    }
  })

  it('rejects max_tokens-truncated child tool_use and finish_task calls instead of executing with empty input', async () => {
    const executedTools: string[] = []
    const profile = makeProfile({ limits: { maxRounds: 4, maxToolCalls: 4 } })
    const cap = makeProviderCap(profile, async (call) => {
      executedTools.push(call.name)
      return { status: 'ok', content: 'ran' }
    })

    let round = 0
    const { provider, requests } = makeProvider(async () => {
      round += 1
      if (round === 1) {
        return [
          { type: 'message_start', message: { id: 'm1', model: 'm' } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'bad-tool', name: 'read_item', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"id":"trunc' },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null } },
          { type: 'message_stop' },
        ]
      }
      if (round === 2) {
        return [
          { type: 'message_start', message: { id: 'm2', model: 'm' } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'bad-fin', name: 'finish_task', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"answer":"cut off' },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null } },
          { type: 'message_stop' },
        ]
      }
      return toolCallEvents([
        {
          id: 'good-fin',
          name: 'finish_task',
          input: { answer: 'Recovered child findings.', sources: [] },
        },
      ])
    })

    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: createToolRegistry([cap]),
    })
    const registry = createToolRegistry([cap, subagents.capability])
    const { waitTool } = discoverTools(registry)
    let state: unknown
    const ctx: ToolRunContext = {
      sessionId: 's-trunc',
      replyId: 'r-trunc',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => state as never,
      writeReplyState: (next) => {
        state = next
      },
    }

    await registry.run({ id: 'sp', name: 'spawn_researcher', input: { topic: 'Trunc' } }, ctx)
    const waited = await registry.run({ id: 'w', name: waitTool, input: { until: 'all' } }, ctx)
    assert.equal(waited.status, 'ok')
    assert.deepEqual(executedTools, [])
    assert.match(waited.content, /Recovered child findings/)
    assert.equal(requests.length, 3)
    const r2ToolResult = JSON.stringify(requests[1]?.messages.at(-1))
    const r3ToolResult = JSON.stringify(requests[2]?.messages.at(-1))
    assert.match(r2ToolResult, /truncated at the output token limit/i)
    assert.match(r3ToolResult, /truncated at the output token limit/i)
    subagents.dispose()
  })
})
