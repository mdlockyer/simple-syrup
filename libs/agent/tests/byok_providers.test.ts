import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEEPSEEK_MODELS,
  applyEvent,
  createAnthropicProvider,
  createDeepSeekProvider,
  createOpenAICompatProvider,
  createProviderRouter,
  emptyTranscript,
  resolveReasoningLevel,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelSpec,
} from '@deepseek-chat/lib-agent'
import type { HttpFetch } from '@deepseek-chat/spine/ports'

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

describe('ProviderRouter', () => {
  it('delegates directly to primary when BYOK is inactive and rewrites wireModelId when active', async () => {
    let byokActive = false
    let openaiWireModel = ''

    const primary = createDeepSeekProvider({
      fetch: async () => new Response(''),
      apiOrigin: 'https://api.deepseek.com',
      getApiKey: () => 'sk-ds',
    })

    const openai = createOpenAICompatProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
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
      primary,
      resolveActive: () =>
        byokActive
          ? { provider: openai, wireModelId: 'gpt-4.1', publicModelId: 'openai/gpt-4.1' }
          : null,
      resolveModel: (id) =>
        id === 'openai/gpt-4.1'
          ? { provider: openai, wireModelId: 'gpt-4.1', publicModelId: 'openai/gpt-4.1' }
          : null,
    })

    assert.equal(router.id, 'deepseek')
    assert.equal(router.defaultModel, 'deepseek-flash')
    assert.ok(router.attachments)

    byokActive = true
    assert.equal(router.id, 'openai')
    assert.equal(router.defaultModel, 'openai/gpt-4.1')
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
