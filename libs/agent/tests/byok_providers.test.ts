import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEEPSEEK_MODELS,
  applyEvent,
  classifyApiError,
  createAnthropicProvider,
  createDeepSeekProvider,
  createOpenAICompatProvider,
  createOpenAIResponsesProvider,
  createProviderRouter,
  emptyTranscript,
  isRetryableApiError,
  reasoningLevelsOf,
  resolveReasoningLevel,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelSpec,
} from '@simple-syrup/lib-agent'
import type { HttpFetch } from '@simple-syrup/spine/ports'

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

const ANTHROPIC_SPEC: ModelSpec = {
  id: 'claude-sonnet-4-5',
  provider: 'anthropic',
  label: 'Claude Sonnet 4.5',
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  capabilities: {
    thinking: true,
    vision: true,
    documents: true,
    tools: true,
    promptCaching: true,
    deferredTools: false,
  },
}

const OPENAI_SPEC: ModelSpec = {
  id: 'gpt-4.1',
  provider: 'openai',
  label: 'GPT-4.1',
  contextWindow: 1_047_576,
  maxOutputTokens: 32_768,
  capabilities: {
    thinking: false,
    vision: true,
    documents: false,
    tools: true,
    promptCaching: true,
    deferredTools: false,
  },
}

describe('AnthropicMessagesProvider', () => {
  it('sends Anthropic headers, prompt-cache system block, and strips unsupported deferred tools', async () => {
    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}
    let seenBody: Record<string, unknown> = {}

    const fetchFn: HttpFetch = async (input, init) => {
      seenUrl = String(input)
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
    }

    const provider = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      fetch: fetchFn,
      getApiKey: () => 'sk-ant-test',
      models: [ANTHROPIC_SPEC],
    })

    const request: CreateMessageRequest = {
      model: 'claude-sonnet-4-5',
      system: 'Be helpful.',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_1',
              content: [
                { type: 'text', text: 'Found 1 result' },
                { type: 'tool_reference', tool_name: 'mcp__gh__issue' },
              ],
            },
          ],
        },
      ],
      tools: [
        {
          name: 'web_search',
          description: 'Search',
          input_schema: { type: 'object' },
          defer_loading: true,
        },
      ],
    }

    const events: MessageStreamEvent[] = []
    for await (const ev of provider.streamMessage(request, new AbortController().signal)) {
      events.push(ev)
    }

    assert.equal(seenUrl, 'https://api.anthropic.com/v1/messages')
    assert.equal(seenHeaders['x-api-key'], 'sk-ant-test')
    assert.equal(seenHeaders['anthropic-version'], '2023-06-01')
    assert.deepEqual(seenBody.system, [
      { type: 'text', text: 'Be helpful.', cache_control: { type: 'ephemeral' } },
    ])
    assert.deepEqual(seenBody.tools, [
      { name: 'web_search', description: 'Search', input_schema: { type: 'object' } },
    ])
    const wireMessages = seenBody.messages as { content: { content: unknown }[] }[]
    assert.equal(wireMessages[0]?.content[0]?.content, 'Found 1 result')

    let transcript = emptyTranscript()
    for (const ev of events) {
      transcript = applyEvent(transcript, ev, 0)
    }
    assert.equal(transcript.blocks.length, 1)
    assert.deepEqual(transcript.blocks[0], { type: 'text', text: 'Hello' })
  })

  it('uses adaptive thinking + effort (never budget_tokens) and honors full output limits on effort models', async () => {
    const sentBodies: Record<string, unknown>[] = []
    const fetchFn: HttpFetch = async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
    }

    const opusSpec: ModelSpec = {
      id: 'claude-opus-5-5',
      provider: 'anthropic',
      label: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: false,
      },
      reasoningLevels: [
        { kind: 'effort', value: 'low' },
        { kind: 'effort', value: 'medium' },
        { kind: 'effort', value: 'high' },
        { kind: 'effort', value: 'xhigh' },
        { kind: 'effort', value: 'max' },
      ],
    }

    const haikuBudgetSpec: ModelSpec = {
      id: 'claude-haiku-4-5',
      provider: 'anthropic',
      label: 'Claude Haiku 4.5',
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: false,
      },
      reasoningLevels: [
        { kind: 'off' },
        { kind: 'budget', tokens: 2048 },
        { kind: 'budget', tokens: 8192 },
        { kind: 'budget', tokens: 16_384 },
        { kind: 'budget', tokens: 32_000 },
      ],
    }

    const toggleOnlySpec: ModelSpec = {
      id: 'MiniMax-M3',
      provider: 'minimax',
      label: 'MiniMax M3',
      contextWindow: 1_000_000,
      maxOutputTokens: 524_288,
      capabilities: {
        thinking: true,
        vision: false,
        documents: false,
        tools: true,
        promptCaching: false,
        deferredTools: false,
      },
      reasoningLevels: [{ kind: 'off' }, { kind: 'on' }],
    }

    const provider = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      fetch: fetchFn,
      getApiKey: () => 'sk-ant-test',
      models: [opusSpec, haikuBudgetSpec],
    })

    const drainReq = async (
      p: ReturnType<typeof createAnthropicProvider>,
      req: CreateMessageRequest
    ) => {
      let count = 0
      for await (const ev of p.streamMessage(req, new AbortController().signal)) {
        if (ev.type === 'message_stop') {
          count += 1
        }
      }
      assert.equal(count, 1)
    }

    // 1. Effort model with effort + accidental budget_tokens: effort wins, adaptive + summarized, 128k max_tokens.
    await drainReq(provider, {
      model: 'claude-opus-5-5',
      system: 'Help',
      messages: [{ role: 'user', content: 'Build sheet' }],
      thinking: { type: 'enabled', effort: 'high', budget_tokens: 4096 },
      tools: [],
    })
    assert.equal(sentBodies[0]?.max_tokens, 128_000)
    assert.deepEqual(sentBodies[0]?.thinking, { type: 'adaptive', display: 'summarized' })
    assert.deepEqual(sentBodies[0]?.output_config, { effort: 'high' })

    // 2. Subagent bare { type: 'enabled' } on an effort model still uses adaptive (never budget_tokens).
    await drainReq(provider, {
      model: 'claude-opus-5-5',
      system: 'Help',
      messages: [{ role: 'user', content: 'Subagent task' }],
      thinking: { type: 'enabled' },
      tools: [],
    })
    assert.deepEqual(sentBodies[1]?.thinking, { type: 'adaptive', display: 'summarized' })
    assert.equal(sentBodies[1]?.output_config, undefined)

    // 3. Budget-only model (Haiku 4.5): uses budget_tokens, 64k max_tokens, no output_config.
    await drainReq(provider, {
      model: 'claude-haiku-4-5',
      system: 'Help',
      messages: [{ role: 'user', content: 'Budget task' }],
      thinking: { type: 'enabled', budget_tokens: 16_384 },
      tools: [],
    })
    assert.equal(sentBodies[2]?.max_tokens, 64_000)
    assert.deepEqual(sentBodies[2]?.thinking, { type: 'enabled', budget_tokens: 16_384 })
    assert.equal(sentBodies[2]?.output_config, undefined)

    // 4. Disabled thinking + explicit max_tokens override (compaction/title): omits thinking & output_config.
    await drainReq(provider, {
      model: 'claude-opus-5-5',
      system: 'Summarize',
      messages: [{ role: 'user', content: 'Summary' }],
      max_tokens: 4096,
      thinking: { type: 'disabled' },
      tools: [],
    })
    assert.equal(sentBodies[3]?.max_tokens, 4096)
    assert.equal(sentBodies[3]?.thinking, undefined)
    assert.equal(sentBodies[3]?.output_config, undefined)

    // 5. Third-party toggle-only Messages provider: sends plain enabled without budget_tokens, caps runaway 524k output to 128k.
    const thirdParty = createAnthropicProvider({
      id: 'minimax',
      label: 'MiniMax',
      baseUrl: 'https://api.minimax.io/anthropic/v1',
      fetch: fetchFn,
      getApiKey: () => 'key',
      models: [toggleOnlySpec],
    })
    await drainReq(thirdParty, {
      model: 'MiniMax-M3',
      system: 'Help',
      messages: [{ role: 'user', content: 'Hi' }],
      thinking: { type: 'enabled' },
      tools: [],
    })
    assert.equal(sentBodies[4]?.max_tokens, 128_000)
    assert.deepEqual(sentBodies[4]?.thinking, { type: 'enabled' })
    assert.equal(sentBodies[4]?.output_config, undefined)
  })
})

