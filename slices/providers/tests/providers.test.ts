import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createProvidersSlice, type ProviderSecretStore } from '@simple-syrup/slice-providers'
import type { HttpFetch } from '@simple-syrup/spine/ports'
import { memoryStore } from '@simple-syrup/test-support'

const memorySecrets = (
  initial?: Record<string, string>
): ProviderSecretStore & { map: Map<string, string> } => {
  const map = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    map,
    get: async (id) => map.get(id) ?? null,
    set: async (id, key) => {
      if (key?.trim()) {
        map.set(id, key.trim())
      } else {
        map.delete(id)
      }
    },
    listIds: async () => [...map.keys()].sort(),
  }
}

describe('slices/providers key auto-detection', () => {
  it('detects exact provider prefixes and flags ambiguous sk- keys', () => {
    const slice = createProvidersSlice({
      store: memoryStore(),
      fetch: async () => new Response('{}'),
      secrets: memorySecrets(),
    })
    assert.deepEqual(slice.detectProviderFromKey('sk-ant-api03-abc'), {
      kind: 'exact',
      providerId: 'anthropic',
    })
    assert.deepEqual(slice.detectProviderFromKey('sk-or-v1-abc'), {
      kind: 'exact',
      providerId: 'openrouter',
    })
    assert.deepEqual(slice.detectProviderFromKey('AIzaSyTestKey'), {
      kind: 'exact',
      providerId: 'google',
    })
    assert.deepEqual(slice.detectProviderFromKey('gsk_abc123'), {
      kind: 'exact',
      providerId: 'groq',
    })
    assert.deepEqual(slice.detectProviderFromKey('xai-abc123'), {
      kind: 'exact',
      providerId: 'xai',
    })
    assert.deepEqual(slice.detectProviderFromKey('sk-proj-abc123'), {
      kind: 'exact',
      providerId: 'openai',
    })
    const amb = slice.detectProviderFromKey('sk-legacy123')
    assert.equal(amb.kind, 'ambiguous')
    assert.deepEqual(slice.detectProviderFromKey('   '), { kind: 'unknown' })
    slice.dispose()
  })
})

