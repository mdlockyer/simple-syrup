import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ApiError,
  classifyApiError,
  createProviderRouter,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
} from '@simple-syrup/lib-agent'
import { createToolRegistry, type ToolCapability } from '@simple-syrup/lib-tools'
import { EventLog } from '@simple-syrup/spine/runtime'
import { memoryBlobStore, memoryStore } from '@simple-syrup/test-support'
import { createConversationsSlice, type AssistantMessage } from '@simple-syrup/slice-conversations'
import { memorySessionStore } from './memorySessionStore.js'

// Hidden page so streaming writes synchronously per event.
Object.assign(globalThis, {
  document: { visibilityState: 'hidden' },
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
})

const flushAsync = async () => {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const textEvents = (
  text: string,
  stopReason: 'end_turn' | 'max_tokens' = 'end_turn',
  outputTokens = 12
): MessageStreamEvent[] => [
  {
    type: 'message_start',
    message: {
      id: 'acme-msg',
      model: 'acme-chat-1',
      usage: {
        input_tokens: 40,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  // Partial Anthropic-style delta usage (only output_tokens, no cache fields).
  {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  },
  { type: 'message_stop' },
]

const toolCallEvents = (id: string, name: string, input: unknown): MessageStreamEvent[] => [
  {
    type: 'message_start',
    message: {
      id: 'acme-tool',
      model: 'acme-chat-1',
      usage: {
        input_tokens: 50,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
    },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id, name, input: {} },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 9 },
  },
  { type: 'message_stop' },
]

describe('conversations: provider-neutral boundary proof (synthetic inline-base64 provider)', () => {
  it('runs multi-turn chat, inline base64 files, inline tool screenshots, Continue, auto-title, and overflow errors without DeepSeek specifics', async () => {
    const seenRequests: CreateMessageRequest[] = []
    let handler: (req: CreateMessageRequest) => MessageStreamEvent[] | Error = () =>
      textEvents('ok')

    const acmeModel = {
      id: 'acme-chat-1',
      provider: 'acme' as const,
      label: 'Acme Chat 1',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }

    const acmeProvider: ModelProvider = {
      id: 'acme',
      label: 'Acme',
      defaultModel: 'acme-chat-1',
      models: [acmeModel],
      isConfigured: () => true,
      modelSpec: () => acmeModel,
      classifyError: classifyApiError,
      // Explicitly NO remote attachments port: files and tool screenshots must travel inline as base64.
      attachments: undefined,
      streamMessage: async function* (body) {
        seenRequests.push(structuredClone(body))
        const result = handler(body)
        if (result instanceof Error) {
          throw result
        }
        for (const event of result) {
          yield event
        }
      },
    }

    const screenshotCap: ToolCapability = {
      id: 'snap-cap',
      declareTools: () => [
        {
          name: 'take_snap',
          description: 'Capture a screenshot.',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      instructions: () => null,
      handles: (name) => name === 'take_snap',
      effectOf: () => 'read',
      run: async () => ({
        content: 'Captured frame.',
        status: 'ok',
        images: ['data:image/png;base64,iVBORw0KGgo='],
      }),
    }

    const slice = createConversationsSlice({
      log: new EventLog(),
      provider: acmeProvider,
      store: memoryStore(),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: createToolRegistry([screenshotCap]),
      getLocationLabel: () => 'Seattle',
      autoTitle: true,
      params: { retryBaseDelayMs: 1 },
      ui: {
        openSettings: () => {},
        openInApp: null,
        saveFile: async () => {},
      },
    })

    await slice.commands.init()

    const isTitleFork = (req: CreateMessageRequest) => {
      const last = req.messages.at(-1)
      return (
        last?.role === 'user' &&
        typeof last.content === 'string' &&
        last.content.includes('Do not call any tools.')
      )
    }

    // Turn 1: attach a document + image (inline base64), trigger a tool screenshot, and auto-title.
    let turn1Step = 0
    handler = (req) => {
      if (isTitleFork(req)) {
        return textEvents('Acme Screenshot Review')
      }
      turn1Step += 1
      if (turn1Step === 1) {
        return toolCallEvents('call-snap', 'take_snap', {})
      }
      return textEvents('First part ', 'max_tokens', 21)
    }

    const docFile = new File(['hello acme'], 'brief.txt', { type: 'text/plain' })
    const imgFile = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' })
    assert.equal(slice.commands.attach(null, [docFile, imgFile]), null)
    slice.commands.setDraft(null, 'Inspect these files')
    // Inline providers mark attachments ready immediately with zero network upload wait.
    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()
    await flushAsync()

    const sessionId = slice.getState().activeId
    assert.ok(sessionId)

    // Verify Turn 1 main request used Acme model, standard roles, inline base64 files, and <environment_context>.
    const req1 = seenRequests[0]
    assert.ok(req1)
    assert.equal(req1.model, 'acme-chat-1')
    assert.equal(req1.messages.length, 1)
    assert.equal(req1.messages[0]?.role, 'user')
    assert.ok(Array.isArray(req1.messages[0]?.content))
    const userBlocks = req1.messages[0].content as {
      type: string
      text?: string
      source?: { type: string; media_type?: string; data?: string }
    }[]
    assert.match(userBlocks[0]?.text ?? '', /^<environment_context>[\s\S]*Seattle/)
    assert.deepEqual(userBlocks[1], {
      type: 'document',
      source: { type: 'base64', media_type: 'text/plain', data: btoa('hello acme') },
    })
    assert.deepEqual(userBlocks[2], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: btoa(String.fromCharCode(1, 2, 3)) },
    })
    assert.deepEqual(userBlocks[3], { type: 'text', text: 'Inspect these files' })

    // Verify Tool round follow-up inlined the screenshot as base64 (not file_id).
    const req2 = seenRequests[1]
    assert.ok(req2)
    const toolResultMsg = req2.messages.at(-1)
    assert.equal(toolResultMsg?.role, 'user')
    assert.ok(Array.isArray(toolResultMsg?.content))
    assert.ok(
      (toolResultMsg.content as { type: string; source?: { type: string; data?: string } }[]).some(
        (b) => b.type === 'image' && b.source?.type === 'base64' && b.source.data === 'iVBORw0KGgo='
      ),
      'tool screenshot traveled inline as base64'
    )

    // Verify Turn 1 auto-title named the session and merged partial usage cleanly.
    assert.equal(
      slice.getState().sessions.find((s) => s.id === sessionId)?.title,
      'Acme Screenshot Review'
    )
    const reply1 = slice.getChatMessages(sessionId).at(-1) as AssistantMessage
    assert.equal(reply1.model, 'acme-chat-1')
    assert.equal(reply1.provider, 'acme')
    assert.equal(reply1.stopReason, 'max_tokens')
    assert.equal(reply1.usage?.input_tokens, 40)
    assert.equal(reply1.usage?.output_tokens, 21)

    // Continue the max_tokens reply: must send standard user CONTINUE_PROMPT (no assistant prefill)
    // and append the continuation into the SAME reply bubble.
    const beforeContinue = seenRequests.length
    handler = (req) =>
      isTitleFork(req) ? textEvents('KEEP') : textEvents('and finished.', 'end_turn')
    slice.commands.continueReply(sessionId, reply1.id)
    await slice.commands.whenIdle()
    await flushAsync()

    const continueReq = seenRequests[beforeContinue]
    assert.ok(continueReq)
    const lastMsg = continueReq.messages.at(-1)
    assert.equal(lastMsg?.role, 'user')
    assert.ok(
      typeof lastMsg?.content === 'string' && lastMsg.content.trim().length > 0,
      'continueReply sends a standard non-empty user continuation turn'
    )
    const continuedReply = slice.getChatMessages(sessionId).at(-1) as AssistantMessage
    assert.equal(continuedReply.id, reply1.id)
    assert.equal(continuedReply.status, 'done')
    assert.equal(
      continuedReply.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''),
      'First part and finished.'
    )

    // Turn 2: context overflow error maps to localized notice via classifyError.
    handler = () => new ApiError('http', 'prompt is too long: 210000 tokens > 200000 maximum', 400)
    slice.commands.setDraft(sessionId, 'One more huge message')
    assert.equal(slice.commands.send(sessionId), true)
    await slice.commands.whenIdle()

    const overflowReply = slice.getChatMessages(sessionId).at(-1) as AssistantMessage
    assert.equal(overflowReply.status, 'error')
    const notice = slice.describeReplyNotice(overflowReply)
    assert.ok(notice && /context|上下文/.test(notice), `unexpected overflow notice: ${notice}`)

    // Turn 3: low-level LibApiError timeout wraps into a localized timeout notice (not raw provider text).
    handler = () => new ApiError('network', 'raw socket timeout', undefined, { timedOut: true })
    slice.commands.setDraft(sessionId, 'Trigger provider timeout')
    assert.equal(slice.commands.send(sessionId), true)
    await slice.commands.whenIdle()

    const timeoutReply = slice.getChatMessages(sessionId).at(-1) as AssistantMessage
    assert.equal(timeoutReply.status, 'error')
    const timeoutNotice = slice.describeReplyNotice(timeoutReply)
    assert.ok(
      timeoutNotice &&
        /timed out|超时/i.test(timeoutNotice) &&
        timeoutNotice !== 'raw socket timeout',
      `expected localized timeout notice, got: ${timeoutNotice}`
    )

    // Verify ZERO requests ever contained proprietary wire fields or roles.
    for (const req of seenRequests) {
      assert.equal('title' in req, false)
      assert.equal('safety_check' in req, false)
      for (const msg of req.messages) {
        assert.ok(msg.role === 'user' || msg.role === 'assistant')
      }
    }

    slice.dispose()
  })

  it('strips historical thinking across completed turns, preserves in-loop thinking, and drops refusal content blocks', async () => {
    const seenRequests: CreateMessageRequest[] = []
    let step = 0
    const acmeModel = {
      id: 'acme-think',
      provider: 'acme' as const,
      label: 'Acme Think',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }
    const provider: ModelProvider = {
      id: 'acme',
      label: 'Acme',
      defaultModel: 'acme-think',
      models: [acmeModel],
      isConfigured: () => true,
      modelSpec: () => acmeModel,
      classifyError: classifyApiError,
      streamMessage: async function* (body) {
        seenRequests.push(structuredClone(body))
        step += 1
        const usage = {
          input_tokens: 40,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 10,
        }
        if (step === 1) {
          // Turn 1: thinking + text (completed turn)
          yield { type: 'message_start', message: { id: 'm1', model: 'acme-think', usage } }
          yield {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: 'sig-old' },
          }
          yield {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'OLD_TURN_THOUGHT' },
          }
          yield { type: 'content_block_stop', index: 0 }
          yield { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }
          yield {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'Turn 1 answer' },
          }
          yield { type: 'content_block_stop', index: 1 }
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 10 },
          }
          yield { type: 'message_stop' }
          return
        }
        if (step === 2) {
          // Turn 2 round 1: thinking + tool_use
          yield { type: 'message_start', message: { id: 'm2a', model: 'acme-think', usage } }
          yield {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: 'sig-loop' },
          }
          yield {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'IN_LOOP_THOUGHT' },
          }
          yield { type: 'content_block_stop', index: 0 }
          yield {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'tc1', name: 'ping', input: {} },
          }
          yield { type: 'content_block_stop', index: 1 }
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 10 },
          }
          yield { type: 'message_stop' }
          return
        }
        if (step === 3) {
          // Turn 2 round 2: final answer
          for (const ev of textEvents('Turn 2 done')) {
            yield ev
          }
          return
        }
        // Turn 3: refusal stop_reason -> must drop thinking and text blocks.
        yield { type: 'message_start', message: { id: 'm3', model: 'acme-think', usage } }
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: 'sig-ref' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'REFUSED_THOUGHT' },
        }
        yield { type: 'content_block_stop', index: 0 }
        yield { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }
        yield {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'Partial unsafe' },
        }
        yield { type: 'content_block_stop', index: 1 }
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_sequence: null },
          usage: { output_tokens: 5 },
        }
        yield { type: 'message_stop' }
      },
    }

    const pingCap: ToolCapability = {
      id: 'ping',
      declareTools: () => [
        { name: 'ping', description: 'Ping.', input_schema: { type: 'object', properties: {} } },
      ],
      instructions: () => null,
      handles: (name) => name === 'ping',
      effectOf: () => 'read',
      run: async () => ({ content: 'pong', status: 'ok' }),
    }

    const slice = createConversationsSlice({
      log: new EventLog(),
      provider,
      store: memoryStore({ 'simple-syrup:thinking': 'true' }),
      blobs: memoryBlobStore(),
      sessions: memorySessionStore(),
      tools: createToolRegistry([pingCap]),
      getLocationLabel: () => '',
      autoTitle: false,
      ui: { openSettings: () => {}, openInApp: null, saveFile: async () => {} },
    })
    await slice.commands.init()

    slice.commands.setDraft(null, 'Question 1')
    slice.commands.send(null)
    await slice.commands.whenIdle()
    const sid = slice.getState().activeId
    assert.ok(sid)

    slice.commands.setDraft(sid, 'Question 2')
    slice.commands.send(sid)
    await slice.commands.whenIdle()

    // Turn 2 round 1 stripped Turn 1's historical thinking.
    assert.equal(JSON.stringify(seenRequests[1]?.messages).includes('OLD_TURN_THOUGHT'), false)
    // Turn 2 round 2 kept in-progress tool-loop thinking while still excluding Turn 1's historical thinking.
    assert.equal(JSON.stringify(seenRequests[2]?.messages).includes('OLD_TURN_THOUGHT'), false)
    assert.equal(JSON.stringify(seenRequests[2]?.messages).includes('IN_LOOP_THOUGHT'), true)

    // Turn 3 refusal drops both thinking and text blocks.
    slice.commands.setDraft(sid, 'Refusal prompt')
    slice.commands.send(sid)
    await slice.commands.whenIdle()
    const refused = slice.getChatMessages(sid).at(-1) as AssistantMessage
    assert.equal(refused.stopReason, 'refusal')
    assert.deepEqual(refused.blocks, [])

    slice.dispose()
  })

  it('inlines tool screenshots and user files when ProviderRouter routes to an inline-only BYOK provider', async () => {
    const seenRequests: CreateMessageRequest[] = []
    let primaryUploadCalls = 0

    const primaryModel = {
      id: 'deepseek-flash',
      provider: 'deepseek' as const,
      label: 'DeepSeek Flash',
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }

    const byokModel = {
      id: 'claude-haiku-4-5',
      provider: 'anthropic' as const,
      label: 'Claude Haiku 4.5',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }

    const primaryProvider: ModelProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      defaultModel: 'deepseek-flash',
      models: [primaryModel],
      isConfigured: () => true,
      modelSpec: () => primaryModel,
      classifyError: classifyApiError,
      attachments: {
        upload: async () => {
          primaryUploadCalls += 1
          return `file-api-leaked-${primaryUploadCalls}`
        },
        invalidatedFileIds: () => null,
        classifyUploadError: () => null,
        maxFileSizeMB: () => 32,
      },
      streamMessage: () => {
        throw new Error('primary provider should not be called when BYOK route is active')
      },
    }

    let step = 0
    const byokProvider: ModelProvider = {
      id: 'anthropic',
      label: 'Anthropic',
      defaultModel: 'claude-haiku-4-5',
      models: [byokModel],
      isConfigured: () => true,
      modelSpec: () => byokModel,
      classifyError: classifyApiError,
      attachments: undefined,
      streamMessage: async function* (body) {
        seenRequests.push(structuredClone(body))
        step += 1
        const events =
          step === 1
            ? toolCallEvents('call-browser-snap', 'browser_snap', {})
            : textEvents('Saw the screenshot.')
        for (const ev of events) {
          yield ev
        }
      },
    }

    const deepseekRoute = {
      provider: primaryProvider,
      wireModelId: 'deepseek-flash',
      publicModelId: 'deepseek/deepseek-flash',
    }
    const route = {
      provider: byokProvider,
      wireModelId: 'claude-haiku-4-5',
      publicModelId: 'anthropic/claude-haiku-4-5',
    }
    const router = createProviderRouter({
      resolveActive: () => route,
      resolveModel: (id) =>
        id === route.publicModelId
          ? route
          : id === deepseekRoute.publicModelId
            ? deepseekRoute
            : null,
    })

    const browserSnapCap: ToolCapability = {
      id: 'browser',
      declareTools: () => [
        {
          name: 'browser_snap',
          description: 'Capture browser viewport.',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      instructions: () => null,
      handles: (name) => name === 'browser_snap',
      effectOf: () => 'read',
      run: async () => ({
        content: 'Opened https://example.com/',
        status: 'ok',
        images: ['data:image/jpeg;base64,/9j/4AAQSkZJRg=='],
      }),
    }

    // Pre-seed a session containing a stale DeepSeek file-api-* ID mis-tagged with serverProvider: 'anthropic'.
    const blobs = memoryBlobStore([
      { id: 'stale-file-1', blob: new Blob(['stale-doc'], { type: 'text/plain' }) },
    ])
    const sessions = memorySessionStore([
      {
        id: 'sess-stale',
        title: 'Stale file test',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          {
            id: 'u1',
            parentId: null,
            role: 'user',
            content: 'Earlier file',
            files: [
              {
                id: 'stale-file-1',
                name: 'notes.txt',
                size: 9,
                mimeType: 'text/plain',
                isImage: false,
                serverId: 'file-api-stale-should-never-send',
                serverProvider: 'anthropic',
              },
            ],
            createdAt: 1,
          },
          {
            id: 'a1',
            parentId: 'u1',
            role: 'assistant',
            status: 'done',
            model: 'anthropic/claude-haiku-4-5',
            provider: 'anthropic',
            blocks: [{ type: 'text', text: 'Noted.' }],
            createdAt: 2,
          },
        ],
      },
    ])

    const slice = createConversationsSlice({
      log: new EventLog(),
      provider: router,
      store: memoryStore(),
      blobs,
      sessions,
      tools: createToolRegistry([browserSnapCap]),
      getLocationLabel: () => '',
      autoTitle: false,
      ui: { openSettings: () => {}, openInApp: null, saveFile: async () => {} },
    })

    await slice.commands.init()
    slice.commands.selectSession('sess-stale')
    await flushAsync()

    const imgFile = new File([new Uint8Array([9, 8, 7])], 'clip.png', { type: 'image/png' })
    assert.equal(slice.commands.attach('sess-stale', [imgFile]), null)
    slice.commands.setDraft('sess-stale', 'Give me a demo')
    assert.equal(slice.commands.send('sess-stale'), true)
    await slice.commands.whenIdle()
    await flushAsync()

    assert.equal(primaryUploadCalls, 0, 'BYOK inline-only provider must never upload to primary')
    assert.equal(seenRequests.length, 2)
    for (const req of seenRequests) {
      assert.equal(
        JSON.stringify(req.messages).includes('file-api-'),
        false,
        'no remote file-api-* source ID may leak into an inline-only BYOK request'
      )
    }

    // Both historical stale-tagged file and new tool screenshot must travel as inline base64.
    const req2 = seenRequests[1]
    assert.ok(req2)
    const serialized = JSON.stringify(req2.messages)
    assert.ok(serialized.includes(btoa('stale-doc')), 'historical file healed to inline base64')
    assert.ok(
      serialized.includes('/9j/4AAQSkZJRg=='),
      'browser screenshot traveled inline as base64'
    )

    slice.dispose()
  })
})