describe('OpenAICompatProvider', () => {
  it('translates canonical requests and streams reasoning, text, tool calls, and cached usage', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenBody: Record<string, unknown> = {}

    const fetchFn: HttpFetch = async (input, init) => {
      seenUrl = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenAuth = headers.Authorization ?? ''
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return sseResponse([
        `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'gpt-4.1', choices: [{ delta: { reasoning_content: 'Let me check.' } }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'gpt-4.1', choices: [{ delta: { content: 'Checking now.' } }] })}\n\n`,
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          model: 'gpt-4.1',
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_abc',
                    function: { name: 'web_search', arguments: '{"q":' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          model: 'gpt-4.1',
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"news"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          model: 'gpt-4.1',
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 400 },
          },
        })}\n\n`,
        'data: [DONE]\n\n',
      ])
    }

    const provider = createOpenAICompatProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: fetchFn,
      getApiKey: () => 'sk-proj-test',
      models: [OPENAI_SPEC],
    })

    const request: CreateMessageRequest = {
      model: 'gpt-4.1',
      system: 'System rules',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c0', name: 'web_search', input: { q: 'hi' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'c0', content: 'result text' }],
        },
      ],
      tools: [{ name: 'web_search', description: 'Search', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
    }

    const events: MessageStreamEvent[] = []
    for await (const ev of provider.streamMessage(request, new AbortController().signal)) {
      events.push(ev)
    }

    assert.equal(seenUrl, 'https://api.openai.com/v1/chat/completions')
    assert.equal(seenAuth, 'Bearer sk-proj-test')
    const wireMsgs = seenBody.messages as { role: string; content: unknown }[]
    assert.equal(wireMsgs[0]?.role, 'system')
    assert.equal(wireMsgs[1]?.role, 'user')
    assert.equal(wireMsgs[2]?.role, 'assistant')
    assert.equal(wireMsgs[3]?.role, 'tool')

    let transcript = emptyTranscript()
    for (const ev of events) {
      transcript = applyEvent(transcript, ev, 0)
    }
    assert.equal(transcript.stopReason, 'tool_use')
    assert.equal(transcript.blocks.length, 3)
    assert.deepEqual(transcript.blocks[0], {
      type: 'thinking',
      thinking: 'Let me check.',
      startedAt: 0,
      endedAt: 0,
    })
    assert.deepEqual(transcript.blocks[1], { type: 'text', text: 'Checking now.' })
    assert.equal(transcript.blocks[2]?.type, 'tool_use')
    if (transcript.blocks[2]?.type === 'tool_use') {
      assert.equal(transcript.blocks[2].id, 'call_abc')
      assert.equal(transcript.blocks[2].name, 'web_search')
      assert.deepEqual(transcript.blocks[2].input, { q: 'news' })
    }
    const deltaEv = events.find((e) => e.type === 'message_delta')
    assert.equal(deltaEv?.type, 'message_delta')
    if (deltaEv?.type === 'message_delta') {
      assert.equal(deltaEv.usage?.input_tokens, 600)
      assert.equal(deltaEv.usage?.cache_read_input_tokens, 400)
      assert.equal(deltaEv.usage?.output_tokens, 50)
    }
  })

  it('supports keyless local endpoints when allowEmptyKey is true', () => {
    const ollama = createOpenAICompatProvider({
      id: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://localhost:11434/v1',
      fetch: async () => new Response(''),
      getApiKey: () => null,
      models: [],
      allowEmptyKey: true,
    })
    assert.equal(ollama.isConfigured(), true)
  })

  it('handles OpenAI max_completion_tokens, developer role, none-vs-omit reasoning_effort, clamping, and inline PDFs', async () => {
    const sentBodies: Record<string, unknown>[] = []
    const fetchFn: HttpFetch = async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return sseResponse([
        `data: ${JSON.stringify({ id: 'c1', model: 'gpt-5.4', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ])
    }

    const gpt54: ModelSpec = {
      id: 'gpt-5.4',
      provider: 'openai',
      label: 'GPT-5.4',
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: false,
      },
      reasoningLevels: [
        { kind: 'off', wire: 'none' },
        { kind: 'effort', value: 'low' },
        { kind: 'effort', value: 'medium' },
        { kind: 'effort', value: 'high' },
        { kind: 'effort', value: 'xhigh' },
      ],
    }

    const alwaysReasonOpenAI: ModelSpec = {
      ...gpt54,
      id: 'gpt-6.2-sol',
      reasoningLevels: [
        { kind: 'effort', value: 'low' },
        { kind: 'effort', value: 'high' },
      ],
    }

    const provider = createOpenAICompatProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: fetchFn,
      getApiKey: () => 'sk-proj-test',
      models: [gpt54, alwaysReasonOpenAI],
    })

    const drain = async (req: CreateMessageRequest) => {
      for await (const ev of provider.streamMessage(req, new AbortController().signal)) {
        if (ev.type === 'message_stop') {
          return
        }
      }
    }

    // 1. Reasoning disabled on model with wire:'none' sends reasoning_effort:'none', uses max_completion_tokens, developer role, and inline PDF file part.
    await drain({
      model: 'gpt-5.4',
      system: 'Be crisp',
      max_tokens: 2048,
      thinking: { type: 'disabled' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read PDF' },
            {
              type: 'document',
              source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' },
            },
          ],
        },
        // Empty thinking-only assistant block should be omitted, never serialized as { role: 'assistant', content: null }.
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'internal' }] },
      ],
      tools: [],
    })

    assert.equal(sentBodies[0]?.max_tokens, undefined)
    assert.equal(sentBodies[0]?.max_completion_tokens, 2048)
    assert.equal(sentBodies[0]?.reasoning_effort, 'none')
    const msgs0 = sentBodies[0]?.messages as { role: string; content: unknown }[]
    assert.equal(msgs0.length, 2, 'empty thinking-only assistant message must be dropped')
    assert.equal(msgs0[0]?.role, 'developer')
    assert.deepEqual(msgs0[1]?.content, [
      { type: 'text', text: 'Read PDF' },
      {
        type: 'file',
        file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' },
      },
    ])

    // 2. Always-reasoning model with thinking: disabled must NOT send reasoning_effort:'none', and effort clamping clamps 'max' -> 'high'.
    await drain({
      model: 'gpt-6.2-sol',
      system: 'Be crisp',
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
    })
    assert.equal(sentBodies[1]?.reasoning_effort, undefined)
    assert.equal(sentBodies[1]?.max_completion_tokens, undefined)

    await drain({
      model: 'gpt-6.2-sol',
      system: 'Be crisp',
      thinking: { type: 'enabled', effort: 'max', budget_tokens: 4096 },
      messages: [{ role: 'user', content: 'Solve' }],
      tools: [],
    })
    assert.equal(sentBodies[2]?.reasoning_effort, 'high')
  })

  it('handles OpenRouter reasoning object, reasoning_details stream, Google budget/parallel calls, Mistral stream_options, and compat reasoning_content replay', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let nextChunks: string[] = []
    const fetchFn: HttpFetch = async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return sseResponse(nextChunks)
    }

    // 1. OpenRouter: effort wins over budget_tokens, budget-only uses reasoning.max_tokens, disabled uses reasoning.enabled:false, streams reasoning_details.
    const orEffort: ModelSpec = {
      id: 'anthropic/claude-opus-5.5',
      provider: 'openrouter',
      label: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: false,
      },
      reasoningLevels: [
        { kind: 'off', wire: 'toggle' },
        { kind: 'effort', value: 'low' },
        { kind: 'effort', value: 'high' },
      ],
    }
    const orBudget: ModelSpec = {
      ...orEffort,
      id: 'anthropic/claude-haiku-4.5',
      reasoningLevels: [
        { kind: 'off', wire: 'toggle' },
        { kind: 'budget', tokens: 8192 },
      ],
    }
    const openrouter = createOpenAICompatProvider({
      id: 'openrouter',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      fetch: fetchFn,
      getApiKey: () => 'sk-or-test',
      models: [orEffort, orBudget],
    })

    nextChunks = [
      `data: ${JSON.stringify({
        id: 'or-1',
        model: 'anthropic/claude-opus-5.5',
        choices: [
          {
            delta: {
              reasoning_details: [
                { type: 'reasoning.summary', summary: 'Planned step 1. ' },
                { type: 'reasoning.text', text: 'Checking details.' },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ id: 'or-1', model: 'anthropic/claude-opus-5.5', choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]
    let orTranscript = emptyTranscript()
    for await (const ev of openrouter.streamMessage(
      {
        model: 'anthropic/claude-opus-5.5',
        system: 'Sys',
        thinking: { type: 'enabled', effort: 'high', budget_tokens: 4096 },
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      orTranscript = applyEvent(orTranscript, ev, 0)
    }
    assert.deepEqual(sentBodies[0]?.reasoning, { effort: 'high' })
    assert.equal(sentBodies[0]?.reasoning_effort, undefined)
    assert.equal(sentBodies[0]?.max_tokens, undefined)
    assert.deepEqual(orTranscript.blocks[0], {
      type: 'thinking',
      thinking: 'Planned step 1. Checking details.',
      startedAt: 0,
      endedAt: 0,
    })

    // OpenRouter budget-only & disabled
    nextChunks = [
      `data: ${JSON.stringify({ id: 'or-2', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]
    for await (const ev of openrouter.streamMessage(
      {
        model: 'anthropic/claude-haiku-4.5',
        system: 'Sys',
        thinking: { type: 'enabled', budget_tokens: 8192 },
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      void ev
    }
    assert.deepEqual(sentBodies[1]?.reasoning, { max_tokens: 8192 })

    for await (const ev of openrouter.streamMessage(
      {
        model: 'anthropic/claude-opus-5.5',
        system: 'Sys',
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      void ev
    }
    assert.deepEqual(sentBodies[2]?.reasoning, { enabled: false })

    // 2. Google OpenAI-compat: budget model uses extra_body.google.thinking_config, parallel tool calls without index keep separate blocks, delayed function.name preserved.
    const geminiBudget: ModelSpec = {
      id: 'gemini-2.5-flash-lite',
      provider: 'google',
      label: 'Gemini 2.5 Flash Lite',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: false,
      },
      reasoningLevels: [
        { kind: 'off', wire: 'toggle' },
        { kind: 'budget', tokens: 2048 },
        { kind: 'budget', tokens: 8192 },
      ],
    }
    const google = createOpenAICompatProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      fetch: fetchFn,
      getApiKey: () => 'AIza-test',
      models: [geminiBudget],
    })
    nextChunks = [
      // Parallel tool calls with NO index and delayed function.name on call 1!
      `data: ${JSON.stringify({
        id: 'g-1',
        choices: [{ delta: { tool_calls: [{ id: 'tc_1', function: {} }] } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'g-1',
        choices: [
          {
            delta: {
              tool_calls: [{ id: 'tc_1', function: { name: 'search', arguments: '{"q":"a"}' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'g-1',
        choices: [
          {
            delta: {
              tool_calls: [{ id: 'tc_2', function: { name: 'read', arguments: '{"p":"b"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\n`,
      'data: [DONE]\n\n',
    ]
    let gTranscript = emptyTranscript()
    for await (const ev of google.streamMessage(
      {
        model: 'gemini-2.5-flash-lite',
        system: 'Sys',
        thinking: { type: 'enabled', budget_tokens: 8192 },
        messages: [{ role: 'user', content: 'Run both' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      gTranscript = applyEvent(gTranscript, ev, 0)
    }
    assert.deepEqual(sentBodies[3]?.extra_body, {
      google: { thinking_config: { thinking_budget: 8192, include_thoughts: true } },
    })
    assert.equal(gTranscript.blocks.length, 2)
    assert.deepEqual(gTranscript.blocks[0], {
      type: 'tool_use',
      id: 'tc_1',
      name: 'search',
      input: { q: 'a' },
    })
    assert.deepEqual(gTranscript.blocks[1], {
      type: 'tool_use',
      id: 'tc_2',
      name: 'read',
      input: { p: 'b' },
    })

    // 3. Mistral omits stream_options; Together replays reasoning_content on assistant tool_calls messages.
    const mistral = createOpenAICompatProvider({
      id: 'mistral',
      label: 'Mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      fetch: fetchFn,
      getApiKey: () => 'key',
      models: [],
    })
    nextChunks = [
      `data: ${JSON.stringify({ id: 'm-1', choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]
    for await (const ev of mistral.streamMessage(
      {
        model: 'mistral-large-4',
        system: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      void ev
    }
    assert.equal(sentBodies[4]?.stream_options, undefined)

    const together = createOpenAICompatProvider({
      id: 'togetherai',
      label: 'Together AI',
      baseUrl: 'https://api.together.xyz/v1',
      fetch: fetchFn,
      getApiKey: () => 'key',
      models: [],
    })
    for await (const ev of together.streamMessage(
      {
        model: 'deepseek-ai/DeepSeek-V4.1-Flash',
        system: 'Sys',
        messages: [
          { role: 'user', content: 'Calc' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Need python.' },
              { type: 'tool_use', id: 'c1', name: 'python', input: { code: '1+1' } },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '2' }] },
        ],
        tools: [],
      },
      new AbortController().signal
    )) {
      void ev
    }
    const togetherMsgs = sentBodies[5]?.messages as { role: string; reasoning_content?: string }[]
    assert.equal(togetherMsgs[2]?.role, 'assistant')
    assert.equal(togetherMsgs[2]?.reasoning_content, 'Need python.')
  })

  it('throws ApiError("interrupted") on dropped streams and ApiError("protocol") on non-SSE HTTP 200 JSON errors', async () => {
    const dropped = createOpenAICompatProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({ id: 'd-1', choices: [{ delta: { content: 'Halfway' } }] })}\n\n`,
        ]),
      getApiKey: () => 'sk-test',
      models: [OPENAI_SPEC],
    })
    await assert.rejects(
      async () => {
        for await (const ev of dropped.streamMessage(
          { model: 'gpt-4.1', system: '', messages: [{ role: 'user', content: 'Hi' }], tools: [] },
          new AbortController().signal
        )) {
          void ev
        }
      },
      (err: unknown) =>
        err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'interrupted'
    )

    const jsonError200 = createOpenAICompatProvider({
      id: 'openrouter',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: 'Upstream gateway timeout' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      getApiKey: () => 'sk-or-test',
      models: [],
    })
    await assert.rejects(
      async () => {
        for await (const ev of jsonError200.streamMessage(
          { model: 'foo', system: '', messages: [{ role: 'user', content: 'Hi' }], tools: [] },
          new AbortController().signal
        )) {
          void ev
        }
      },
      (err: unknown) =>
        err instanceof Error &&
        'kind' in err &&
        (err as { kind: string }).kind === 'protocol' &&
        /Upstream gateway timeout/.test(err.message)
    )
  })

  it('produces the exact same transcript regardless of random SSE byte chunk boundaries', async () => {
    const ssePayload = [
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [{ delta: { reasoning_content: 'Step 1 — checking… ' } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [{ delta: { reasoning_content: 'done.' } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [{ delta: { content: 'Running two tools 🚀' } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'search', arguments: '{"q":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', function: {} }] } }] })}\n\n`,
      `data: ${JSON.stringify({
        id: 'inv-1',
        model: 'gpt-5.4',
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '"rust"}' } },
                { index: 1, function: { name: 'read', arguments: '{"path":"a.md"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ id: 'inv-1', model: 'gpt-5.4', choices: [], usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`,
      'data: [DONE]\n\n',
    ].join('')
    const bytes = new TextEncoder().encode(ssePayload)

    const runWithCuts = async (cuts: readonly number[]) => {
      const provider = createOpenAICompatProvider({
        id: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              let offset = 0
              for (const cut of cuts) {
                if (cut > offset && cut < bytes.length) {
                  controller.enqueue(bytes.subarray(offset, cut))
                  offset = cut
                }
              }
              if (offset < bytes.length) {
                controller.enqueue(bytes.subarray(offset))
              }
              controller.close()
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
        },
        getApiKey: () => 'sk-test',
        models: [OPENAI_SPEC],
      })
      let transcript = emptyTranscript()
      for await (const ev of provider.streamMessage(
        { model: 'gpt-4.1', system: '', messages: [{ role: 'user', content: 'Go' }], tools: [] },
        new AbortController().signal
      )) {
        transcript = applyEvent(transcript, ev, 0)
      }
      return transcript
    }

    const baseline = await runWithCuts([])
    assert.equal(baseline.stopReason, 'tool_use')
    assert.equal(baseline.blocks.length, 4)

    let state = 0x51a7_900d
    const nextRand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x1_0000_0000
    }
    for (let trial = 0; trial < 20; trial++) {
      const cuts: number[] = []
      for (let pos = 1; pos < bytes.length; pos++) {
        if (nextRand() < 0.08) {
          cuts.push(pos)
        }
      }
      const reduced = await runWithCuts(cuts)
      assert.deepEqual(reduced, baseline, `mismatch on Chat Completions SSE split trial ${trial}`)
    }
  })
})

