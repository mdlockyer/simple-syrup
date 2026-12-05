import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ToolEffect } from '@simple-syrup/lib-tools'
import { createStoreEnv, seeded, type ApiReply, type ApiRequest } from './store_harness.js'

const MAX_PARALLEL = 3

const EFFECTS: Record<string, ToolEffect> = {
  r_search: 'read',
  r_scrape: 'read',
  r_file: 'read',
  w_file: 'artifact',
  s_py: 'session',
  i_ask: 'interactive',
}

const TOOL_NAMES = Object.keys(EFFECTS)

const makeEnv = async () => {
  const env = createStoreEnv({
    toolNames: TOOL_NAMES,
    effects: EFFECTS,
    params: { maxParallelReadCalls: MAX_PARALLEL },
  })
  await env.slice.commands.init()
  return env
}

const lastReply = (env: ReturnType<typeof createStoreEnv>) => {
  const { activeId } = env.slice.getState()
  assert.ok(activeId)
  const reply = env.slice.getChatMessages(activeId).at(-1)
  assert.equal(reply?.role, 'assistant')
  return reply.role === 'assistant' ? reply : assert.fail()
}

const resultsSent = (request: ApiRequest) =>
  request.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? (message.content as { type: string; tool_use_id?: string; content?: unknown }[]).flatMap(
          (part) =>
            part.type === 'tool_result'
              ? [[part.tool_use_id, String(part.content ?? '')] as const]
              : []
        )
      : []
  )

const turn = async (env: ReturnType<typeof createStoreEnv>, text: string) => {
  env.slice.commands.newChat()
  env.slice.commands.setDraft(null, text)
  assert.equal(env.slice.commands.send(null), true)
  await env.slice.commands.whenIdle()
}

