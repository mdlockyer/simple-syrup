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
})