describe('OpenAIResponsesProvider', () => {
  const GPT54_SPEC: ModelSpec = {
    id: 'gpt-5.4',
    provider: 'openai',
    label: 'GPT-5.4',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    capabilities: {
      thinking: true,
      vision: true,
      documents: true,
      tools: true,
      promptCaching: true,
      deferredTools: false,
    },
    reasoningLevels: [
      { kind: 'off', wire: 'none' },
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'medium' },
      { kind: 'effort', value: 'high' },
      { kind: 'effort', value: 'xhigh' },
    ],
  }

  const O3_PRO_SPEC: ModelSpec = {
    id: 'o3-pro',
    provider: 'openai',
    label: 'o3-pro',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    capabilities: {
      thinking: true,
      vision: true,
      documents: true,
      tools: true,
      promptCaching: true,
      deferredTools: false,
    },
    reasoningLevels: [
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'medium' },
      { kind: 'effort', value: 'high' },
    ],
  }

  const sseEvent = (type: string, payload: Record<string, unknown>): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`

  const drainEvents = async (stream: AsyncIterable<MessageStreamEvent>): Promise<number> => {
    let count = 0
    for await (const ev of stream) {
      if (ev.type) {
        count += 1
      }
    }
    return count
  }

  it('serializes Responses requests, separates item.id vs call_id, stitches multi-part summaries, captures encrypted reasoning, and replays it statelessly', async () => {
    const seenUrls: string[] = []
    const seenBodies: Record<string, unknown>[] = []

    const provider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1/',
      fetch: async (input, init) => {
        seenUrls.push(String(input))
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)

        if (seenBodies.length === 1) {
          return sseResponse([
            sseEvent('response.created', {
              response: { id: 'resp_1', model: 'gpt-5.4', status: 'in_progress' },
            }),
            sseEvent('response.output_item.added', {
              output_index: 0,
              item: { id: 'rs_1', type: 'reasoning', summary: [] },
            }),
            sseEvent('response.reasoning_summary_text.delta', {
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 0,
              delta: 'First check the file.',
            }),
            sseEvent('response.reasoning_summary_text.done', {
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 0,
              text: 'First check the file.',
            }),
            sseEvent('response.reasoning_summary_text.delta', {
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 1,
              delta: 'Then fetch weather.',
            }),
            sseEvent('response.output_item.done', {
              output_index: 0,
              item: {
                id: 'rs_1',
                type: 'reasoning',
                summary: [
                  { type: 'summary_text', text: 'First check the file.' },
                  { type: 'summary_text', text: 'Then fetch weather.' },
                ],
                encrypted_content: 'gAAAAAB_enc_payload_1',
              },
            }),
            sseEvent('response.output_item.added', {
              output_index: 1,
              item: {
                id: 'fc_item_1',
                type: 'function_call',
                call_id: 'call_real_1',
                name: 'get_weather',
                arguments: '',
              },
            }),
            sseEvent('response.function_call_arguments.delta', {
              item_id: 'fc_item_1',
              output_index: 1,
              delta: '{"city":',
            }),
            sseEvent('response.function_call_arguments.delta', {
              item_id: 'fc_item_1',
              output_index: 1,
              delta: '"NYC"}',
            }),
            sseEvent('response.function_call_arguments.done', {
              item_id: 'fc_item_1',
              output_index: 1,
              arguments: '{"city":"NYC"}',
            }),
            sseEvent('response.output_item.done', {
              output_index: 1,
              item: {
                id: 'fc_item_1',
                type: 'function_call',
                call_id: 'call_real_1',
                name: 'get_weather',
                arguments: '{"city":"NYC"}',
              },
            }),
            sseEvent('response.output_item.added', {
              output_index: 2,
              item: {
                id: 'fc_item_2',
                type: 'function_call',
                call_id: 'call_real_2',
                name: 'get_time',
                arguments: '',
              },
            }),
            sseEvent('response.function_call_arguments.delta', {
              item_id: 'fc_item_2',
              output_index: 2,
              delta: '{"tz":"UTC"}',
            }),
            sseEvent('response.output_item.done', {
              output_index: 2,
              item: {
                id: 'fc_item_2',
                type: 'function_call',
                call_id: 'call_real_2',
                name: 'get_time',
                arguments: '{"tz":"UTC"}',
              },
            }),
            sseEvent('response.completed', {
              response: {
                id: 'resp_1',
                model: 'gpt-5.4',
                status: 'completed',
                usage: {
                  input_tokens: 1000,
                  output_tokens: 120,
                  input_tokens_details: { cached_tokens: 250 },
                },
              },
            }),
          ])
        }

        return sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_2', model: 'gpt-5.4', status: 'in_progress' },
          }),
          sseEvent('response.output_item.added', {
            output_index: 0,
            item: { id: 'msg_2', type: 'message', role: 'assistant', content: [] },
          }),
          sseEvent('response.output_text.delta', {
            item_id: 'msg_2',
            output_index: 0,
            content_index: 0,
            delta: 'Sunny in NYC.',
          }),
          sseEvent('response.output_text.done', {
            item_id: 'msg_2',
            output_index: 0,
            content_index: 0,
            text: 'Sunny in NYC.',
          }),
          sseEvent('response.output_item.done', {
            output_index: 0,
            item: {
              id: 'msg_2',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Sunny in NYC.' }],
            },
          }),
          sseEvent('response.completed', {
            response: {
              id: 'resp_2',
              model: 'gpt-5.4',
              status: 'completed',
              usage: { input_tokens: 400, output_tokens: 12 },
            },
          }),
        ])
      },
      getApiKey: () => 'sk-proj-test',
      models: [GPT54_SPEC],
    })

    // Turn 1: PDF + image + tools + effort reasoning
    let turn1 = emptyTranscript()
    for await (const ev of provider.streamMessage(
      {
        model: 'gpt-5.4',
        system: 'Be concise.',
        thinking: { type: 'enabled', effort: 'high' },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Check weather and inspect attachments' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
              },
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
              },
            ],
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Fetch weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
        tool_choice: { type: 'tool', name: 'get_weather' },
      },
      new AbortController().signal
    )) {
      turn1 = applyEvent(turn1, ev, 100)
    }

    assert.equal(seenUrls[0], 'https://api.openai.com/v1/responses')
    const req1 = seenBodies[0]
    assert.ok(req1)
    assert.equal(req1.instructions, 'Be concise.')
    assert.equal(req1.store, false)
    assert.deepEqual(req1.include, ['reasoning.encrypted_content'])
    assert.deepEqual(req1.reasoning, { effort: 'high', summary: 'auto' })
    assert.equal('max_output_tokens' in req1, false)
    assert.deepEqual(req1.tools, [
      {
        type: 'function',
        name: 'get_weather',
        description: 'Fetch weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    ])
    assert.deepEqual(req1.tool_choice, { type: 'function', name: 'get_weather' })
    assert.deepEqual(req1.input, [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Check weather and inspect attachments' },
          { type: 'input_image', image_url: 'data:image/png;base64,iVBORw==' },
          {
            type: 'input_file',
            filename: 'document.pdf',
            file_data: 'data:application/pdf;base64,JVBERi0=',
          },
        ],
      },
    ])

    // Verify reduced turn 1 transcript
    assert.equal(turn1.stopReason, 'tool_use')
    assert.deepEqual(turn1.usage, {
      input_tokens: 750,
      cache_read_input_tokens: 250,
      cache_creation_input_tokens: 0,
      output_tokens: 120,
    })
    assert.equal(turn1.blocks.length, 3)
    const thinking = turn1.blocks[0]
    assert.ok(thinking && thinking.type === 'thinking')
    assert.equal(thinking.thinking, 'First check the file.\n\nThen fetch weather.')
    assert.equal(thinking.signature, 'oai-rs:gAAAAAB_enc_payload_1')
    const call1 = turn1.blocks[1]
    const call2 = turn1.blocks[2]
    assert.ok(call1 && call1.type === 'tool_use')
    assert.ok(call2 && call2.type === 'tool_use')
    assert.equal(call1.id, 'call_real_1')
    assert.deepEqual(call1.input, { city: 'NYC' })
    assert.equal(call2.id, 'call_real_2')
    assert.deepEqual(call2.input, { tz: 'UTC' })

    // Turn 2: replay assistant reasoning + tool calls + tool results + explicit small max_tokens (< 16 clamped to 16)
    let turn2 = emptyTranscript()
    for await (const ev of provider.streamMessage(
      {
        model: 'gpt-5.4',
        system: 'Be concise.',
        max_tokens: 8,
        thinking: { type: 'enabled', effort: 'high' },
        messages: [
          { role: 'user', content: 'Check weather' },
          {
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                thinking: thinking.thinking,
                signature: thinking.signature,
              },
              { type: 'thinking', thinking: 'Foreign Anthropic thought', signature: 'EqoBCg==' },
              { type: 'text', text: 'Checking now.' },
              { type: 'tool_use', id: 'call_real_1', name: 'get_weather', input: { city: 'NYC' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_real_1', content: '72F sunny' }],
          },
        ],
        tools: [],
      },
      new AbortController().signal
    )) {
      turn2 = applyEvent(turn2, ev, 200)
    }

    const req2 = seenBodies[1]
    assert.ok(req2)
    assert.equal(req2.max_output_tokens, 16)
    assert.deepEqual(req2.input, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Check weather' }],
      },
      {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'First check the file.\n\nThen fetch weather.' }],
        encrypted_content: 'gAAAAAB_enc_payload_1',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Checking now.' }],
      },
      {
        type: 'function_call',
        call_id: 'call_real_1',
        name: 'get_weather',
        arguments: '{"city":"NYC"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_real_1',
        output: '72F sunny',
      },
    ])
    assert.equal(turn2.stopReason, 'end_turn')
    assert.deepEqual(turn2.blocks, [{ type: 'text', text: 'Sunny in NYC.' }])
  })

  it('handles reasoning off vs always-reasoning models, effort precedence, and unverified-org summary 400 fallback', async () => {
    const bodies: Record<string, unknown>[] = []
    let failFirstSummary = true

    const provider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        bodies.push(body)
        const reasoning = body.reasoning as { summary?: string } | undefined
        if (failFirstSummary && reasoning?.summary === 'auto') {
          failFirstSummary = false
          return new Response(
            JSON.stringify({
              error: {
                message: 'Your organization must be verified to generate reasoning summaries.',
                type: 'invalid_request_error',
                param: 'reasoning.summary',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_ok', model: String(body.model), status: 'in_progress' },
          }),
          sseEvent('response.output_text.delta', {
            output_index: 0,
            content_index: 0,
            delta: 'ok',
          }),
          sseEvent('response.completed', {
            response: { id: 'resp_ok', model: String(body.model), status: 'completed' },
          }),
        ])
      },
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC, O3_PRO_SPEC],
    })

    // 1) gpt-5.4 disabled -> effort:'none', no summary, no include
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gpt-5.4',
          system: '',
          thinking: { type: 'disabled' },
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(bodies[0]?.reasoning, { effort: 'none' })
    assert.equal('include' in (bodies[0] ?? {}), false)

    // 2) o3-pro always-reasoning disabled -> omits reasoning completely
    await drainEvents(
      provider.streamMessage(
        {
          model: 'o3-pro',
          system: '',
          thinking: { type: 'disabled' },
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal('reasoning' in (bodies[1] ?? {}), false)
    assert.equal('include' in (bodies[1] ?? {}), false)

    // 3) o3-pro enabled with effort:'max' + stray budget_tokens -> clamps to 'high', drops budget,
    // hits unverified-org 400 on summary:'auto', retries once without summary, and remembers it
    await drainEvents(
      provider.streamMessage(
        {
          model: 'o3-pro',
          system: '',
          thinking: { type: 'enabled', effort: 'max', budget_tokens: 16_000 },
          messages: [{ role: 'user', content: 'solve' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(bodies[2]?.reasoning, { effort: 'high', summary: 'auto' })
    assert.deepEqual(bodies[3]?.reasoning, { effort: 'high' })
    assert.deepEqual(bodies[3]?.include, ['reasoning.encrypted_content'])

    // 4) Subsequent call on the same instance omits summary immediately without a failed roundtrip
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gpt-5.4',
          system: '',
          thinking: { type: 'enabled', effort: 'medium' },
          messages: [{ role: 'user', content: 'next' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(bodies.length, 5)
    assert.deepEqual(bodies[4]?.reasoning, { effort: 'medium' })
  })

  it('maps response.incomplete, response.failed error codes, dropped streams, non-SSE 200s, and isolates signatures across providers', async () => {
    // response.incomplete -> max_tokens
    const incompleteProvider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_inc', model: 'gpt-5.4', status: 'in_progress' },
          }),
          sseEvent('response.output_item.added', {
            output_index: 0,
            item: {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_trunc',
              name: 'write_file',
              arguments: '',
            },
          }),
          sseEvent('response.function_call_arguments.delta', {
            item_id: 'fc_1',
            output_index: 0,
            delta: '{"path":"a.txt","content":"hel',
          }),
          sseEvent('response.incomplete', {
            response: {
              id: 'resp_inc',
              model: 'gpt-5.4',
              status: 'incomplete',
              incomplete_details: { reason: 'max_output_tokens' },
            },
          }),
        ]),
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
    })
    let incTranscript = emptyTranscript()
    for await (const ev of incompleteProvider.streamMessage(
      { model: 'gpt-5.4', system: '', messages: [{ role: 'user', content: 'write' }], tools: [] },
      new AbortController().signal
    )) {
      incTranscript = applyEvent(incTranscript, ev, 0)
    }
    assert.equal(incTranscript.stopReason, 'max_tokens')

    // response.failed -> mapped conditions
    for (const [code, message, expectedCondition, expectedRetryable] of [
      [
        'context_length_exceeded',
        'Your input exceeds the context window of this model.',
        'contextOverflow',
        false,
      ],
      ['rate_limit_exceeded', 'Rate limit reached', 'rateLimited', true],
      ['server_error', 'Upstream error', 'serverBusy', true],
      ['insufficient_quota', 'Quota exhausted', 'insufficientBalance', false],
    ] as const) {
      const failedProvider = createOpenAIResponsesProvider({
        id: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        fetch: async () =>
          sseResponse([
            sseEvent('response.created', {
              response: { id: 'resp_f', model: 'gpt-5.4', status: 'in_progress' },
            }),
            sseEvent('response.failed', {
              response: {
                id: 'resp_f',
                model: 'gpt-5.4',
                status: 'failed',
                error: { code, message },
              },
            }),
          ]),
        getApiKey: () => 'sk-test',
        models: [GPT54_SPEC],
      })
      await assert.rejects(
        async () => {
          await drainEvents(
            failedProvider.streamMessage(
              {
                model: 'gpt-5.4',
                system: '',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
              },
              new AbortController().signal
            )
          )
        },
        (err: unknown) =>
          classifyApiError(err) === expectedCondition &&
          isRetryableApiError(err) === expectedRetryable
      )
    }

    // Dropped stream before terminal event -> interrupted
    const droppedProvider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_drop', model: 'gpt-5.4', status: 'in_progress' },
          }),
          sseEvent('response.output_text.delta', { output_index: 0, delta: 'Partial' }),
        ]),
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
    })
    await assert.rejects(
      async () => {
        await drainEvents(
          droppedProvider.streamMessage(
            {
              model: 'gpt-5.4',
              system: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
            },
            new AbortController().signal
          )
        )
      },
      (err: unknown) =>
        typeof err === 'object' && err !== null && (err as { kind?: string }).kind === 'interrupted'
    )

    // Non-SSE HTTP 200 JSON -> protocol error
    const json200Provider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: 'Gateway rejected request' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
    })
    await assert.rejects(
      async () => {
        await drainEvents(
          json200Provider.streamMessage(
            {
              model: 'gpt-5.4',
              system: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
            },
            new AbortController().signal
          )
        )
      },
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { kind?: string }).kind === 'protocol' &&
        (err as { message?: string }).message === 'Gateway rejected request'
    )

    // Cross-provider isolation: Anthropic must drop oai-rs: thinking blocks when user switches models
    let anthropicBody: Record<string, unknown> = {}
    const anthropic = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      fetch: async (_input, init) => {
        anthropicBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          'data: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-5"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ])
      },
      getApiKey: () => 'sk-ant-test',
      models: [ANTHROPIC_SPEC],
    })
    await drainEvents(
      anthropic.streamMessage(
        {
          model: 'claude-sonnet-4-5',
          system: '',
          messages: [
            { role: 'user', content: 'hi' },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'From OpenAI', signature: 'oai-rs:gAAAAAB_blob' },
                { type: 'thinking', thinking: 'From DeepSeek empty', signature: '' },
                { type: 'thinking', thinking: 'From DeepSeek blank', signature: '   ' },
                { type: 'thinking', thinking: 'From DeepSeek tagged', signature: 'ds-sig:ds_tok' },
                { type: 'thinking', thinking: 'From Claude', signature: 'EqoBCg==' },
                { type: 'text', text: 'Done' },
              ],
            },
            { role: 'user', content: 'thinking-only turn next' },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'Only DeepSeek', signature: 'ds-sig:only_ds' },
                { type: 'thinking', thinking: 'Only empty', signature: '' },
              ],
            },
            { role: 'user', content: 'follow up' },
          ],
          tools: [],
        },
        new AbortController().signal
      )
    )
    const anthMessages = anthropicBody.messages as {
      role: string
      content: string | { type: string; signature?: string }[]
    }[]
    // The thinking-only assistant turn whose blocks were all filtered must be omitted (never content: []).
    assert.equal(anthMessages.length, 4)
    const firstAssistantContent = anthMessages[1]?.content
    assert.ok(Array.isArray(firstAssistantContent))
    assert.deepEqual(
      firstAssistantContent.map((b) => [b.type, b.signature]),
      [
        ['thinking', 'EqoBCg=='],
        ['text', undefined],
      ]
    )
    assert.equal(anthMessages[2]?.role, 'user')
    assert.equal(anthMessages[3]?.role, 'user')
  })

  it('captures trailing encrypted_content on response.incomplete, defers call_id binding until output_item.done, and propagates summaryUnsupported callbacks', async () => {
    // 1. response.incomplete with an announced-but-unfinalized reasoning item carrying encrypted_content
    const incReasoningProvider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_inc_rs', model: 'gpt-5.4', status: 'in_progress' },
          }),
          sseEvent('response.output_item.added', {
            output_index: 0,
            item: { id: 'rs_inc', type: 'reasoning', summary: [] },
          }),
          sseEvent('response.reasoning_summary_text.delta', {
            item_id: 'rs_inc',
            output_index: 0,
            summary_index: 0,
            delta: 'Partial thought',
          }),
          sseEvent('response.incomplete', {
            response: {
              id: 'resp_inc_rs',
              model: 'gpt-5.4',
              status: 'incomplete',
              incomplete_details: { reason: 'max_output_tokens' },
              output: [
                {
                  id: 'rs_inc',
                  type: 'reasoning',
                  summary: [{ type: 'summary_text', text: 'Partial thought' }],
                  encrypted_content: 'enc_on_incomplete',
                },
              ],
            },
          }),
        ]),
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
    })
    let incRsTranscript = emptyTranscript()
    for await (const ev of incReasoningProvider.streamMessage(
      { model: 'gpt-5.4', system: '', messages: [{ role: 'user', content: 'think' }], tools: [] },
      new AbortController().signal
    )) {
      incRsTranscript = applyEvent(incRsTranscript, ev, 0)
    }
    assert.equal(incRsTranscript.stopReason, 'max_tokens')
    assert.equal(incRsTranscript.blocks.length, 1)
    assert.equal(incRsTranscript.blocks[0]?.type, 'thinking')
    if (incRsTranscript.blocks[0]?.type === 'thinking') {
      assert.equal(incRsTranscript.blocks[0].thinking, 'Partial thought')
      assert.equal(incRsTranscript.blocks[0].signature, 'oai-rs:enc_on_incomplete')
    }

    // 2. Proxy omits call_id on output_item.added and supplies call_id only on output_item.done
    const deferredCallIdProvider = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async () =>
        sseResponse([
          sseEvent('response.created', {
            response: { id: 'resp_late_call', model: 'gpt-5.4', status: 'in_progress' },
          }),
          sseEvent('response.output_item.added', {
            output_index: 0,
            item: { id: 'fc_item_1', type: 'function_call', name: 'search', arguments: '' },
          }),
          sseEvent('response.function_call_arguments.delta', {
            item_id: 'fc_item_1',
            output_index: 0,
            delta: '{"q":"hello"}',
          }),
          sseEvent('response.output_item.done', {
            output_index: 0,
            item: {
              id: 'fc_item_1',
              type: 'function_call',
              call_id: 'call_real_99',
              name: 'search',
              arguments: '{"q":"hello"}',
            },
          }),
          sseEvent('response.completed', {
            response: { id: 'resp_late_call', model: 'gpt-5.4', status: 'completed' },
          }),
        ]),
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
    })
    let lateCallTranscript = emptyTranscript()
    for await (const ev of deferredCallIdProvider.streamMessage(
      { model: 'gpt-5.4', system: '', messages: [{ role: 'user', content: 'find' }], tools: [] },
      new AbortController().signal
    )) {
      lateCallTranscript = applyEvent(lateCallTranscript, ev, 0)
    }
    assert.equal(lateCallTranscript.stopReason, 'tool_use')
    assert.deepEqual(lateCallTranscript.blocks, [
      { type: 'tool_use', id: 'call_real_99', name: 'search', input: { q: 'hello' } },
    ])

    // 3. initialSummaryUnsupported / onSummaryUnsupported persists capability across recreated instances
    let unsupportedNotified = 0
    const bodies: Record<string, unknown>[] = []
    const summaryFetch: HttpFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(parsed)
      if ((parsed.reasoning as { summary?: string } | undefined)?.summary) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Your organization must be verified to generate reasoning summaries.',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return sseResponse([
        sseEvent('response.completed', {
          response: { id: 'resp_ok', model: 'gpt-5.4', status: 'completed' },
        }),
      ])
    }

    const firstInstance = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: summaryFetch,
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
      onSummaryUnsupported: () => {
        unsupportedNotified += 1
      },
    })
    await drainEvents(
      firstInstance.streamMessage(
        {
          model: 'gpt-5.4',
          system: '',
          thinking: { type: 'enabled', effort: 'high' },
          messages: [{ role: 'user', content: 'first' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(unsupportedNotified, 1)
    assert.equal(bodies.length, 2)

    const secondInstance = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: summaryFetch,
      getApiKey: () => 'sk-test',
      models: [GPT54_SPEC],
      initialSummaryUnsupported: unsupportedNotified > 0,
    })
    await drainEvents(
      secondInstance.streamMessage(
        {
          model: 'gpt-5.4',
          system: '',
          thinking: { type: 'enabled', effort: 'high' },
          messages: [{ role: 'user', content: 'second' }],
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(bodies.length, 3, 'recreated instance must omit summary without another 400 retry')
    assert.deepEqual(bodies[2]?.reasoning, { effort: 'high' })
  })

  it('produces identical transcripts under arbitrary SSE byte chunk boundaries', async () => {
    const fullPayload = [
      sseEvent('response.created', {
        response: { id: 'resp_fuzz', model: 'gpt-5.4', status: 'in_progress' },
      }),
      sseEvent('response.output_item.added', {
        output_index: 0,
        item: { id: 'rs_f', type: 'reasoning', summary: [] },
      }),
      sseEvent('response.reasoning_summary_text.delta', {
        item_id: 'rs_f',
        output_index: 0,
        summary_index: 0,
        delta: 'Step 1 — analyze.',
      }),
      sseEvent('response.reasoning_summary_text.delta', {
        item_id: 'rs_f',
        output_index: 0,
        summary_index: 1,
        delta: 'Step 2 — act.',
      }),
      sseEvent('response.output_item.done', {
        output_index: 0,
        item: { id: 'rs_f', type: 'reasoning', encrypted_content: 'enc_fuzz_1' },
      }),
      sseEvent('response.output_item.added', {
        output_index: 1,
        item: { id: 'msg_f', type: 'message', role: 'assistant', content: [] },
      }),
      sseEvent('response.output_text.delta', {
        item_id: 'msg_f',
        output_index: 1,
        content_index: 0,
        delta: 'Running tools…',
      }),
      sseEvent('response.output_item.done', {
        output_index: 1,
        item: {
          id: 'msg_f',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Running tools…' }],
        },
      }),
      sseEvent('response.output_item.added', {
        output_index: 2,
        item: {
          id: 'fc_a',
          type: 'function_call',
          call_id: 'call_a',
          name: 'search',
          arguments: '',
        },
      }),
      sseEvent('response.function_call_arguments.delta', {
        item_id: 'fc_a',
        output_index: 2,
        delta: '{"q":"αβγ"}',
      }),
      sseEvent('response.output_item.done', {
        output_index: 2,
        item: {
          id: 'fc_a',
          type: 'function_call',
          call_id: 'call_a',
          name: 'search',
          arguments: '{"q":"αβγ"}',
        },
      }),
      sseEvent('response.output_item.added', {
        output_index: 3,
        item: {
          id: 'fc_b',
          type: 'function_call',
          call_id: 'call_b',
          name: 'fetch',
          arguments: '',
        },
      }),
      sseEvent('response.function_call_arguments.delta', {
        item_id: 'fc_b',
        output_index: 3,
        delta: '{"url":"https://example.com"}',
      }),
      sseEvent('response.output_item.done', {
        output_index: 3,
        item: {
          id: 'fc_b',
          type: 'function_call',
          call_id: 'call_b',
          name: 'fetch',
          arguments: '{"url":"https://example.com"}',
        },
      }),
      sseEvent('response.completed', {
        response: {
          id: 'resp_fuzz',
          model: 'gpt-5.4',
          status: 'completed',
          usage: {
            input_tokens: 500,
            output_tokens: 80,
            input_tokens_details: { cached_tokens: 100 },
          },
        },
      }),
    ].join('')
    const bytes = new TextEncoder().encode(fullPayload)

    const runWithCuts = async (cuts: readonly number[]) => {
      const provider = createOpenAIResponsesProvider({
        id: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              let offset = 0
              for (const cut of cuts) {
                if (cut > offset && cut < bytes.length) {
                  controller.enqueue(bytes.subarray(offset, cut))
                  offset = cut
                }
              }
              if (offset < bytes.length) {
                controller.enqueue(bytes.subarray(offset))
              }
              controller.close()
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
        },
        getApiKey: () => 'sk-test',
        models: [GPT54_SPEC],
      })
      let transcript = emptyTranscript()
      for await (const ev of provider.streamMessage(
        { model: 'gpt-5.4', system: '', messages: [{ role: 'user', content: 'Go' }], tools: [] },
        new AbortController().signal
      )) {
        transcript = applyEvent(transcript, ev, 0)
      }
      return transcript
    }

    const baseline = await runWithCuts([])
    assert.equal(baseline.stopReason, 'tool_use')
    assert.equal(baseline.blocks.length, 4)

    let state = 0x72ea_5101
    const nextRand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x1_0000_0000
    }
    for (let trial = 0; trial < 20; trial++) {
      const cuts: number[] = []
      for (let pos = 1; pos < bytes.length; pos++) {
        if (nextRand() < 0.08) {
          cuts.push(pos)
        }
      }
      const reduced = await runWithCuts(cuts)
      assert.deepEqual(reduced, baseline, `mismatch on Responses SSE split trial ${trial}`)
    }
  })
})

describe('ProviderRouter', () => {
  it('exposes explicit unconfigured state when no route is active and routes peers equally', async () => {
    let active: 'none' | 'deepseek' | 'openai' = 'none'
    let openaiWireModel = ''

    const deepseek = createDeepSeekProvider({
      fetch: async () => new Response(''),
      baseUrl: 'https://api.deepseek.com',
      getApiKey: () => 'sk-ds',
    })

    const openai = createOpenAICompatProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
      fetch: async (_input, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
        openaiWireModel = parsed.model ?? ''
        return sseResponse([
          `data: ${JSON.stringify({ id: 'c1', model: 'gpt-4.1', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ])
      },
      getApiKey: () => 'sk-oai',
      models: [OPENAI_SPEC],
    })

    const router = createProviderRouter({
      resolveActive: () =>
        active === 'deepseek'
          ? {
              provider: deepseek,
              wireModelId: 'deepseek-flash',
              publicModelId: 'deepseek/deepseek-flash',
            }
          : active === 'openai'
            ? { provider: openai, wireModelId: 'gpt-4.1', publicModelId: 'openai/gpt-4.1' }
            : null,
      resolveModel: (id) =>
        id === 'openai/gpt-4.1'
          ? { provider: openai, wireModelId: 'gpt-4.1', publicModelId: 'openai/gpt-4.1' }
          : id === 'deepseek/deepseek-flash'
            ? {
                provider: deepseek,
                wireModelId: 'deepseek-flash',
                publicModelId: 'deepseek/deepseek-flash',
              }
            : null,
    })

    assert.equal(router.id, 'unconfigured')
    assert.equal(router.defaultModel, '')
    assert.equal(router.isConfigured(), false)
    assert.equal(router.billingUrl, undefined)
    assert.equal(router.attachments, undefined)
    await assert.rejects(async () => {
      for await (const _ev of router.streamMessage(
        {
          model: 'unknown/model',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
        },
        new AbortController().signal
      )) {
        // unreachable
      }
    }, /No model provider configured/)

    active = 'deepseek'
    assert.equal(router.id, 'deepseek')
    assert.equal(router.defaultModel, 'deepseek/deepseek-flash')
    assert.equal(router.isConfigured(), true)
    assert.equal(router.billingUrl, 'https://platform.deepseek.com/top_up')
    assert.ok(router.attachments)

    active = 'openai'
    assert.equal(router.id, 'openai')
    assert.equal(router.defaultModel, 'openai/gpt-4.1')
    assert.equal(
      router.billingUrl,
      'https://platform.openai.com/settings/organization/billing/overview'
    )
    assert.equal(router.attachments, undefined)
    assert.equal(router.modelSpec('openai/gpt-4.1').id, 'openai/gpt-4.1')
    assert.equal(router.modelSpec('openai/gpt-4.1').contextWindow, 1_047_576)

    const out: MessageStreamEvent[] = []
    for await (const ev of router.streamMessage(
      {
        model: 'openai/gpt-4.1',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      out.push(ev)
    }
    assert.equal(openaiWireModel, 'gpt-4.1')
    assert.ok(out.some((e) => e.type === 'message_stop'))
  })
})

