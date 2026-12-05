import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HttpFetch } from '@simple-syrup/spine/ports'
import { memoryStore } from '@simple-syrup/test-support'
import { createTestRuntime as createAppRuntime, memoryProviderSecrets } from './testRuntime.js'

const sseResponse = (chunks: readonly string[]): Response => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('app unified peer provider routing', () => {
  it('starts unconfigured with zero keys, connects OpenAI and DeepSeek as equal peers, and fails over on remove', async () => {
    const store = memoryStore()
    const seenUrls: string[] = []

    const fetchFn: HttpFetch = async (input) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes('models.dev')) {
        return new Response(null, { status: 304 })
      }
      if (url === 'https://api.openai.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), { status: 200 })
      }
      if (url === 'https://api.deepseek.com/models') {
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }), { status: 200 })
      }
      if (url === 'https://api.openai.com/v1/responses') {
        return sseResponse([
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', model: 'gpt-4.1', status: 'in_progress' } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Hello from GPT' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model: 'gpt-4.1', status: 'completed' } })}\n\n`,
        ])
      }
      return new Response('{}', { status: 404 })
    }

    const runtime = createAppRuntime({
      store,
      fetch: fetchFn,
      autoTitle: false,
      enabledSlices: {
        browser: false,
        python: false,
        mcp: false,
        webResearch: false,
        deepResearch: false,
        workspaceFiles: false,
        askUser: false,
        subagents: false,
        historyBackup: false,
      },
    })

    await runtime.hydrate()

    // Unconfigured state: zero models.dev requests, explicit unconfigured router
    assert.equal(runtime.provider.id, 'unconfigured')
    assert.equal(runtime.provider.defaultModel, '')
    assert.equal(runtime.provider.isConfigured(), false)
    assert.ok(!seenUrls.some((u) => u.includes('models.dev')))

    // Connect OpenAI directly without any BYOK toggle or DeepSeek key
    const { providers } = runtime.slices
    const verify = await providers.verifyAndConnectProvider('openai', 'sk-proj-valid')
    assert.equal(verify.kind, 'valid')
    providers.setActiveModel('openai/gpt-4.1')

    assert.equal(runtime.provider.id, 'openai')
    assert.equal(runtime.provider.defaultModel, 'openai/gpt-4.1')
    assert.equal(runtime.settings.ensureApiKey(), true)

    // Send a real chat turn through conversations -> ProviderRouter -> OpenAIResponsesProvider
    runtime.slices.conversations.commands.setDraft(null, 'Say hi')
    const sent = runtime.slices.conversations.commands.send(null)
    assert.equal(sent, true)
    await runtime.slices.conversations.commands.whenIdle()

    const activeId = runtime.slices.conversations.getState().activeId
    assert.ok(activeId)
    const msgs = runtime.slices.conversations.getChatMessages(activeId)
    const reply = msgs.find((m) => m.role === 'assistant')
    assert.ok(reply && reply.role === 'assistant')
    assert.equal(reply.model, 'openai/gpt-4.1')
    assert.ok(reply.blocks.some((b) => b.type === 'text' && b.text.includes('Hello from GPT')))

    // Connect DeepSeek as an equal peer; removing OpenAI fails over cleanly to DeepSeek
    const dsVerify = await providers.verifyAndConnectProvider('deepseek', 'sk-ds-valid')
    assert.equal(dsVerify.kind, 'valid')
    await providers.removeProvider('openai')
    assert.equal(runtime.provider.id, 'deepseek')
    assert.equal(runtime.provider.defaultModel, 'deepseek/deepseek-flash')
    assert.ok(runtime.provider.attachments)

    // Removing the last provider returns cleanly to unconfigured
    await providers.removeProvider('deepseek')
    assert.equal(runtime.provider.id, 'unconfigured')
    assert.equal(runtime.provider.isConfigured(), false)

    runtime.dispose()
  })

  it('auto-seeds DeepSeek as active peer when hydrated with a migrated deepseek secret', async () => {
    const runtime = createAppRuntime({
      store: memoryStore(),
      fetch: async () => new Response(null, { status: 304 }),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-migrated' }) },
    })
    await runtime.hydrate()
    assert.equal(runtime.provider.id, 'deepseek')
    assert.equal(runtime.provider.defaultModel, 'deepseek/deepseek-flash')
    assert.equal(runtime.provider.isConfigured(), true)
    runtime.dispose()
  })
})
