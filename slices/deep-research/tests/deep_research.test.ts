import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AgentToolResultEvidence } from '@simple-syrup/lib-tools'
import { memoryStore } from '@simple-syrup/test-support'
import { createDeepResearchSlice } from '@simple-syrup/slice-deep-research'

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

describe('deep-research: toggle lifecycle and profile declaration', () => {
  it('defaults on, persists simple-syrup:deep-research without auto-disarm, and declares the research profile only when enabled', () => {
    const store = memoryStore()
    const slice = createDeepResearchSlice({ store })

    assert.equal(slice.capability.id, 'deep-research')
    assert.equal(slice.isEnabled(), true)
    assert.equal(slice.capability.turnHooks, undefined)
    assert.equal(
      slice.capability.declareAgentProfiles?.({
        questionText: 'test',
        enabledCapabilities: { 'deep-research': false },
        declaredToolsSoFar: [],
      }).length,
      0
    )
    assert.equal(
      slice.capability.instructions(new Set(), 'reply', { 'deep-research': false }),
      null
    )

    const profiles = slice.capability.declareAgentProfiles?.({
      questionText: 'broad survey',
      enabledCapabilities: { 'deep-research': true },
      declaredToolsSoFar: [],
    })
    assert.equal(profiles?.length, 1)
    assert.equal(profiles?.[0]?.id, 'research')

    const instructions = slice.capability.instructions(new Set(), 'reply', {
      'deep-research': true,
    })
    assert.ok(instructions && instructions.includes('Deep Research'))
    assert.ok(!instructions.includes('—'), 'workflow instructions contain zero em dashes')
    assert.equal(slice.capability.instructions(new Set(), 'agent', { 'deep-research': true }), null)

    let notifications = 0
    const unsub = slice.subscribe(() => {
      notifications += 1
    })
    slice.setEnabled(false)
    assert.equal(slice.isEnabled(), false)
    assert.equal(store.get('simple-syrup:deep-research'), 'false')
    assert.equal(notifications, 1)

    // A fresh instance reading the same store honors the persisted off state.
    const reloaded = createDeepResearchSlice({ store })
    assert.equal(reloaded.isEnabled(), false)
    reloaded.dispose()

    slice.setEnabled(true)
    assert.equal(slice.isEnabled(), true)
    assert.equal(store.get('simple-syrup:deep-research'), 'true')
    assert.equal(notifications, 2)

    unsub()
    slice.dispose()
  })
})