describe('resolveReasoningLevel', () => {
  it('maps 0..3 for deepseek-flash, 1..5 for always-reasoning models, and null for non-reasoning', () => {
    const flash = DEEPSEEK_MODELS[0]
    assert.ok(flash)
    assert.deepEqual(resolveReasoningLevel(flash, 0), {
      min: 0,
      max: 3,
      value: 0,
      level: { kind: 'off' },
    })
    assert.deepEqual(resolveReasoningLevel(flash, 2), {
      min: 0,
      max: 3,
      value: 2,
      level: { kind: 'effort', value: 'high' },
    })
    assert.deepEqual(resolveReasoningLevel(flash, 99), {
      min: 0,
      max: 3,
      value: 3,
      level: { kind: 'effort', value: 'max' },
    })

    const fiveLevel: ModelSpec = {
      ...ANTHROPIC_SPEC,
      reasoningLevels: [
        { kind: 'effort', value: 'low' },
        { kind: 'effort', value: 'medium' },
        { kind: 'effort', value: 'high' },
        { kind: 'effort', value: 'xhigh' },
        { kind: 'effort', value: 'max' },
      ],
    }
    assert.deepEqual(resolveReasoningLevel(fiveLevel, 0), {
      min: 1,
      max: 5,
      value: 1,
      level: { kind: 'effort', value: 'low' },
    })
    assert.deepEqual(resolveReasoningLevel(fiveLevel, 5), {
      min: 1,
      max: 5,
      value: 5,
      level: { kind: 'effort', value: 'max' },
    })

    assert.equal(resolveReasoningLevel(OPENAI_SPEC, 2), null)
  })
})

describe('reasoningLevelsOf', () => {
  it('lists declared stops, falls back to off/on for a thinking model, and is null otherwise', () => {
    const flash = DEEPSEEK_MODELS[0]
    assert.ok(flash)
    assert.deepEqual(reasoningLevelsOf(flash), [
      { kind: 'off' },
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'high' },
      { kind: 'effort', value: 'max' },
    ])
    assert.deepEqual(reasoningLevelsOf(ANTHROPIC_SPEC), [{ kind: 'off' }, { kind: 'on' }])
    assert.equal(reasoningLevelsOf(OPENAI_SPEC), null)
  })
})
