import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HttpFetch } from '@deepseek-chat/spine/ports'
import { memoryStore } from '@deepseek-chat/test-support'
import { createTestRuntime as createAppRuntime } from './testRuntime.js'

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

describe('app BYOK opt-in routing & zero-regression DeepSeek default', () => {
  it('routes to DeepSeek by default, switches to BYOK when enabled, and snaps back cleanly when disabled', async () => {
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
      apiOrigin: 'https://api.deepseek.com',
      autoTitle: false,
      enabledSlices: {
        browser: false,
        python: false,
        mcp: false,
        voice: false,
        webResearch: false,
        deepResearch: false,
        workspaceFiles: false,
        askUser: false,
        subagents: false,
        historyBackup: false,
      },
    })

    await runtime.hydrate()

    // Default state: BYOK off, zero models.dev requests, DeepSeek primary
    assert.equal(runtime.slices.providers?.getState().enabled, false)
    assert.equal(runtime.provider.id, 'deepseek')
    assert.equal(runtime.provider.defaultModel, 'deepseek-flash')
    assert.ok(!seenUrls.some((u) => u.includes('models.dev')))

    // Enable BYOK and connect OpenAI (with NO DeepSeek key set)
    const providers = runtime.slices.providers
    assert.ok(providers)
    providers.setEnabled(true)
    const verify = await providers.verifyAndConnectProvider('openai', 'sk-proj-valid')
    assert.equal(verify.kind, 'valid')
    providers.setActiveModel('openai/gpt-4.1')

    assert.equal(runtime.provider.id, 'openai')
    assert.equal(runtime.provider.defaultModel, 'openai/gpt-4.1')
    assert.equal(runtime.settingsDialog.ensureApiKey(), true)

    // Send a real chat turn through conversations -> ProviderRouter -> OpenAICompatProvider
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

    // Turn BYOK OFF -> snaps cleanly back to DeepSeek
    providers.setEnabled(false)
    assert.equal(runtime.provider.id, 'deepseek')
    assert.equal(runtime.provider.defaultModel, 'deepseek-flash')

    runtime.dispose()
  })

  it('boots cleanly when providers slice is omitted via enabledSlices', async () => {
    const runtime = createAppRuntime({
      store: memoryStore(),
      enabledSlices: { providers: false },
    })
    await runtime.hydrate()
    assert.equal(runtime.slices.providers, null)
    assert.equal(runtime.provider.id, 'deepseek')
    runtime.dispose()
  })
})
