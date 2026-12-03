import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createDeepSeekProvider } from '@deepseek-chat/lib-agent'
import { createProvidersSlice, type ProviderSecretStore } from '@deepseek-chat/slice-providers'
import type { HttpFetch } from '@deepseek-chat/spine/ports'
import { memoryStore } from '@deepseek-chat/test-support'

const memorySecrets = (): ProviderSecretStore & { map: Map<string, string> } => {
  const map = new Map<string, string>()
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

describe('slices/providers lifecycle, verify-before-save, and BYOK-off isolation', () => {
  it('stays OFF by default, makes zero models.dev requests, and delegates 100% to primary', async () => {
    const store = memoryStore()
    const secrets = memorySecrets()
    let fetchCalls = 0
    const fetchFn: HttpFetch = async () => {
      fetchCalls += 1
      return new Response('{}', { status: 200 })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()

    assert.equal(slice.getState().enabled, false)
    assert.equal(fetchCalls, 0)

    const primary = createDeepSeekProvider({
      fetch: fetchFn,
      apiOrigin: 'https://api.deepseek.com',
      getApiKey: () => 'sk-ds',
    })
    const router = slice.createRouter(primary)
    assert.equal(router.id, 'deepseek')
    assert.equal(router.defaultModel, 'deepseek-flash')
    assert.equal(router.isConfigured(), true)
    assert.ok(router.attachments)

    slice.dispose()
  })

  it('never saves an invalid key, stores valid keys only in secret store, and preserves keys when toggled OFF', async () => {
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
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }] }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), {
        status: 401,
      })
    }

    const slice = createProvidersSlice({ store, fetch: fetchFn, secrets })
    await slice.hydrate()
    slice.setEnabled(true)

    const bad = await slice.verifyAndConnectProvider('anthropic', 'sk-ant-bad')
    assert.equal(bad.kind, 'invalid')
    assert.equal(secrets.map.size, 0)
    assert.equal(slice.getState().connectedProviderIds.length, 0)

    const ok = await slice.verifyAndConnectProvider('anthropic', 'sk-ant-valid')
    assert.equal(ok.kind, 'valid')
    assert.equal(secrets.map.get('anthropic'), 'sk-ant-valid')
    // Zero secrets stored in KeyValueStore on desktop
    assert.equal(store.get('chat-demo:byok-key:anthropic'), null)
    assert.ok(!String(store.get('chat-demo:byok-config') ?? '').includes('sk-ant-valid'))

    const enabledModels = slice.getState().providers.anthropic?.enabledModels ?? []
    assert.ok(enabledModels.length >= 1)

    slice.setActiveModel(`anthropic/${enabledModels[0]}`)
    const primary = createDeepSeekProvider({
      fetch: fetchFn,
      apiOrigin: 'https://api.deepseek.com',
      getApiKey: () => 'sk-ds',
    })
    const router = slice.createRouter(primary)
    assert.equal(router.id, 'anthropic')
    assert.equal(router.defaultModel, `anthropic/${enabledModels[0]}`)
    assert.equal(router.attachments, undefined)

    // Turning BYOK off snaps cleanly to DeepSeek without erasing keys
    slice.setEnabled(false)
    assert.equal(router.id, 'deepseek')
    assert.equal(router.defaultModel, 'deepseek-flash')
    assert.ok(router.attachments)
    assert.equal(secrets.map.get('anthropic'), 'sk-ant-valid')

    // Turning BYOK back on restores routing
    slice.setEnabled(true)
    assert.equal(router.id, 'anthropic')
    assert.equal(router.attachments, undefined)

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

    const slice = createProvidersSlice({ store, fetch: fetchFn })
    slice.setEnabled(true)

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
    slice.setEnabled(true)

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

    const primary = createDeepSeekProvider({
      apiOrigin: 'https://api.deepseek.test',
      fetch: async () => new Response('{}'),
      getApiKey: () => null,
    })
    const router = slice.createRouter(primary)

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
    slice.setEnabled(true)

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

    const primary = createDeepSeekProvider({
      apiOrigin: 'https://api.deepseek.test',
      fetch,
      getApiKey: () => null,
    })
    const router = slice.createRouter(primary)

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
})