const yieldTicks = async (ticks: number) => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('conversations store: tool effects and concurrency (SPEC invariant 3)', () => {
  it('writes tool_results in call order under scrambled completion order and saves each when it ends', async () => {
    const env = await makeEnv()
    try {
      for (let seed = 1; seed <= 12; seed += 1) {
        const rand = seeded(seed * 97)
        const count = 4 + Math.floor(rand() * 4)
        const calls = Array.from({ length: count }, (_, idx) => ({
          name: ['r_search', 'r_scrape', 'r_file'][idx % 3] ?? 'r_search',
          input: { idx, ticks: 1 + Math.floor(rand() * 4) },
        }))
        const script: ApiReply[] = [{ calls }, { text: 'done' }]
        env.respondWith(() => script.shift() ?? { text: 'extra' })

        const requestsBefore = env.requests.length
        const runsBefore = env.runs.length
        env.runToolsWith(async (call) => {
          const { idx, ticks } = call.input as { idx: number; ticks: number }
          await yieldTicks(ticks)
          return { content: `res-${idx}`, status: 'ok' }
        })

        await turn(env, `order seed ${seed}`)

        const runs = env.runs.slice(runsBefore)
        const reply = lastReply(env)
        const resultBlocks = reply.blocks.filter((block) => block.type === 'tool_result')
        assert.deepEqual(
          resultBlocks.map((b) => [b.tool_use_id, b.content]),
          runs.map((r, idx) => [r.call.id, `res-${idx}`]),
          `seed ${seed}: stored tool_result order matches call order`
        )
        const followUp = env.requests[requestsBefore + 1]
        assert.ok(followUp)
        assert.deepEqual(
          resultsSent(followUp),
          runs.map((r, idx) => [r.call.id, `res-${idx}`]),
          `seed ${seed}: sent tool_result order matches call order`
        )
      }

      let releaseSlow!: () => void
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve
      })
      let markFastDone!: () => void
      const fastDone = new Promise<void>((resolve) => {
        markFastDone = resolve
      })
      const script: ApiReply[] = [
        {
          calls: [
            { name: 'r_search', input: { which: 'slow' } },
            { name: 'r_scrape', input: { which: 'fast' } },
          ],
        },
        { text: 'ok' },
      ]
      env.respondWith(() => script.shift() ?? { text: 'extra' })
      env.runToolsWith(async (call) => {
        const { which } = call.input as { which: string }
        if (which === 'slow') {
          await slowGate
          return { content: 'slow-done', status: 'ok' }
        }
        queueMicrotask(markFastDone)
        return { content: 'fast-done', status: 'ok' }
      })

      env.slice.commands.newChat()
      env.slice.commands.setDraft(null, 'early save check')
      env.slice.commands.send(null)
      await fastDone
      await yieldTicks(2)
      const midReply = lastReply(env)
      const midResults = midReply.blocks.filter((b) => b.type === 'tool_result')
      assert.equal(midResults.length, 2)
      assert.equal(midResults[0]?.status, 'running')
      assert.equal(midResults[1]?.status, 'ok')
      assert.equal(midResults[1]?.content, 'fast-done')

      releaseSlow()
      await env.slice.commands.whenIdle()
      assert.equal(lastReply(env).status, 'done')
    } finally {
      env.slice.dispose()
    }
  })

  it('runs consecutive reads concurrently up to exact MAX_PARALLEL cap and never overlaps non-read calls', async () => {
    const env = await makeEnv()
    try {
      // Deterministic barrier proving peak concurrency reaches exact MAX_PARALLEL (kills Math.min(2, ...)).
      const barrierCalls = Array.from({ length: MAX_PARALLEL + 2 }, (_, idx) => ({
        name: 'r_search',
        input: { idx },
      }))
      const barrierScript: ApiReply[] = [{ calls: barrierCalls }, { text: 'done' }]
      env.respondWith(() => barrierScript.shift() ?? { text: 'extra' })

      let inFlight = 0
      let barrierPeak = 0
      let releaseWave!: () => void
      const waveGate = new Promise<void>((resolve) => {
        releaseWave = resolve
      })
      let entered = 0
      let barrierTimer: ReturnType<typeof setTimeout> | undefined
      env.runToolsWith(async () => {
        inFlight += 1
        barrierPeak = Math.max(barrierPeak, inFlight)
        entered += 1
        if (entered === 1) {
          barrierTimer = setTimeout(releaseWave, 25)
        }
        if (entered === MAX_PARALLEL) {
          clearTimeout(barrierTimer)
          releaseWave()
        }
        if (entered <= MAX_PARALLEL) {
          await waveGate
        }
        inFlight -= 1
        return { content: 'ok', status: 'ok' }
      })

      try {
        await turn(env, 'exact max parallel cap check')
      } finally {
        clearTimeout(barrierTimer)
      }
      assert.equal(
        barrierPeak,
        MAX_PARALLEL,
        `expected peak concurrent reads to reach exact MAX_PARALLEL (${MAX_PARALLEL})`
      )

      // Randomized mixed read / non-read batches: non-reads never overlap anything; reads never exceed cap.
      let maxMixedReads = 0
      for (let seed = 1; seed <= 15; seed += 1) {
        const rand = seeded(seed * 313)
        const count = 6 + Math.floor(rand() * 6)
        const calls = Array.from({ length: count }, (_, idx) => {
          const name = TOOL_NAMES[Math.floor(rand() * TOOL_NAMES.length)] ?? 'r_search'
          return { name, input: { idx, ticks: 1 + Math.floor(rand() * 3) } }
        })
        const script: ApiReply[] = [{ calls }, { text: 'done' }]
        env.respondWith(() => script.shift() ?? { text: 'extra' })

        const active = new Map<string, ToolEffect>()
        env.runToolsWith(async (call) => {
          const effect = EFFECTS[call.name] ?? 'session'
          if (effect !== 'read') {
            assert.equal(
              active.size,
              0,
              `seed ${seed}: non-read ${call.name} (${effect}) overlapped ${[...active.values()]}`
            )
          } else {
            for (const other of active.values()) {
              assert.equal(other, 'read', `seed ${seed}: read overlapped non-read ${other}`)
            }
          }
          active.set(call.id, effect)
          if (effect === 'read') {
            maxMixedReads = Math.max(maxMixedReads, active.size)
            assert.ok(
              active.size <= MAX_PARALLEL,
              `seed ${seed}: ${active.size} reads exceeded cap ${MAX_PARALLEL}`
            )
          }
          await yieldTicks((call.input as { ticks: number }).ticks)
          active.delete(call.id)
          return { content: 'ok', status: 'ok' }
        })

        await turn(env, `mix seed ${seed}`)
        assert.equal(active.size, 0)
      }
      assert.ok(maxMixedReads > 1 && maxMixedReads <= MAX_PARALLEL)
    } finally {
      env.slice.dispose()
    }
  })

  it('aborts cleanly during concurrent reads without starting queued calls or making another request', async () => {
    const env = await makeEnv()
    try {
      const calls = Array.from({ length: MAX_PARALLEL + 3 }, (_, idx) => ({
        name: 'r_search',
        input: { idx },
      }))
      env.respondWith(() => ({ calls }))

      const runsBefore = env.runs.length
      const requestsBefore = env.requests.length
      env.runToolsWith(async (call, context) => {
        const { idx } = call.input as { idx: number }
        if (idx === 1) {
          env.slice.stopReply(context.sessionId)
        }
        await yieldTicks(1)
        return { content: `r${idx}`, status: context.signal.aborted ? 'aborted' : 'ok' }
      })

      await turn(env, 'abort concurrent reads')

      const ran = env.runs.slice(runsBefore).map((r) => (r.call.input as { idx: number }).idx)
      assert.ok(ran.length <= MAX_PARALLEL, `queued calls did not start after abort (ran: ${ran})`)
      assert.equal(env.requests.length, requestsBefore + 1, 'no request after abort')
      assert.equal(lastReply(env).status, 'stopped')
    } finally {
      env.slice.dispose()
    }
  })
})