describe('deep-research: research profile validation & stateless quote verification', () => {
  it('validates task/objective, scales effort limits, and has zero em dashes in prompts/schemas', () => {
    const slice = createDeepResearchSlice({
      store: memoryStore(),
      params: { maxRounds: 12, maxToolCalls: 16 },
    })
    const profile = slice.researchProfile

    assert.equal(profile.id, 'research')
    assert.equal(profile.context, 'clean')
    assert.equal(profile.finishMode, 'tool')
    assert.equal(profile.finish?.name, 'finish_research')
    assert.ok(!profile.system.includes('—'))
    assert.ok(!JSON.stringify(profile.finish).includes('—'))

    for (const bad of [null, undefined, {}, { task: '' }, { objective: '   ' }, { task: 123 }]) {
      assert.equal(profile.task(bad).kind, 'invalid', `rejects ${JSON.stringify(bad)}`)
    }

    const quick = profile.task({
      title: 'EU pricing',
      task: 'Find enterprise pricing tiers.',
      boundaries: 'Skip APAC',
      effort: 'quick',
    })
    assert.equal(quick.kind, 'ok')
    if (quick.kind === 'ok') {
      assert.equal(quick.title, 'EU pricing')
      assert.match(quick.message, /Find enterprise pricing tiers/)
      assert.match(quick.message, /Skip APAC/)
      assert.deepEqual(quick.limits, { maxRounds: 6, maxToolCalls: 8 })
    }

    const legacyObjective = profile.task({
      objective: 'Compare Rust runtimes',
      effort: 'thorough',
    })
    assert.equal(legacyObjective.kind, 'ok')
    if (legacyObjective.kind === 'ok') {
      assert.deepEqual(legacyObjective.limits, { maxRounds: 12, maxToolCalls: 16 })
    }
    slice.dispose()
  })

  it('verifies quotes statelessly against web_scrape toolResults (randomized) and rejects snippet-only web_search results', async () => {
    const slice = createDeepResearchSlice({ store: memoryStore() })
    const words = [
      'quantum',
      'revenue',
      'protocol',
      'latency',
      'benchmark',
      'release',
      'compiler',
      'memory',
      'throughput',
      'pricing',
    ]

    for (let seed = 1; seed <= 15; seed += 1) {
      const rand = seeded(seed)
      const urlScraped = `https://docs.example/page-${seed}`
      const urlSearchOnly = `https://snippet-only.example/page-${seed}`
      const sentences = Array.from({ length: 6 }, () =>
        Array.from({ length: 7 }, () => words[Math.floor(rand() * words.length)]).join(' ')
      )
      const body = sentences.join('. ') + '.'
      const pickIdx = Math.floor(rand() * sentences.length)
      const chosen = sentences[pickIdx] ?? ''
      const firstSentence = sentences[0] ?? ''
      assert.ok(chosen.length > 0 && firstSentence.length > 0)
      const trueQuote = chosen.replace(/ /g, '   \n  ')
      const fakeQuote = 'completely fabricated metric never on page'

      const toolResults: AgentToolResultEvidence[] = [
        {
          toolName: 'web_search',
          input: { query: 'test' },
          status: 'ok',
          content: `[1] Search Only\nURL: ${urlSearchOnly}\nSnippet: ${firstSentence}`,
          sources: [
            {
              url: urlSearchOnly,
              title: 'Search Only',
              snippet: firstSentence,
              siteName: 'snippet-only.example',
              publishedAt: null,
            },
          ],
        },
        {
          toolName: 'web_scrape',
          input: { url: urlScraped },
          status: 'ok',
          content: `Title: Official Spec ${seed}\nURL: ${urlScraped}\n\n${body}`,
          payload: { kind: 'scrape', url: urlScraped, title: `Official Spec ${seed}` },
          sources: [
            {
              url: urlScraped,
              title: `Official Spec ${seed}`,
              snippet: '',
              siteName: 'docs.example',
              publishedAt: null,
            },
          ],
        },
      ]

      const res = await slice.researchProfile.complete(
        {
          answer: 'Claim [1], fake [2], snippet [3].',
          sources: [
            { n: 1, url: urlScraped, title: 'Spec', quote: trueQuote },
            { n: 2, url: urlScraped, title: 'Spec', quote: fakeQuote },
            { n: 3, url: urlSearchOnly, title: 'Snippet', quote: firstSentence },
          ],
        },
        { runId: `run-${seed}`, outcome: 'finished', toolResults }
      )

      assert.equal(
        res.sources[0]?.verification,
        'verified',
        `seed ${seed}: real scraped quote verifies`
      )
      assert.equal(
        res.sources[1]?.verification,
        'unverified',
        `seed ${seed}: fabricated quote rejected`
      )
      assert.equal(
        res.sources[2]?.verification,
        'unverified',
        `seed ${seed}: web_search snippet alone never verifies`
      )
    }

    // Markdown stripping (block + inline), ordered ellipsis spans, body-only scope, & minQuoteChars
    const mdUrl = 'https://md.example/guide'
    const mdEvidence: AgentToolResultEvidence[] = [
      {
        toolName: 'web_scrape',
        input: { url: mdUrl },
        status: 'ok',
        content: [
          'Title: Official Developer Guide',
          `URL: ${mdUrl}`,
          '',
          '## Overview',
          '',
          '> - See **[API v2](https://md.example/v2)** for `fast_mode` latency. Later paragraph confirms 99.9% uptime.',
        ].join('\n'),
        payload: { kind: 'scrape', url: mdUrl, title: 'Official Developer Guide' },
      },
    ]
    const mdChecked = await slice.researchProfile.complete(
      {
        answer: 'Summary [1] [2] [3] [4] [5]',
        sources: [
          {
            n: 1,
            url: mdUrl,
            title: 'Official Developer Guide',
            quote: 'See API v2 for fast_mode latency ... confirms 99.9% uptime.',
          },
          {
            n: 2,
            url: mdUrl,
            title: 'Official Developer Guide',
            quote: 'confirms 99.9% uptime ... See API v2',
          },
          {
            n: 3,
            url: mdUrl,
            title: 'Official Developer Guide',
            quote: 'Official Developer Guide',
          },
          {
            n: 4,
            url: mdUrl,
            title: 'Official Developer Guide',
            quote: 'Overview See API v2 for fast_mode latency.',
          },
          {
            n: 5,
            url: mdUrl,
            title: 'Official Developer Guide',
            quote: 'uptime',
          },
        ],
      },
      { runId: 'run-md', outcome: 'finished', toolResults: mdEvidence }
    )
    assert.equal(
      mdChecked.sources[0]?.verification,
      'verified',
      'markdown-stripped ordered span verifies'
    )
    assert.equal(mdChecked.sources[1]?.verification, 'unverified', 'out-of-order span rejected')
    assert.equal(
      mdChecked.sources[2]?.verification,
      'unverified',
      'title-only echo never verifies against body'
    )
    assert.equal(
      mdChecked.sources[3]?.verification,
      'verified',
      'block-level heading, blockquote, and list markers strip cleanly across lines'
    )
    assert.equal(
      mdChecked.sources[4]?.verification,
      'unverified',
      'trivial short substring below minQuoteChars is rejected'
    )
    slice.dispose()
  })
})
