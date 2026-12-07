import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ToolEffect, ToolRunResult } from '@simple-syrup/lib-tools'
import type { StreamTrace } from '@simple-syrup/slice-conversations'
import { createStoreEnv, seeded, type ApiReply, type ApiRequest } from './store_harness.js'

const EFFECTS: Record<string, ToolEffect> = {
  find_web: 'read',
  read_web: 'read',
  run_code: 'session',
  make_doc: 'artifact',
  click_page: 'session',
}
const TOOL_NAMES = Object.keys(EFFECTS)
const NAMES = [...TOOL_NAMES, 'mystery_tool']
const instructionsFor = (names: ReadonlySet<string>) =>
  [...names]
    .sort()
    .map((name) => `## How to use ${name}`)
    .join('\n\n')

const makeEnv = async () => {
  const env = createStoreEnv({
    toolNames: TOOL_NAMES,
    effects: EFFECTS,
    initialProgress: (name) => (name === 'run_code' ? { phase: 'starting' } : undefined),
    instructions: instructionsFor,
  })
  await env.slice.commands.init()
  return env
}

const lastReply = (env: ReturnType<typeof createStoreEnv>) => {
  const { activeId } = env.slice.getState()
  assert.ok(activeId, 'a chat is on screen')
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
              ? [
                  [
                    part.tool_use_id,
                    typeof part.content === 'string'
                      ? part.content
                      : (part.content as { type: string; text?: string }[])
                          .map((c) => c.text ?? '')
                          .join(''),
                  ] as const,
                ]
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

describe('conversations store: the tool-call loop', () => {
  it('runs every registered call once in order, returns error results for unknown tools, and wires every result back to the model (randomized)', async () => {
    const env = await makeEnv()
    try {
      let sawUnknownTool = false
      for (let seed = 1; seed <= 25; seed += 1) {
        const random = seeded(seed)
        const rounds: { name: string; input: { n: number } }[][] = Array.from(
          { length: 1 + Math.floor(random() * 4) },
          () =>
            Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
              name: NAMES[Math.floor(random() * NAMES.length)] ?? 'mystery_tool',
              input: { n: Math.floor(random() * 1000) },
            }))
        )
        const script: ApiReply[] = [...rounds.map((calls) => ({ calls })), { text: `done ${seed}` }]
        env.respondWith(() => script.shift() ?? { text: 'extra' })
        const results = new Map<string, ToolRunResult>()
        env.runToolsWith(async (call) => {
          const result: ToolRunResult = {
            content: `${call.name}#${(call.input as { n: number }).n}@${seed}`,
            status: random() < 0.3 ? 'error' : 'ok',
          }
          results.set(call.id, result)
          return result
        })
        const runsBefore = env.runs.length
        const requestsBefore = env.requests.length

        await turn(env, `question ${seed}`)

        const runs = env.runs.slice(runsBefore)
        const planned = rounds.flat()
        const expectedRuns = planned.filter((c) => TOOL_NAMES.includes(c.name))
        assert.deepEqual(
          runs.map((run) => [run.call.name, run.call.input]),
          expectedRuns.map((call) => [call.name, call.input]),
          `seed ${seed}`
        )
        assert.equal(new Set(runs.map((run) => run.call.id)).size, expectedRuns.length)
        for (const run of runs) {
          assert.equal(
            run.initialPhase,
            run.call.name === 'run_code' ? 'starting' : undefined,
            `seed ${seed}: ${run.call.name}`
          )
        }
        const reply = lastReply(env)
        assert.equal(reply.status, 'done')

        // Check every tool_use (both registered AND unknown mystery_tool) has a stored tool_result.
        const toolUses = reply.blocks.filter((b) => b.type === 'tool_use')
        assert.equal(toolUses.length, planned.length)
        const expectedWireById = new Map<string, string>()
        for (const use of toolUses) {
          const useAt = reply.blocks.indexOf(use)
          const resultAt = reply.blocks.findIndex(
            (b) => b.type === 'tool_result' && b.tool_use_id === use.id
          )
          assert.ok(useAt >= 0 && resultAt > useAt, `seed ${seed}: result follows its call`)
          const block = reply.blocks[resultAt]
          assert.equal(block?.type, 'tool_result')
          if (block?.type !== 'tool_result') {
            assert.fail()
          }
          if (TOOL_NAMES.includes(use.name)) {
            const expected = results.get(use.id)
            assert.ok(expected)
            assert.equal(block.content, expected.content)
            assert.equal(block.status, expected.status)
          } else {
            sawUnknownTool = true
            assert.equal(block.status, 'error', `seed ${seed}: unknown tool resolves error`)
            assert.ok(block.content.length > 0, `seed ${seed}: unknown tool error has text`)
          }
          expectedWireById.set(use.id, block.content)
        }

        // Verify the final request sent every tool_result content back to the model on the wire (C10).
        const requests = env.requests.slice(requestsBefore)
        assert.equal(requests.length, rounds.length + 1)
        const finalReq = requests.at(-1)
        assert.ok(finalReq)
        const sent = resultsSent(finalReq)
        assert.deepEqual(
          sent,
          toolUses.map((u) => [u.id, expectedWireById.get(u.id) ?? ''] as const),
          `seed ${seed}: wire tool_result payloads match stored tool results`
        )
      }
      assert.equal(sawUnknownTool, true, 'randomized seeds must exercise mystery_tool error path')
    } finally {
      env.slice.dispose()
    }
  })

  it('builds the system prompt from the identity and the declared tools’ instructions', async () => {
    const env = await makeEnv()
    try {
      env.respondWith(() => ({ text: 'hi' }))
      const before = env.requests.length
      await turn(env, 'prompt check')
      const request = env.requests[before]
      assert.ok(request)
      const declared = new Set(request.tools.map((tool) => tool.name))
      assert.deepEqual([...declared].sort(), [...TOOL_NAMES].sort())
      const sections = instructionsFor(declared)
      assert.ok(request.system.endsWith(`\n\n${sections}`))
      assert.ok(request.system.length > sections.length + 2)
      assert.ok(!request.system.includes('—'), 'core system prompt must not contain em dashes')
      await turn(env, 'second prompt check')
      const second = env.requests[before + 1]
      assert.equal(second?.system, request.system, 'core system prompt stays static across turns')
    } finally {
      env.slice.dispose()
    }
  })

  it('stops after the current call when the turn is aborted during it', async () => {
    const env = await makeEnv()
    try {
      env.respondWith(() => ({
        calls: [
          { name: 'make_doc', input: { n: 1 } },
          { name: 'make_doc', input: { n: 2 } },
          { name: 'make_doc', input: { n: 3 } },
        ],
      }))
      const runsBefore = env.runs.length
      let requestsAtAbort = -1
      env.runToolsWith(async (call, context) => {
        if ((call.input as { n: number }).n === 2) {
          env.slice.stopReply(context.sessionId)
          requestsAtAbort = env.requests.length
        }
        return { content: 'ok', status: 'ok' }
      })
      await turn(env, 'abort me')
      const ran = env.runs.slice(runsBefore).map((run) => (run.call.input as { n: number }).n)
      assert.deepEqual(ran, [1, 2])
      assert.equal(env.requests.length, requestsAtAbort, 'no request after the abort')
      assert.equal(lastReply(env).status, 'stopped')
    } finally {
      env.slice.dispose()
    }
  })

  it('reports one trace per request, with sizes and timings but no content', async () => {
    const env = await makeEnv()
    try {
      const secret = 'TOP-SECRET-FILE-BODY'
      env.respondWith((request) =>
        resultsSent(request).length === 0
          ? { calls: [{ name: 'make_doc', input: { body: secret } }] }
          : { text: `answer ${secret}` }
      )
      env.runToolsWith(async () => ({ content: 'ok', status: 'ok' }))
      const before = env.traces.length
      await turn(env, 'trace check')
      const traces = env.traces.slice(before)
      assert.deepEqual(
        traces.map((trace) => [trace.round, trace.stopReason, trace.error]),
        [
          [0, 'tool_use', undefined],
          [1, 'end_turn', undefined],
        ]
      )
      const [toolRound, answer] = traces as [StreamTrace, StreamTrace]
      const input = JSON.stringify({ body: secret })
      assert.deepEqual(
        toolRound.blocks.map((b) => [b.type, b.deltas, b.chars]),
        [['tool_use:make_doc', 1, input.length]]
      )
      assert.deepEqual(
        answer.blocks.map((b) => [b.type, b.chars]),
        [['text', `answer ${secret}`.length]]
      )
      for (const trace of traces) {
        assert.ok(!JSON.stringify(trace).includes(secret), 'no content in a trace')
        const block = trace.blocks[0]
        assert.ok(trace.firstEventMs !== null && block?.stopMs != null)
        assert.ok(trace.firstEventMs <= block.startMs && block.startMs <= block.stopMs)
        assert.ok(block.stopMs <= trace.endMs)
      }
    } finally {
      env.slice.dispose()
    }
  })

  it(
    'continues past 50 tool rounds without capping and stops cleanly on user stop',
    { timeout: 20_000 },
    async () => {
      const env = await makeEnv()
      try {
        let rounds = 0
        env.respondWith(() => {
          rounds += 1
          return { calls: [{ name: 'click_page', input: { n: rounds } }] }
        })
        env.runToolsWith(async (_call, ctx) => {
          if (rounds >= 60) {
            env.slice.stopReply(ctx.sessionId)
            return { content: 'stopped', status: 'aborted' }
          }
          return { content: 'clicked', status: 'ok' }
        })
        const before = env.requests.length
        await turn(env, 'run many rounds')
        const reply = lastReply(env)
        assert.equal(reply.status, 'stopped')
        assert.ok(env.requests.length >= before + 60, 'ran past the old 50-round cap')
        assert.deepEqual(env.slice.getState().replying, [])
      } finally {
        env.slice.dispose()
      }
    }
  )

  it('gives a run on-screen state and live progress updates', async () => {
    const env = await makeEnv()
    try {
      env.respondWith((request) =>
        resultsSent(request).length === 0
          ? { calls: [{ name: 'make_doc', input: { n: 7 } }] }
          : { text: 'saved' }
      )
      const seen: Record<string, unknown> = {}
      env.runToolsWith(async (_call, context) => {
        seen.activeBefore = context.isActive()
        context.onProgress({ phase: 'writing', detail: 'step 1' })
        const snap = env.slice.getTurnSnapshot(context.sessionId, context.replyId)
        const running = snap?.blocks.find((b) => b.type === 'tool_result')
        seen.livePhase = running?.type === 'tool_result' ? running.progress?.phase : undefined
        env.slice.commands.newChat()
        seen.activeAfter = context.isActive()
        return { content: 'ok', status: 'ok' }
      })
      await turn(env, 'context check')
      assert.equal(seen.activeBefore, true)
      assert.equal(seen.livePhase, 'writing')
      assert.equal(seen.activeAfter, false)
    } finally {
      env.slice.dispose()
    }
  })

  it('reconciles citation numbers in call order across concurrent read tool batches', async () => {
    const env = await makeEnv()
    try {
      env.respondWith((request) =>
        resultsSent(request).length === 0
          ? {
              calls: [
                { name: 'find_web', input: { query: 'first' } },
                { name: 'read_web', input: { url: 'https://scraped.example' } },
                { name: 'find_web', input: { query: 'second' } },
              ],
            }
          : { text: 'Grounded[ref:1][ref:3][ref:4].' }
      )

      const format =
        (sources: { url: string; title: string }[]) => (map: ReadonlyMap<string, number>) =>
          sources.map((s) => `[${map.get(s.url) ?? '?'}] ${s.title}\nURL: ${s.url}`).join('\n\n')

      // Deterministic out-of-order completion gates: second -> read_web -> first.
      let releaseScrape!: () => void
      const scrapeGate = new Promise<void>((resolve) => {
        releaseScrape = resolve
      })
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })

      env.runToolsWith(async (call) => {
        if (call.name === 'read_web') {
          await scrapeGate
          releaseFirst()
          return {
            status: 'ok',
            content: 'Title: Scraped\nBody',
            sources: [
              {
                url: 'https://scraped.example',
                title: 'Scraped',
                snippet: '',
                siteName: 'scraped.example',
                publishedAt: null,
              },
            ],
          }
        }
        const query = (call.input as { query: string }).query
        if (query === 'first') {
          await firstGate
          const sources = [
            {
              url: 'https://a.example',
              title: 'A',
              snippet: 'sa',
              siteName: 'a.example',
              publishedAt: null,
            },
            {
              url: 'https://b.example',
              title: 'B',
              snippet: 'sb',
              siteName: 'b.example',
              publishedAt: null,
            },
          ]
          return {
            status: 'ok',
            content: 'unnumbered',
            sources,
            formatContentWithCitations: format(sources),
          }
        }
        const sources = [
          {
            url: 'https://b.example',
            title: 'B',
            snippet: 'sb',
            siteName: 'b.example',
            publishedAt: null,
          },
          {
            url: 'https://c.example',
            title: 'C',
            snippet: 'sc',
            siteName: 'c.example',
            publishedAt: null,
          },
        ]
        queueMicrotask(releaseScrape)
        return {
          status: 'ok',
          content: 'unnumbered',
          sources,
          formatContentWithCitations: format(sources),
        }
      })

      const requestsBefore = env.requests.length
      await turn(env, 'concurrent citation check')
      const reply = lastReply(env)
      const seenUrls: string[] = []
      for (const block of reply.blocks) {
        if (block.type === 'tool_result' && block.sources) {
          for (const src of block.sources) {
            if (!seenUrls.includes(src.url)) {
              seenUrls.push(src.url)
            }
          }
        }
      }
      assert.deepEqual(seenUrls, [
        'https://a.example',
        'https://b.example',
        'https://scraped.example',
        'https://c.example',
      ])

      const followUp = env.requests[requestsBefore + 1]
      assert.ok(followUp)
      const sent = resultsSent(followUp)
      assert.equal(sent.length, 3)
      assert.match(sent[0]?.[1] ?? '', /^\[1\] A\nURL: https:\/\/a\.example/m)
      assert.match(sent[0]?.[1] ?? '', /^\[2\] B\nURL: https:\/\/b\.example/m)
      assert.match(sent[2]?.[1] ?? '', /^\[2\] B\nURL: https:\/\/b\.example/m)
      assert.match(sent[2]?.[1] ?? '', /^\[4\] C\nURL: https:\/\/c\.example/m)
    } finally {
      env.slice.dispose()
    }
  })

  it('rejects max_tokens-truncated tool_use without invoking the tool and lets the model recover', async () => {
    const env = await makeEnv()
    try {
      const executed: { name: string; input: unknown }[] = []
      let round = 0
      env.respondWith((request) => {
        round += 1
        if (round === 1) {
          return {
            stopReason: 'max_tokens',
            calls: [
              { name: 'find_web', input: { query: 'ok-call' } },
              {
                name: 'make_doc',
                rawJson: '{"summary":"Rebuilding sheet","path":"brand.html","content":"<html>trunc',
              },
            ],
          }
        }
        const results = resultsSent(request)
        assert.equal(results.length, 2)
        assert.match(results[1]?.[1] ?? '', /truncated at the output token limit/i)
        return { text: 'Recovered with a concise version.' }
      })
      env.runToolsWith(async (call) => {
        executed.push({ name: call.name, input: call.input })
        return { content: `ran ${call.name}`, status: 'ok' }
      })

      await turn(env, 'build large doc')
      const reply = lastReply(env)
      assert.equal(reply.status, 'done')
      assert.deepEqual(executed, [{ name: 'find_web', input: { query: 'ok-call' } }])
      const toolResults = reply.blocks.filter((b) => b.type === 'tool_result')
      assert.equal(toolResults.length, 2)
      assert.equal(toolResults[0]?.status, 'ok')
      assert.equal(toolResults[1]?.status, 'error')
      assert.match(toolResults[1]?.content ?? '', /truncated at the output token limit/i)
    } finally {
      env.slice.dispose()
    }
  })

  it('stops after repeated consecutive max_tokens truncated tool calls instead of looping', async () => {
    const env = await makeEnv()
    try {
      let callsRun = 0
      env.respondWith(() => ({
        stopReason: 'max_tokens',
        calls: [
          {
            name: 'make_doc',
            rawJson: '{"summary":"Still too large","path":"brand.html","content":"<html>cut',
          },
        ],
      }))
      env.runToolsWith(async () => {
        callsRun += 1
        return { content: 'should not run', status: 'ok' }
      })

      const before = env.requests.length
      await turn(env, 'build huge doc repeatedly')
      const reply = lastReply(env)
      assert.equal(callsRun, 0, 'truncated tool calls must never invoke the tool handler')
      assert.equal(reply.status, 'error')
      assert.equal(
        env.requests.length - before,
        2,
        'circuit breaker stops after 2 consecutive truncations'
      )
    } finally {
      env.slice.dispose()
    }
  })
})
