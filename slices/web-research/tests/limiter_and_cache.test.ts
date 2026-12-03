import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { memoryStore } from '@simple-syrup/test-support'
import { createWebResearchSlice } from '@simple-syrup/slice-web-research'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
describe('web-research: shared rate limiter, credit budget, and agent wording', () => {
  it('never exceeds the configured rate across a concurrent burst from five runs', async () => {
    const rateWindowMs = 80
    const rateCap = 3
    let virtualNow = 1_000
    const waits: number[] = []
    const requestTimes: number[] = []

    const web = createWebResearchSlice({
      fetch: async () => {
        requestTimes.push(virtualNow)
        return json({ success: true, data: { web: [{ url: 'https://a.example', title: 'A' }] } })
      },
      store: memoryStore(),
      secret: null,
      clock: () => virtualNow,
      wait: async (ms, signal) => {
        if (signal.aborted) {
          throw signal.reason ?? new DOMException('Aborted', 'AbortError')
        }
        waits.push(ms)
        virtualNow += ms
        await Promise.resolve()
      },
      params: {
        rateWindowMs,
        keylessRatePerMinute: rateCap,
        maxCreditsPerReply: 200,
      },
    })

    // Fire 8 concurrent searches across 5 distinct subagent runIds.
    const tasks = Array.from({ length: 8 }, (_, idx) =>
      web.run(
        'web_search',
        { query: `burst-${idx}`, limit: 5 },
        {
          signal: new AbortController().signal,
          caller: { kind: 'agent', profile: 'research', runId: `agent-${idx % 5}` },
          replyKey: 'reply-burst',
        }
      )
    )
    const outcomes = await Promise.all(tasks)
    assert.ok(outcomes.every((o) => o.status === 'ok'))
    assert.equal(requestTimes.length, 8)
    assert.ok(waits.length >= 2, 'burst exceeding rateCap must pause across window boundaries')

    // Exact sliding-window check on deterministic virtual timestamps: count < rateWindowMs <= rateCap.
    for (let i = 0; i < requestTimes.length; i += 1) {
      let inWindow = 0
      for (let j = i; j < requestTimes.length; j += 1) {
        if (requestTimes[j] - requestTimes[i] < rateWindowMs) {
          inWindow += 1
        }
      }
      assert.ok(
        inWindow <= rateCap,
        `observed ${inWindow} requests within ${rateWindowMs}ms (cap ${rateCap})`
      )
    }
  })

  it('enforces per-reply credit budget without sending requests past the limit', async () => {
    let fetchCount = 0
    const web = createWebResearchSlice({
      fetch: async (url) => {
        fetchCount += 1
        if (url.endsWith('/search')) {
          return json({ success: true, data: { web: [{ url: 'https://a.example', title: 'A' }] } })
        }
        return json({
          success: true,
          data: {
            markdown: 'hello',
            metadata: { sourceURL: 'https://a.example', statusCode: 200 },
          },
        })
      },
      store: memoryStore(),
      secret: null,
      params: {
        keylessRatePerMinute: 100,
        maxCreditsPerReply: 5, // 2 searches (4 credits) + 1 scrape (1 credit) = 5; next call exceeds budget!
      },
    })

    const sig = new AbortController().signal
    const r1 = await web.run('web_search', { query: 'q1' }, { signal: sig, replyKey: 'rep-1' })
    const r2 = await web.run('web_search', { query: 'q2' }, { signal: sig, replyKey: 'rep-1' })
    const r3 = await web.run(
      'web_scrape',
      { url: 'https://a.example' },
      { signal: sig, replyKey: 'rep-1' }
    )
    const r4 = await web.run(
      'web_scrape',
      { url: 'https://b.example' },
      { signal: sig, replyKey: 'rep-1' }
    )

    assert.equal(r1.status, 'ok')
    assert.equal(r2.status, 'ok')
    assert.equal(r3.status, 'ok')
    assert.equal(r4.status, 'error')
    assert.match(r4.content, /credit budget reached/i)
    assert.equal(fetchCount, 3, '4th call did not hit Firecrawl')

    // A different reply has its own fresh budget.
    const other = await web.run(
      'web_scrape',
      { url: 'https://a.example' },
      { signal: sig, replyKey: 'rep-2' }
    )
    assert.equal(other.status, 'ok')
    assert.equal(fetchCount, 4)
  })

  it('words instructions and tool results for agent callers without UI instructions or Settings advice', async () => {
    let mode: 'ok' | '429' = 'ok'
    const web = createWebResearchSlice({
      fetch: async () =>
        mode === 'ok'
          ? json({
              success: true,
              data: { web: [{ url: 'https://a.example', title: 'A', description: 'desc' }] },
            })
          : json({ error: 'Too many requests' }, 429),
      store: memoryStore(),
      secret: null,
      params: {
        defaultSearchLimit: 6,
        maxToolTextChars: 12_345,
        scrapeTimeoutMs: 30_000,
        backoff429Ms: 0,
      },
    })

    const agentPrompt = web.instructionsFor('agent')
    assert.match(agentPrompt, /default 6/)
    assert.match(agentPrompt, /12,345 characters/)
    assert.match(agentPrompt, /30-second timeout/)
    assert.ok(!agentPrompt.includes('clickable source links'))

    const searchRes = await web.run(
      'web_search',
      { query: 'hello' },
      {
        signal: new AbortController().signal,
        caller: { kind: 'agent', profile: 'research', runId: 'r1' },
      }
    )
    assert.equal(searchRes.status, 'ok')
    assert.ok(
      !searchRes.content.includes('[ref:1]') && !searchRes.content.includes('[citation:1]'),
      'agent search result omits UI citation footer'
    )

    mode = '429'
    const errRes = await web.run(
      'web_search',
      { query: 'hello' },
      {
        signal: new AbortController().signal,
        caller: { kind: 'agent', profile: 'research', runId: 'r1' },
      }
    )
    assert.equal(errRes.status, 'error')
    assert.ok(
      !errRes.content.includes('Settings'),
      'agent 429 error does not tell child to open Settings'
    )
  })

  it('caps simultaneous in-flight Firecrawl requests at maxConcurrentRequests', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let started = 0
    const releases: (() => void)[] = []
    let notifyEntered: (() => void) | null = null
    const waitForStarted = async (target: number) => {
      while (started < target) {
        await new Promise<void>((resolve) => {
          notifyEntered = resolve
        })
      }
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve()
      }
    }

    const web = createWebResearchSlice({
      fetch: async (_url, init) => {
        started += 1
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        notifyEntered?.()
        notifyEntered = null
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        inFlight -= 1
        const body = JSON.parse(String(init.body)) as { url: string }
        return json({
          success: true,
          data: {
            markdown: `Body ${body.url}`,
            metadata: { sourceURL: body.url, statusCode: 200 },
          },
        })
      },
      store: memoryStore(),
      secret: null,
      params: {
        keylessRatePerMinute: 1000,
        maxConcurrentRequests: 2,
        maxCreditsPerReply: 100,
        scrapeTimeoutMs: 2_000,
      },
    })

    const all = Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        web.run(
          'web_scrape',
          { url: `https://c.example/page-${i}` },
          { signal: new AbortController().signal, replyKey: 'rep-conc' }
        )
      )
    )
    for (const expectedStarted of [2, 4, 6]) {
      await waitForStarted(expectedStarted)
      assert.equal(started, expectedStarted, 'only 2 requests should enter each wave')
      assert.equal(inFlight, 2, 'exactly maxConcurrentRequests should be active')
      releases.splice(0, 2).forEach((release) => release())
    }
    const results = await all
    assert.ok(results.every((r) => r.status === 'ok'))
    assert.equal(maxInFlight, 2)
  })

  it('automatically retries transient keyed HTTP 429s with backoff, exhausts after max429Retries, skips keyless/credit-exhausted 429s, and refunds credits', async () => {
    // 1. Keyed transient 429 twice (no Retry-After -> exponential backoff) then 200 -> succeeds and charges 1 credit.
    let virtualNow = 0
    const backoffWaits: number[] = []
    let transientCalls = 0
    const keyedTransient = createWebResearchSlice({
      fetch: async () => {
        transientCalls += 1
        if (transientCalls <= 2) {
          return json({ error: 'Rate limit exceeded' }, 429)
        }
        return json({
          success: true,
          data: {
            markdown: 'Recovered',
            metadata: { sourceURL: 'https://r.example/1', statusCode: 200 },
          },
        })
      },
      store: memoryStore({ 'chat-demo:firecrawl-api-key': 'fc-key' }),
      secret: null,
      clock: () => virtualNow,
      wait: async (ms) => {
        backoffWaits.push(ms)
        virtualNow += ms
        await Promise.resolve()
      },
      params: {
        keyedRatePerMinute: 100,
        backoff429Ms: 50,
        max429Retries: 3,
        maxCreditsPerReply: 1,
      },
    })

    const recovered = await keyedTransient.run(
      'web_scrape',
      { url: 'https://r.example/1' },
      { signal: new AbortController().signal, replyKey: 'rep-retry' }
    )
    assert.equal(recovered.status, 'ok')
    assert.equal(transientCalls, 3)
    assert.deepEqual(backoffWaits, [50, 100], '429 retries apply exponential backoff')

    // 1b. Persistent keyed 429 stops after max429Retries + 1 attempts and refunds reserved credit.
    let exhaustedCalls = 0
    let alwaysFail = true
    let exhaustedNow = 0
    const keyedExhausted = createWebResearchSlice({
      fetch: async (_url, init) => {
        exhaustedCalls += 1
        if (alwaysFail) {
          return json({ error: 'Rate limit exceeded' }, 429)
        }
        const body = JSON.parse(String(init.body)) as { url: string }
        return json({
          success: true,
          data: { markdown: 'ok', metadata: { sourceURL: body.url, statusCode: 200 } },
        })
      },
      store: memoryStore({ 'chat-demo:firecrawl-api-key': 'fc-key' }),
      secret: null,
      clock: () => exhaustedNow,
      wait: async (ms) => {
        exhaustedNow += ms
        await Promise.resolve()
      },
      params: {
        keyedRatePerMinute: 100,
        backoff429Ms: 25,
        max429Retries: 2,
        maxCreditsPerReply: 1,
      },
    })
    const exhausted = await keyedExhausted.run(
      'web_scrape',
      { url: 'https://r.example/exhausted' },
      { signal: new AbortController().signal, replyKey: 'rep-exhaust' }
    )
    assert.equal(exhausted.status, 'error')
    assert.equal(exhaustedCalls, 3, 'initial call + 2 retries')
    alwaysFail = false
    const afterExhaustRefund = await keyedExhausted.run(
      'web_scrape',
      { url: 'https://r.example/ok-after' },
      { signal: new AbortController().signal, replyKey: 'rep-exhaust' }
    )
    assert.equal(afterExhaustRefund.status, 'ok', 'exhausted 429 must refund reserved credit')

    // 2. Permanent credit exhaustion 429 does NOT retry and refunds its reserved credit.
    let permCalls = 0
    let failMode = true
    const keyedPerm = createWebResearchSlice({
      fetch: async (_url, init) => {
        permCalls += 1
        if (failMode) {
          return json({ error: 'Insufficient credits for this request' }, 429)
        }
        const body = JSON.parse(String(init.body)) as { url: string }
        return json({
          success: true,
          data: { markdown: 'ok', metadata: { sourceURL: body.url, statusCode: 200 } },
        })
      },
      store: memoryStore({ 'chat-demo:firecrawl-api-key': 'fc-key' }),
      secret: null,
      params: {
        keyedRatePerMinute: 100,
        backoff429Ms: 0,
        max429Retries: 3,
        maxCreditsPerReply: 1,
      },
    })

    const permErr = await keyedPerm.run(
      'web_scrape',
      { url: 'https://r.example/fail' },
      { signal: new AbortController().signal, replyKey: 'rep-perm' }
    )
    assert.equal(permErr.status, 'error')
    assert.equal(permCalls, 1, 'permanent credit 429 must not retry')

    // Because the failed call refunded its credit, a subsequent call within budget=1 still runs.
    failMode = false
    const afterRefund = await keyedPerm.run(
      'web_scrape',
      { url: 'https://r.example/ok' },
      { signal: new AbortController().signal, replyKey: 'rep-perm' }
    )
    assert.equal(afterRefund.status, 'ok')
    assert.equal(permCalls, 2)

    // 3. Keyless 429 does NOT retry.
    let keylessCalls = 0
    const keyless = createWebResearchSlice({
      fetch: async () => {
        keylessCalls += 1
        return json({ error: 'Rate limit exceeded' }, 429)
      },
      store: memoryStore(),
      secret: null,
      params: { backoff429Ms: 0, max429Retries: 3 },
    })
    const keylessErr = await keyless.run(
      'web_search',
      { query: 'test' },
      { signal: new AbortController().signal }
    )
    assert.equal(keylessErr.status, 'error')
    assert.equal(keylessCalls, 1)
  })

  it('caches scrapes and coalesces concurrent identical URLs within a reply while recording quotes for each agent and isolating aborts', async () => {
    let fetchCount = 0
    let releaseSlow: () => void = () => undefined
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let shouldFailFirst = true

    const web = createWebResearchSlice({
      fetch: async (_url, init) => {
        fetchCount += 1
        const body = JSON.parse(String(init.body)) as { url: string }
        if (body.url.endsWith('/flaky') && shouldFailFirst) {
          shouldFailFirst = false
          return json({ error: 'Temporary failure' }, 500)
        }
        if (body.url.endsWith('/shared')) {
          await slowGate
        }
        return json({
          success: true,
          data: {
            markdown: `Verified passage from ${body.url}.`,
            metadata: { title: 'Doc', sourceURL: body.url, statusCode: 200 },
          },
        })
      },
      store: memoryStore(),
      secret: null,
      params: { keylessRatePerMinute: 100, maxCreditsPerReply: 10 },
    })

    // Completed cache hit across lead -> agent still records into agent's quote cache.
    const urlA = 'https://cache.example/a'
    const leadRes = await web.run(
      'web_scrape',
      { url: urlA },
      { signal: new AbortController().signal, caller: { kind: 'reply' }, replyKey: 'rep-cache' }
    )
    const agentRes = await web.run(
      'web_scrape',
      { url: urlA },
      {
        signal: new AbortController().signal,
        caller: { kind: 'agent', profile: 'research', runId: 'run-cached' },
        replyKey: 'rep-cache',
      }
    )
    assert.equal(leadRes.status, 'ok')
    assert.equal(agentRes.status, 'ok')
    assert.equal(fetchCount, 1, 'second scrape of same URL in same reply hit cache')
    assert.match(
      agentRes.content,
      new RegExp(`Verified passage from ${urlA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
    )

    // In-flight coalescing + independent abort of one waiter.
    const urlShared = 'https://cache.example/shared'
    const abortOne = new AbortController()
    const pAbort = web.run(
      'web_scrape',
      { url: urlShared },
      {
        signal: abortOne.signal,
        caller: { kind: 'agent', profile: 'research', runId: 'run-aborted' },
        replyKey: 'rep-cache',
      }
    )
    const pKeep = web.run(
      'web_scrape',
      { url: urlShared },
      {
        signal: new AbortController().signal,
        caller: { kind: 'agent', profile: 'research', runId: 'run-kept' },
        replyKey: 'rep-cache',
      }
    )
    abortOne.abort()
    releaseSlow()
    const [rAborted, rKept] = await Promise.all([pAbort, pKeep])
    assert.equal(rAborted.status, 'aborted')
    assert.equal(rKept.status, 'ok')
    assert.equal(fetchCount, 2, 'concurrent waiters coalesced into one fetch')
    assert.match(
      rKept.content,
      new RegExp(`Verified passage from ${urlShared.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
    )

    // Failed scrape is never cached.
    const urlFlaky = 'https://cache.example/flaky'
    const firstFlaky = await web.run(
      'web_scrape',
      { url: urlFlaky },
      { signal: new AbortController().signal, replyKey: 'rep-cache' }
    )
    const secondFlaky = await web.run(
      'web_scrape',
      { url: urlFlaky },
      { signal: new AbortController().signal, replyKey: 'rep-cache' }
    )
    assert.equal(firstFlaky.status, 'error')
    assert.equal(secondFlaky.status, 'ok')
    assert.equal(fetchCount, 4)
  })
})