describe('slices/providers lifecycle, verify-before-save, and peer provider routing', () => {
  it('exposes explicit unconfigured state when zero providers are connected and skips catalog fetch on empty boot', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    let fetchCalls = 0
    const fetchFn: HttpFetch = async () => {
      fetchCalls += 1
      return new Response('{}', { status: 200 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    assert.equal(slice.getState().ready, true)
    assert.equal(slice.getState().activeModel, null)
    assert.equal(slice.hasModelChoice(), false)
    assert.equal(fetchCalls, 0)

    const router = slice.createRouter()
    assert.equal(router.id, 'unconfigured')
    assert.equal(router.defaultModel, '')
    assert.equal(router.isConfigured(), false)
    assert.equal(router.attachments, undefined)
    assert.equal(router.billingUrl, undefined)

    slice.dispose()
  })

  it('auto-seeds curated models and activeModel on hydrate for silently migrated DeepSeek keys and routes DeepSeek as an equal peer', async () => {
    const store = memoryStore()
    const secrets = memorySecrets({ deepseek: 'sk-ds-migrated' })
    const postedUrls: string[] = []
    const fetchFn: HttpFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      if (init?.method === 'POST') {
        postedUrls.push(url)
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"deepseek-flash"}}\n\n' +
                    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n' +
                    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
                )
              )
              controller.close()
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }), { status: 200 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    assert.deepEqual(slice.getState().connectedProviderIds, ['deepseek'])
    assert.ok(slice.getState().providers.deepseek?.enabledModels.includes('deepseek-flash'))
    assert.equal(slice.getState().activeModel, 'deepseek/deepseek-flash')

    const router = slice.createRouter()
    assert.equal(router.id, 'deepseek')
    assert.equal(router.defaultModel, 'deepseek/deepseek-flash')
    assert.equal(router.isConfigured(), true)
    assert.equal(router.billingUrl, 'https://platform.deepseek.com/top_up')
    assert.ok(router.attachments)
    assert.equal(router.modelSpec('deepseek/deepseek-flash').capabilities.deferredTools, true)
    // Historic bare deepseek-flash IDs still resolve cleanly.
    assert.equal(router.modelSpec('deepseek-flash').capabilities.deferredTools, true)

    // Base URL override works for DeepSeek just like every other peer provider.
    slice.setProviderBaseUrl('deepseek', 'https://ds-proxy.example.com')
    for await (const ev of router.streamMessage(
      {
        model: 'deepseek/deepseek-flash',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      void ev
    }
    assert.equal(postedUrls[0], 'https://ds-proxy.example.com/anthropic/v1/messages')

    slice.dispose()
  })

  it('never saves an invalid key, stores valid keys only in secret store, and fails activeModel over when removing a provider', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    const fetchFn: HttpFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers['x-api-key'] === 'sk-ant-valid') {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-haiku-4-5' }] }),
          { status: 200 }
        )
      }
      if (headers.Authorization === 'Bearer sk-ds-valid') {
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
      })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    const bad = await slice.verifyAndConnectProvider('anthropic', 'sk-ant-bad')
    assert.equal(bad.kind, 'invalid')
    assert.equal(secrets.map.size, 0)
    assert.equal(slice.getState().connectedProviderIds.length, 0)

    const ok = await slice.verifyAndConnectProvider('anthropic', 'sk-ant-valid')
    assert.equal(ok.kind, 'valid')
    assert.equal(secrets.map.get('anthropic'), 'sk-ant-valid')
    assert.equal(store.get('simple-syrup:byok-key:anthropic'), null)
    assert.ok(!String(store.get('simple-syrup:byok-config') ?? '').includes('sk-ant-valid'))

    const enabledModels = slice.getState().providers.anthropic?.enabledModels ?? []
    assert.ok(enabledModels.length >= 1)

    const router = slice.createRouter()
    assert.equal(router.id, 'anthropic')
    assert.equal(router.defaultModel, `anthropic/${enabledModels[0]}`)
    assert.equal(router.billingUrl, 'https://console.anthropic.com/settings/billing')
    assert.equal(router.attachments, undefined)

    // Connect DeepSeek as a peer; removing Anthropic fails activeModel over to DeepSeek cleanly.
    const dsOk = await slice.verifyAndConnectProvider('deepseek', 'sk-ds-valid')
    assert.equal(dsOk.kind, 'valid')
    assert.equal(slice.hasModelChoice(), true)

    await slice.removeProvider('anthropic')
    assert.equal(slice.getState().activeModel, 'deepseek/deepseek-flash')
    assert.equal(router.id, 'deepseek')

    // Removing the last provider returns cleanly to unconfigured state.
    await slice.removeProvider('deepseek')
    assert.equal(slice.getState().activeModel, null)
    assert.equal(router.isConfigured(), false)

    slice.dispose()
  })

  it('probes and saves custom keyless endpoints (Ollama) and refreshes live models.dev updates', async () => {
    const store = memoryStore()
    const fetchFn: HttpFetch = async (input) => {
      const url = String(input)
      if (url === 'http://localhost:11434/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'llama3.2' }, { id: 'qwen2.5-coder' }] }),
          {
            status: 200,
          }
        )
      }
      if (url === 'https://models.dev/api.json') {
        return new Response(
          JSON.stringify({
            openai: {
              name: 'OpenAI',
              models: {
                'gpt-5': {
                  id: 'gpt-5',
                  name: 'GPT-5',
                  reasoning: true,
                  tool_call: true,
                  modalities: { input: ['text', 'image'], output: ['text'] },
                  limit: { context: 400_000, output: 32_768 },
                  cost: { input: 1.25, output: 10, cache_read: 0.125 },
                },
              },
            },
          }),
          { status: 200, headers: { etag: '"v1"' } }
        )
      }
      return new Response('{}', { status: 404 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets: memorySecrets() })

    const probe = await slice.probeCustomEndpoint({
      baseUrl: 'http://localhost:11434/v1',
      wire: 'openai',
    })
    assert.equal(probe.kind, 'valid')
    if (probe.kind === 'valid') {
      assert.deepEqual(probe.availableModelIds, ['llama3.2', 'qwen2.5-coder'])
    }

    const saved = await slice.saveCustomEndpoint({
      name: 'Ollama',
      baseUrl: 'http://localhost:11434/v1',
      wire: 'openai',
      allowEmptyKey: true,
      enabledModels: ['llama3.2'],
      discoveredModels: ['llama3.2', 'qwen2.5-coder'],
    })
    assert.equal(saved.id, 'custom-ollama')
    assert.ok(
      slice.listEnabledModelOptions().some((o) => o.qualifiedId === 'custom-ollama/llama3.2')
    )

    const updated = await slice.refreshCatalog(true)
    assert.equal(updated, true)
    assert.equal(slice.getState().catalog.providers.openai?.models[0]?.id, 'gpt-5')
    assert.equal(slice.getState().catalog.providers.openai?.models[0]?.cost?.cacheRead, 0.125)

    slice.dispose()
  })

  it('enriches custom endpoints from models.dev metadata and gives effort precedence over budget_tokens', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    const fetch: HttpFetch = async (url) => {
      if (String(url).includes('models.dev')) {
        return new Response(
          JSON.stringify({
            anthropic: {
              name: 'Anthropic',
              npm: '@ai-sdk/anthropic',
              models: {
                'claude-opus-4-6': {
                  id: 'claude-opus-4-6',
                  name: 'Claude Opus 4.6',
                  reasoning: true,
                  reasoning_options: [
                    { type: 'toggle' },
                    { type: 'effort', values: ['low', 'medium', 'high', 'max'] },
                    { type: 'budget_tokens', min: 1024 },
                  ],
                  tool_call: true,
                  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
                  limit: { context: 1_000_000, output: 128_000 },
                },
              },
            },
            openai: {
              name: 'OpenAI',
              models: {
                'gpt-5.4': {
                  id: 'gpt-5.4',
                  name: 'GPT-5.4',
                  reasoning: true,
                  reasoning_options: [
                    { type: 'effort', values: ['none', 'low', 'medium', 'high'] },
                  ],
                  tool_call: true,
                  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
                  limit: { context: 1_050_000, output: 128_000 },
                },
                'gpt-6.2-sol': {
                  id: 'gpt-6.2-sol',
                  name: 'GPT-6.2 Sol',
                  reasoning: true,
                  reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
                  tool_call: true,
                  modalities: { input: ['text', 'image'], output: ['text'] },
                  limit: { context: 1_050_000, output: 128_000 },
                },
              },
            },
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 404 })
    }

    const slice = createProvidersSlice({ store, fetch, secrets })

    const saved = await slice.saveCustomEndpoint(
      {
        name: 'Claude Proxy',
        baseUrl: 'https://proxy.example.com/v1',
        wire: 'anthropic',
        allowEmptyKey: false,
        enabledModels: ['claude-opus-5-5', 'custom-unlisted-model'],
        discoveredModels: ['claude-opus-5-5', 'custom-unlisted-model'],
      },
      'sk-proxy-key'
    )
    slice.setActiveModel(`${saved.id}/claude-opus-5-5`)

    const router = slice.createRouter()

    const opusSpec = router.modelSpec(`${saved.id}/claude-opus-5-5`)
    assert.equal(opusSpec.maxOutputTokens, 128_000)
    assert.equal(opusSpec.contextWindow, 1_000_000)
    assert.equal(opusSpec.capabilities.thinking, true)
    assert.ok(opusSpec.reasoningLevels?.some((l) => l.kind === 'effort'))
    assert.ok(!opusSpec.reasoningLevels?.some((l) => l.kind === 'budget'))

    const unknownSpec = router.modelSpec(`${saved.id}/custom-unlisted-model`)
    assert.equal(unknownSpec.maxOutputTokens, 64_000)
    assert.equal(unknownSpec.capabilities.thinking, false)

    const listedOpus = slice
      .listEnabledModelOptions()
      .find((o) => o.qualifiedId === `${saved.id}/claude-opus-5-5`)
    assert.equal(listedOpus?.reasoning, true)
    assert.equal(listedOpus?.contextWindow, 1_000_000)

    // Live models.dev refresh: effort wins over budget_tokens, and off preserves wire:'toggle' vs wire:'none'.
    assert.equal(await slice.refreshCatalog(true), true)
    const refreshed46 = slice
      .getState()
      .catalog.providers.anthropic?.models.find((m) => m.id === 'claude-opus-4-6')
    assert.deepEqual(refreshed46?.reasoningLevels, [
      { kind: 'off', wire: 'toggle' },
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'medium' },
      { kind: 'effort', value: 'high' },
      { kind: 'effort', value: 'max' },
    ])

    const refreshedGpt54 = slice
      .getState()
      .catalog.providers.openai?.models.find((m) => m.id === 'gpt-5.4')
    assert.deepEqual(refreshedGpt54?.reasoningLevels, [
      { kind: 'off', wire: 'none' },
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'medium' },
      { kind: 'effort', value: 'high' },
    ])

    const refreshedSol = slice
      .getState()
      .catalog.providers.openai?.models.find((m) => m.id === 'gpt-6.2-sol')
    assert.deepEqual(refreshedSol?.reasoningLevels, [
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'high' },
    ])

    slice.dispose()
  })

  it('routes built-in openai and custom openai-responses endpoints to /responses while preserving legacy wires', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    const postedUrls: string[] = []

    const sseOk = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(
              enc.encode(
                'event: response.created\ndata: {"type":"response.created","response":{"id":"r1","model":"gpt-5.4","status":"in_progress"}}\n\n' +
                  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"hi"}\n\n' +
                  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.4","status":"completed"}}\n\n'
              )
            )
            controller.close()
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )

    const fetch: HttpFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      if (init?.method === 'GET' && url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), { status: 200 })
      }
      postedUrls.push(url)
      return sseOk()
    }

    const slice = createProvidersSlice({ store, fetch, secrets })
    await slice.hydrate()

    const verified = await slice.verifyAndConnectProvider('openai', 'sk-proj-valid')
    assert.equal(verified.kind, 'valid')
    slice.setActiveModel('openai/gpt-5.4')

    const custom = await slice.saveCustomEndpoint(
      {
        name: 'Azure Responses',
        baseUrl: 'https://my-res.openai.azure.com/openai/v1',
        wire: 'openai-responses',
        allowEmptyKey: false,
        enabledModels: ['gpt-5.4'],
        discoveredModels: ['gpt-5.4'],
      },
      'az-key'
    )

    const router = slice.createRouter()

    // Built-in openai posts to /v1/responses
    let builtInEvents = 0
    for await (const ev of router.streamMessage(
      {
        model: 'openai/gpt-5.4',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      if (ev.type) {
        builtInEvents += 1
      }
    }
    assert.ok(builtInEvents > 0)
    assert.equal(postedUrls[0], 'https://api.openai.com/v1/responses')

    // Custom openai-responses endpoint persists, enriches from models.dev, and posts to /responses
    const customSpec = router.modelSpec(`${custom.id}/gpt-5.4`)
    assert.equal(customSpec.capabilities.thinking, true)
    assert.ok(customSpec.reasoningLevels?.some((l) => l.kind === 'effort'))

    let customEvents = 0
    for await (const ev of router.streamMessage(
      {
        model: `${custom.id}/gpt-5.4`,
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      if (ev.type) {
        customEvents += 1
      }
    }
    assert.ok(customEvents > 0)
    assert.equal(postedUrls[1], 'https://my-res.openai.azure.com/openai/v1/responses')
    slice.dispose()

    // Reload persisted config from store and verify openai-responses custom endpoint survives hydration
    const reloaded = createProvidersSlice({ store, fetch, secrets })
    await reloaded.hydrate()
    assert.equal(
      reloaded.getState().customEndpoints.find((e) => e.id === custom.id)?.wire,
      'openai-responses'
    )
    reloaded.dispose()
  })

  it('verifies built-in google via /v1beta/models with x-goog-api-key, routes to Interactions API, and persists custom gemini + gemini-interactions endpoints', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    const seenRequests: Array<{ url: string; method: string; headers: Record<string, string> }> = []

    const sseBody = (payload: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload))
            controller.close()
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )

    const fetch: HttpFetch = async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenRequests.push({ url, method, headers })

      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      if (method === 'GET' && url.endsWith('/models')) {
        if (headers['x-goog-api-key'] === 'AIzaBadKey') {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                message: 'API key not valid. Please pass a valid API key.',
                status: 'INVALID_ARGUMENT',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-4-neon',
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/gemini-3.8-flash',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/interactions')) {
        return sseBody(
          'data: {"event_type":"interaction.created","interaction":{"id":"i1","model":"gemini-4-neon","status":"in_progress"}}\n\n' +
            'data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n' +
            'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"Hi from Interactions"}}\n\n' +
            'data: {"event_type":"interaction.completed","interaction":{"id":"i1","model":"gemini-4-neon","status":"completed"}}\n\n'
        )
      }
      if (url.includes(':streamGenerateContent')) {
        return sseBody(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hi from generateContent"}]},"finishReason":"STOP"}]}\n\n'
        )
      }
      return new Response('{}', { status: 404 })
    }

    const slice = createProvidersSlice({ store, fetch, secrets })
    await slice.hydrate()

    // Invalid Gemini key (HTTP 400 API_KEY_INVALID) maps cleanly to kind: 'invalid'
    const invalidRes = await slice.verifyAndConnectProvider('google', 'AIzaBadKey')
    assert.equal(invalidRes.kind, 'invalid')

    // Valid Gemini key discovers models with models/ prefix stripped and non-generateContent filtered out
    const validRes = await slice.verifyAndConnectProvider('google', 'AIzaGoodKey')
    assert.equal(validRes.kind, 'valid')
    if (validRes.kind === 'valid') {
      assert.deepEqual(validRes.availableModelIds, ['gemini-4-neon', 'gemini-3.8-flash'])
    }
    const modelsReqs = seenRequests.filter(
      (r) =>
        r.method === 'GET' && r.url === 'https://generativelanguage.googleapis.com/v1beta/models'
    )
    assert.deepEqual(
      modelsReqs.map((r) => r.headers['x-goog-api-key']),
      ['AIzaBadKey', 'AIzaGoodKey']
    )

    // Custom generateContent endpoint (Vertex AI) + custom Interactions proxy
    const vertexCustom = await slice.saveCustomEndpoint(
      {
        name: 'Vertex Gemini',
        baseUrl:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google',
        wire: 'gemini',
        allowEmptyKey: false,
        enabledModels: ['gemini-4-neon'],
        discoveredModels: ['gemini-4-neon'],
      },
      'ya29.vertex'
    )
    const interactionsCustom = await slice.saveCustomEndpoint(
      {
        name: 'Gemini Proxy',
        baseUrl: 'https://gemini-proxy.example.com/v1beta',
        wire: 'gemini-interactions',
        allowEmptyKey: false,
        enabledModels: ['gemini-3.8-flash'],
        discoveredModels: ['gemini-3.8-flash'],
      },
      'AIzaProxy'
    )

    const router = slice.createRouter()

    // Built-in google streams to /v1beta/interactions
    let builtInCount = 0
    for await (const ev of router.streamMessage(
      {
        model: 'google/gemini-4-neon',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      if (ev.type) {
        builtInCount += 1
      }
    }
    assert.ok(builtInCount > 0)
    assert.ok(
      seenRequests.some(
        (r) =>
          r.method === 'POST' &&
          r.url === 'https://generativelanguage.googleapis.com/v1beta/interactions'
      )
    )

    // Custom Vertex gemini endpoint enriches from models.dev and posts to :streamGenerateContent?alt=sse
    const vertexSpec = router.modelSpec(`${vertexCustom.id}/gemini-4-neon`)
    assert.equal(vertexSpec.capabilities.thinking, true)
    assert.ok(vertexSpec.reasoningLevels?.some((l) => l.kind === 'effort'))

    let vertexCount = 0
    for await (const ev of router.streamMessage(
      {
        model: `${vertexCustom.id}/gemini-4-neon`,
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      if (ev.type) {
        vertexCount += 1
      }
    }
    assert.ok(vertexCount > 0)
    assert.ok(
      seenRequests.some(
        (r) =>
          r.method === 'POST' &&
          r.url ===
            'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-4-neon:streamGenerateContent?alt=sse'
      )
    )

    // Custom Interactions endpoint posts to /interactions
    let proxyCount = 0
    for await (const ev of router.streamMessage(
      {
        model: `${interactionsCustom.id}/gemini-3.8-flash`,
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      if (ev.type) {
        proxyCount += 1
      }
    }
    assert.ok(proxyCount > 0)
    assert.ok(
      seenRequests.some(
        (r) =>
          r.method === 'POST' && r.url === 'https://gemini-proxy.example.com/v1beta/interactions'
      )
    )
    slice.dispose()

    // Reload persisted config and confirm both gemini wire formats survive hydration
    const reloaded = createProvidersSlice({ store, fetch, secrets })
    await reloaded.hydrate()
    assert.equal(
      reloaded.getState().customEndpoints.find((e) => e.id === vertexCustom.id)?.wire,
      'gemini'
    )
    assert.equal(
      reloaded.getState().customEndpoints.find((e) => e.id === interactionsCustom.id)?.wire,
      'gemini-interactions'
    )
    reloaded.dispose()
  })

  it('preserves stored key and allowEmptyKey when editing keyed custom endpoints, clears activeModel on custom toggleModel, and omits unconfigured keyed custom endpoints', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    const probeAuthHeaders: Array<string | undefined> = []

    const fetchFn: HttpFetch = async (input, init) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      if (url === 'https://proxy.example.com/v1/models') {
        probeAuthHeaders.push(headers.Authorization)
        if (headers.Authorization === 'Bearer sk-custom-secret') {
          return new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 })
      }
      return new Response('{}', { status: 404 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    // 1. Create a keyed custom endpoint via probeAndSaveCustomEndpoint
    const createdRes = await slice.probeAndSaveCustomEndpoint({
      name: 'Team Proxy',
      baseUrl: 'https://proxy.example.com/v1',
      wire: 'openai',
      apiKey: 'sk-custom-secret',
      manualModels: ['model-a'],
    })
    assert.equal(createdRes.kind, 'saved')
    if (createdRes.kind !== 'saved') {
      return
    }
    const endpoint = createdRes.endpoint
    assert.equal(endpoint.allowEmptyKey, false)
    assert.equal(secrets.map.get(endpoint.id), 'sk-custom-secret')

    // 2. Edit with blank key + cleared manual models: must probe with stored key, discover models,
    //    and keep allowEmptyKey: false + stored secret.
    const rediscovered = await slice.probeAndSaveCustomEndpoint({
      id: endpoint.id,
      name: 'Team Proxy Updated',
      baseUrl: 'https://proxy.example.com/v1',
      wire: 'openai',
      apiKey: '',
      manualModels: [],
    })
    assert.equal(rediscovered.kind, 'saved')
    if (rediscovered.kind !== 'saved') {
      return
    }
    assert.equal(rediscovered.endpoint.allowEmptyKey, false)
    assert.deepEqual(rediscovered.endpoint.enabledModels, ['model-a', 'model-b'])
    assert.equal(secrets.map.get(endpoint.id), 'sk-custom-secret')
    assert.deepEqual(probeAuthHeaders, ['Bearer sk-custom-secret', 'Bearer sk-custom-secret'])

    // 3. Edit with blank key + populated manual models: must NOT flip allowEmptyKey to true.
    const manualEdited = await slice.probeAndSaveCustomEndpoint({
      id: endpoint.id,
      name: 'Team Proxy Manual',
      baseUrl: 'https://proxy.example.com/v1',
      wire: 'openai',
      apiKey: '',
      manualModels: ['model-a'],
    })
    assert.equal(manualEdited.kind, 'saved')
    if (manualEdited.kind !== 'saved') {
      return
    }
    assert.equal(manualEdited.endpoint.allowEmptyKey, false)
    assert.equal(secrets.map.get(endpoint.id), 'sk-custom-secret')

    // 4. Direct probeCustomEndpoint with endpointId uses stored secret without exposing it
    const directProbe = await slice.probeCustomEndpoint({
      baseUrl: 'https://proxy.example.com/v1',
      wire: 'openai',
      endpointId: endpoint.id,
    })
    assert.equal(directProbe.kind, 'valid')

    // 5. Disabling the active model on a custom endpoint clears state.activeModel and KV
    slice.setActiveModel(`${endpoint.id}/model-a`)
    assert.equal(slice.getState().activeModel, `${endpoint.id}/model-a`)
    slice.toggleModel(endpoint.id, 'model-a', false)
    assert.equal(slice.getState().activeModel, null)
    assert.equal(store.get('simple-syrup:byok-active-model'), null)

    // Re-enable model-a, then reload with missing key in secret store -> omitted from listEnabledModelOptions
    slice.toggleModel(endpoint.id, 'model-a', true)
    assert.ok(
      slice.listEnabledModelOptions().some((o) => o.qualifiedId === `${endpoint.id}/model-a`)
    )
    slice.dispose()

    const emptySecrets = memorySecrets()
    const reloadedWithoutKey = createProvidersSlice({
      store,
      fetch: fetchFn,
      secrets: emptySecrets,
    })
    await reloadedWithoutKey.hydrate()
    assert.equal(
      reloadedWithoutKey
        .listEnabledModelOptions()
        .some((o) => o.qualifiedId === `${endpoint.id}/model-a`),
      false,
      'unconfigured keyed custom endpoint must not appear in enabled model options'
    )
    reloadedWithoutKey.dispose()
  })

  it('retains OpenAI Responses summaryUnsupported across unrelated state updates and resets on key replacement with multi-instance isolation', async () => {
    const makeEnv = () => {
      const store = memoryStore()
      const secrets = memorySecrets()
      const postedReasoning: Array<unknown> = []
      let summaryAllowed = false

      const fetchFn: HttpFetch = async (input, init) => {
        const url = String(input)
        if (url.includes('models.dev')) {
          return new Response(
            JSON.stringify({
              openai: {
                name: 'OpenAI',
                models: {
                  'gpt-5.4': {
                    id: 'gpt-5.4',
                    name: 'GPT-5.4',
                    reasoning: true,
                    reasoning_options: [
                      { type: 'effort', values: ['none', 'low', 'medium', 'high'] },
                    ],
                    tool_call: true,
                    modalities: { input: ['text'], output: ['text'] },
                    limit: { context: 400_000, output: 32_768 },
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (init?.method === 'GET' && url.endsWith('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), { status: 200 })
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        postedReasoning.push(parsed.reasoning)
        if (!summaryAllowed && (parsed.reasoning as { summary?: string } | undefined)?.summary) {
          return new Response(
            JSON.stringify({
              error: {
                message: 'Your organization must be verified to generate reasoning summaries.',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.4","status":"completed"}}\n\n'
                )
              )
              controller.close()
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        )
      }

      const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
      const router = slice.createRouter()
      const streamOnce = async () => {
        for await (const ev of router.streamMessage(
          {
            model: 'openai/gpt-5.4',
            system: '',
            thinking: { type: 'enabled', effort: 'high' },
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
          },
          new AbortController().signal
        )) {
          void ev
        }
      }
      return {
        slice,
        postedReasoning,
        streamOnce,
        allowSummary: () => {
          summaryAllowed = true
        },
      }
    }

    const a = makeEnv()
    const b = makeEnv()
    await a.slice.hydrate()
    await b.slice.hydrate()
    assert.equal((await a.slice.verifyAndConnectProvider('openai', 'sk-proj-a')).kind, 'valid')
    assert.equal((await b.slice.verifyAndConnectProvider('openai', 'sk-proj-b')).kind, 'valid')
    a.slice.setActiveModel('openai/gpt-5.4')
    b.slice.setActiveModel('openai/gpt-5.4')

    // First turn on instance A discovers unverified org (400 + retry = 2 posts)
    await a.streamOnce()
    assert.equal(a.postedReasoning.length, 2)
    assert.deepEqual(a.postedReasoning[0], { effort: 'high', summary: 'auto' })
    assert.deepEqual(a.postedReasoning[1], { effort: 'high' })

    // Unrelated state mutations (toggleModel, setActiveModel, refreshCatalog) must NOT reset fallback
    a.slice.toggleModel('openai', 'gpt-4.1', true)
    a.slice.setActiveModel('openai/gpt-5.4')
    await a.slice.refreshCatalog(true)

    await a.streamOnce()
    assert.equal(
      a.postedReasoning.length,
      3,
      'must not incur another 400 retry after state updates'
    )
    assert.deepEqual(a.postedReasoning[2], { effort: 'high' })

    // Instance B stays isolated (still probes summary: 'auto' first)
    b.allowSummary()
    await b.streamOnce()
    assert.equal(b.postedReasoning.length, 1)
    assert.deepEqual(b.postedReasoning[0], { effort: 'high', summary: 'auto' })

    // Replacing instance A's API key resets summaryUnsupported so a verified key re-enables summary
    a.allowSummary()
    assert.equal(
      (await a.slice.verifyAndConnectProvider('openai', 'sk-proj-a-verified')).kind,
      'valid'
    )
    await a.streamOnce()
    assert.equal(a.postedReasoning.length, 4)
    assert.deepEqual(a.postedReasoning[3], { effort: 'high', summary: 'auto' })

    a.slice.dispose()
    b.slice.dispose()
  })
})

describe('slices/providers keyHints and verifyProvider', () => {
  it('exposes non-secret masked keyHints on hydrate/connect, clears on remove, and never writes them to KeyValueStore', async () => {
    const store = memoryStore()
    const secrets = memorySecrets({
      deepseek: 'sk-deepseek-secret-body-4f2a',
      groq: 'shortkey',
    })
    const fetchFn: HttpFetch = async (input) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }), { status: 200 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    assert.equal(slice.getState().keyHints.deepseek, 'sk-••••••••••4f2a')
    assert.equal(slice.getState().keyHints.groq, '••••••••')
    assert.ok(!slice.getState().keyHints.deepseek?.includes('secret-body'))

    const res = await slice.verifyAndConnectProvider('anthropic', 'sk-ant-api03-supersecret-9988')
    assert.equal(res.kind, 'valid')
    assert.equal(slice.getState().keyHints.anthropic, 'sk-ant-••••••••••9988')

    // Neither raw keys nor keyHints are persisted in KeyValueStore.
    const serializedStore = [
      store.get('simple-syrup:byok-config'),
      store.get('simple-syrup:byok-active-model'),
      store.get('simple-syrup:byok-catalog-cache'),
    ].join('\n')
    assert.ok(!serializedStore.includes('supersecret'))
    assert.ok(!serializedStore.includes('sk-ant-••••••••••9988'))

    await slice.removeProvider('anthropic')
    assert.equal(slice.getState().keyHints.anthropic, undefined)

    slice.dispose()
  })

  it('verifies a connected provider stored key against its effective base URL and returns invalid when disconnected', async () => {
    const store = memoryStore()
    const secrets = memorySecrets({ deepseek: 'sk-deepseek-stored-1234' })
    const seen: { url: string; auth: string | null }[] = []
    let nextStatus = 200
    const fetchFn: HttpFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      const headers = new Headers(init?.headers)
      seen.push({ url, auth: headers.get('Authorization') })
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), {
        status: nextStatus,
      })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    // Unconnected provider returns invalid without making a network request.
    assert.deepEqual(await slice.verifyProvider('anthropic'), { kind: 'invalid' })
    assert.equal(seen.length, 0)

    // Connected provider verifies against its default endpoint using the stored secret.
    assert.equal((await slice.verifyProvider('deepseek')).kind, 'valid')
    assert.equal(seen[0]?.url, 'https://api.deepseek.com/models')
    assert.equal(seen[0]?.auth, 'Bearer sk-deepseek-stored-1234')

    // Honors baseUrlOverride and surfaces invalid status on 401.
    slice.setProviderBaseUrl('deepseek', 'https://proxy.example.com')
    nextStatus = 401
    assert.deepEqual(await slice.verifyProvider('deepseek'), { kind: 'invalid' })
    assert.equal(seen[1]?.url, 'https://proxy.example.com/models')

    slice.dispose()
  })

  it('routes activeModel to keyless custom endpoints using the anthropic wire format', async () => {
    const store = memoryStore()
    const secrets = memorySecrets({ anthropic: 'sk-ant-real-key' })
    const seenHeaders: Array<{ url: string; apiKey: string | null }> = []

    const fetchFn: HttpFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      const headers = new Headers(init?.headers)
      seenHeaders.push({ url, apiKey: headers.get('x-api-key') })
      return new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"qwen4-35b","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()
    const router = slice.createRouter()

    const endpoint = await slice.saveCustomEndpoint(
      {
        name: 'Slipstream',
        baseUrl: 'http://127.0.0.1:8080',
        wire: 'anthropic',
        discoveredModels: ['Qwen4-35B-A3B'],
        enabledModels: ['Qwen4-35B-A3B'],
        allowEmptyKey: true,
      },
      null
    )
    const qualified = `${endpoint.id}/Qwen4-35B-A3B`
    slice.setActiveModel(qualified)

    assert.equal(slice.getState().activeModel, qualified)
    assert.equal(router.isConfigured(), true)
    assert.equal(router.defaultModel, qualified)
    assert.equal(router.label, 'Slipstream')
    assert.equal(router.modelSpec(router.defaultModel).label, 'Qwen4-35B-A3B')

    const received: unknown[] = []
    for await (const event of router.streamMessage(
      {
        model: qualified,
        system: '',
        tools: [],
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 64,
      },
      new AbortController().signal
    )) {
      received.push(event)
    }
    assert.ok(received.length > 0)
    assert.equal(seenHeaders.length, 1)
    assert.equal(seenHeaders[0]?.url, 'http://127.0.0.1:8080/v1/messages')
    assert.equal(seenHeaders[0]?.apiKey, null)

    slice.dispose()
  })
})
