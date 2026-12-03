import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ApiError,
  applyEvent,
  classifyApiError,
  createAnthropicProvider,
  createDeepSeekProvider,
  createGeminiInteractionsProvider,
  createGeminiProvider,
  createOpenAIResponsesProvider,
  emptyTranscript,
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

const drainEvents = async (stream: AsyncIterable<MessageStreamEvent>): Promise<number> => {
  let count = 0
  for await (const ev of stream) {
    if (ev.type) {
      count += 1
    }
  }
  return count
}

const GEMINI_4_NEON_SPEC: ModelSpec = {
  id: 'gemini-4-neon',
  provider: 'google',
  label: 'Gemini 4 Neon',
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
    { kind: 'effort', value: 'low' },
    { kind: 'effort', value: 'medium' },
    { kind: 'effort', value: 'high' },
    { kind: 'effort', value: 'xhigh' },
  ],
}

const GEMINI_36_FLASH_SPEC: ModelSpec = {
  id: 'gemini-3.6-flash',
  provider: 'google',
  label: 'Gemini 3.6 Flash',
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
    { kind: 'effort', value: 'minimal' },
    { kind: 'effort', value: 'low' },
    { kind: 'effort', value: 'medium' },
    { kind: 'effort', value: 'high' },
  ],
}

const GEMINI_25_FLASH_LITE_SPEC: ModelSpec = {
  id: 'gemini-2.5-flash-lite',
  provider: 'google',
  label: 'Gemini 2.5 Flash-Lite',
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
    { kind: 'budget', tokens: 16_384 },
    { kind: 'budget', tokens: 24_576 },
  ],
}

const GEMINI_25_PRO_SPEC: ModelSpec = {
  id: 'gemini-2.5-pro',
  provider: 'google',
  label: 'Gemini 2.5 Pro',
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
    { kind: 'budget', tokens: 2048 },
    { kind: 'budget', tokens: 8192 },
    { kind: 'budget', tokens: 16_384 },
    { kind: 'budget', tokens: 32_768 },
  ],
}

const GEMMA_4_SPEC: ModelSpec = {
  id: 'gemma-4-31b-it',
  provider: 'google',
  label: 'Gemma 4 31B IT',
  contextWindow: 262_144,
  maxOutputTokens: 32_768,
  capabilities: {
    thinking: true,
    vision: true,
    documents: false,
    tools: true,
    promptCaching: false,
    deferredTools: false,
  },
  reasoningLevels: [{ kind: 'off', wire: 'toggle' }, { kind: 'on' }],
}

const NON_THINKING_SPEC: ModelSpec = {
  id: 'gemini-2.0-flash',
  provider: 'google',
  label: 'Gemini 2.0 Flash',
  contextWindow: 1_048_576,
  maxOutputTokens: 8_192,
  capabilities: {
    thinking: false,
    vision: true,
    documents: false,
    tools: true,
    promptCaching: false,
    deferredTools: false,
  },
}

describe('GeminiInteractionsProvider', () => {
  const sseEvent = (eventType: string, payload: Record<string, unknown>): string =>
    `data: ${JSON.stringify({ event_type: eventType, ...payload })}\n\n`

  it('serializes Interactions requests, streams thoughts/signatures/tools, accounts billed tokens, and replays statelessly', async () => {
    const seenUrls: string[] = []
    const seenHeaders: Record<string, string>[] = []
    const seenBodies: Record<string, unknown>[] = []

    const provider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      fetch: async (input, init) => {
        seenUrls.push(String(input))
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)

        if (seenBodies.length === 1) {
          return sseResponse([
            sseEvent('interaction.created', {
              interaction: { id: 'int_1', model: 'gemini-4-neon', status: 'in_progress' },
            }),
            sseEvent('step.start', {
              index: 0,
              step: { type: 'thought' },
            }),
            sseEvent('step.delta', {
              index: 0,
              delta: {
                type: 'thought_summary',
                content: { type: 'text', text: 'Inspecting weather.' },
              },
            }),
            sseEvent('step.delta', {
              index: 0,
              delta: {
                type: 'thought_summary',
                content: { type: 'text', text: 'Checking timezone too.' },
              },
            }),
            sseEvent('step.delta', {
              index: 0,
              delta: { type: 'thought_signature', signature: 'sig_int_1' },
            }),
            sseEvent('step.stop', { index: 0 }),
            sseEvent('step.start', {
              index: 1,
              step: { type: 'function_call', id: 'fc_1', name: 'get_weather' },
            }),
            sseEvent('step.delta', {
              index: 1,
              delta: { type: 'arguments_delta', arguments: '{"city":' },
            }),
            sseEvent('step.delta', {
              index: 1,
              delta: { type: 'arguments_delta', arguments: '"Tokyo"}' },
            }),
            sseEvent('step.stop', { index: 1 }),
            sseEvent('step.start', {
              index: 2,
              step: {
                type: 'function_call',
                id: 'fc_2',
                name: 'get_time',
                arguments: { tz: 'Asia/Tokyo' },
              },
            }),
            sseEvent('step.stop', { index: 2 }),
            sseEvent('interaction.completed', {
              interaction: {
                id: 'int_1',
                model: 'gemini-4-neon',
                status: 'requires_action',
                usage: {
                  total_input_tokens: 1200,
                  total_cached_tokens: 300,
                  total_output_tokens: 45,
                  total_thought_tokens: 155,
                },
              },
            }),
          ])
        }

        return sseResponse([
          sseEvent('interaction.created', {
            interaction: { id: 'int_2', model: 'gemini-4-neon', status: 'in_progress' },
          }),
          sseEvent('step.start', { index: 0, step: { type: 'model_output' } }),
          sseEvent('step.delta', {
            index: 0,
            delta: { type: 'text', text: 'Clear skies in Tokyo.' },
          }),
          sseEvent('step.stop', { index: 0 }),
          sseEvent('interaction.completed', {
            interaction: {
              id: 'int_2',
              model: 'gemini-4-neon',
              status: 'completed',
              usage: {
                total_input_tokens: 1500,
                total_cached_tokens: 500,
                total_output_tokens: 12,
                total_thought_tokens: 0,
              },
            },
          }),
        ])
      },
      getApiKey: () => 'AIzaSyTestKey',
      models: [GEMINI_4_NEON_SPEC],
    })

    const request1: CreateMessageRequest = {
      model: 'models/gemini-4-neon',
      system: 'Be concise.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Check Tokyo weather and PDF.' },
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
      thinking: { type: 'enabled', effort: 'max', budget_tokens: 8192 },
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather',
          input_schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      ],
      tool_choice: { type: 'tool', name: 'get_weather' },
    }

    let t1 = emptyTranscript()
    for await (const ev of provider.streamMessage(request1, new AbortController().signal)) {
      t1 = applyEvent(t1, ev, 100)
    }

    assert.equal(seenUrls[0], 'https://generativelanguage.googleapis.com/v1beta/interactions')
    assert.equal(seenHeaders[0]?.['x-goog-api-key'], 'AIzaSyTestKey')
    assert.equal(seenHeaders[0]?.Authorization, undefined)

    const body1 = seenBodies[0]
    assert.ok(body1)
    assert.equal(body1.model, 'gemini-4-neon')
    assert.equal(body1.system_instruction, 'Be concise.')
    assert.equal(body1.store, false)
    assert.equal(body1.stream, true)
    assert.deepEqual(body1.generation_config, {
      thinking_level: 'xhigh',
      thinking_summaries: 'auto',
      tool_choice: { allowed_tools: { mode: 'any', tools: ['get_weather'] } },
    })
    assert.deepEqual(body1.tools, [
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get weather',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ])
    assert.deepEqual(body1.input, [
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Check Tokyo weather and PDF.' },
          { type: 'image', data: 'iVBORw==', mime_type: 'image/png' },
          { type: 'document', data: 'JVBERi0=', mime_type: 'application/pdf' },
        ],
      },
    ])

    assert.equal(t1.stopReason, 'tool_use')
    assert.deepEqual(t1.usage, {
      input_tokens: 900,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 300,
      output_tokens: 200,
    })
    assert.equal(t1.blocks.length, 3)
    const thinkingBlock = t1.blocks[0]
    assert.ok(thinkingBlock?.type === 'thinking')
    assert.equal(thinkingBlock.thinking, 'Inspecting weather.\n\nChecking timezone too.')
    assert.equal(thinkingBlock.signature, 'gem-int:sig_int_1')
    assert.deepEqual(t1.blocks[1], {
      type: 'tool_use',
      id: 'fc_1',
      name: 'get_weather',
      input: { city: 'Tokyo' },
    })
    assert.deepEqual(t1.blocks[2], {
      type: 'tool_use',
      id: 'fc_2',
      name: 'get_time',
      input: { tz: 'Asia/Tokyo' },
    })

    // Turn 2: replay thought step + function_call + function_result (with resolved tool names)
    let t2 = emptyTranscript()
    for await (const ev of provider.streamMessage(
      {
        ...request1,
        tool_choice: { type: 'auto' },
        max_tokens: 256,
        messages: [
          ...request1.messages,
          {
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                thinking: thinkingBlock.thinking,
                signature: thinkingBlock.signature,
              },
              { type: 'tool_use', id: 'fc_1', name: 'get_weather', input: { city: 'Tokyo' } },
              { type: 'tool_use', id: 'fc_2', name: 'get_time', input: { tz: 'Asia/Tokyo' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'fc_1', content: '22C Clear' },
              { type: 'tool_result', tool_use_id: 'fc_2', content: '14:00 JST' },
            ],
          },
        ],
      },
      new AbortController().signal
    )) {
      t2 = applyEvent(t2, ev, 200)
    }

    const body2 = seenBodies[1]
    assert.ok(body2)
    assert.deepEqual(body2.generation_config, {
      thinking_level: 'xhigh',
      thinking_summaries: 'auto',
      max_output_tokens: 256,
      tool_choice: 'auto',
    })
    const input2 = body2.input as Array<Record<string, unknown>>
    assert.deepEqual(input2.slice(1), [
      {
        type: 'thought',
        signature: 'sig_int_1',
        summary: [{ type: 'text', text: 'Inspecting weather.\n\nChecking timezone too.' }],
      },
      { type: 'function_call', id: 'fc_1', name: 'get_weather', arguments: { city: 'Tokyo' } },
      { type: 'function_call', id: 'fc_2', name: 'get_time', arguments: { tz: 'Asia/Tokyo' } },
      { type: 'function_result', call_id: 'fc_1', name: 'get_weather', result: '22C Clear' },
      { type: 'function_result', call_id: 'fc_2', name: 'get_time', result: '14:00 JST' },
    ])
    assert.equal(t2.stopReason, 'end_turn')
    assert.deepEqual(t2.blocks, [{ type: 'text', text: 'Clear skies in Tokyo.' }])
  })

  it('handles disabled thinking across minimal-capable, always-reasoning, toggle-only, and non-thinking models plus OAuth Bearer tokens', async () => {
    const seenBodies: Record<string, unknown>[] = []
    const seenHeaders: Record<string, string>[] = []
    let key = 'ya29.oauth-access-token'

    const provider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      fetch: async (_input, init) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return sseResponse([
          sseEvent('interaction.created', {
            interaction: { id: 'i', model: 'm', status: 'in_progress' },
          }),
          sseEvent('interaction.completed', {
            interaction: { id: 'i', model: 'm', status: 'completed' },
          }),
        ])
      },
      getApiKey: () => key,
      models: [GEMINI_4_NEON_SPEC, GEMINI_36_FLASH_SPEC, GEMMA_4_SPEC, NON_THINKING_SPEC],
    })

    // 1. Minimal-capable Flash with thinking disabled -> thinking_level: 'minimal', thinking_summaries: 'none'
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gemini-3.6-flash',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(seenHeaders[0]?.Authorization, 'Bearer ya29.oauth-access-token')
    assert.equal(seenHeaders[0]?.['x-goog-api-key'], undefined)
    assert.deepEqual(seenBodies[0]?.generation_config, {
      thinking_level: 'minimal',
      thinking_summaries: 'none',
    })

    // 2. Always-reasoning Neon with thinking disabled -> omits thinking_level (never sends unsupported 'minimal')
    key = 'AIzaKey2'
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gemini-4-neon',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(seenBodies[1]?.generation_config, { thinking_summaries: 'none' })

    // 3. Gemma 4 toggle-only enabled -> thinking_summaries: 'auto', no synthetic thinking_level
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gemma-4-31b-it',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'enabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(seenBodies[2]?.generation_config, { thinking_summaries: 'auto' })

    // 4. Non-thinking model -> omits generation_config entirely
    await drainEvents(
      provider.streamMessage(
        {
          model: 'gemini-2.0-flash',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'enabled', effort: 'high' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(seenBodies[3]?.generation_config, undefined)
  })

  it('handles incomplete, failed/error SSE codes, truncated streams, non-SSE 200, and cross-provider signature isolation', async () => {
    // 1. incomplete -> max_tokens
    const incompleteProvider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          sseEvent('interaction.created', {
            interaction: { id: 'i1', model: 'gemini-4-neon', status: 'in_progress' },
          }),
          sseEvent('step.start', { index: 0, step: { type: 'model_output' } }),
          sseEvent('step.delta', { index: 0, delta: { type: 'text', text: 'Partial' } }),
          sseEvent('interaction.completed', {
            interaction: { id: 'i1', model: 'gemini-4-neon', status: 'incomplete' },
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    let incT = emptyTranscript()
    for await (const ev of incompleteProvider.streamMessage(
      {
        model: 'gemini-4-neon',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      },
      new AbortController().signal
    )) {
      incT = applyEvent(incT, ev, 0)
    }
    assert.equal(incT.stopReason, 'max_tokens')

    // 2. SSE error with rate_limit_exceeded -> ApiError('stream', ..., 429)
    const rateLimitProvider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          sseEvent('error', {
            error: { code: 'rate_limit_exceeded', message: 'Quota exceeded' },
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          rateLimitProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) =>
        err instanceof ApiError &&
        err.kind === 'stream' &&
        err.status === 429 &&
        classifyApiError(err) === 'rateLimited'
    )

    // 2b. interaction.status_update with status: 'failed' (without trailing interaction.completed)
    //     preserves error message, code, and mapped HTTP status from payload.error or interaction.error
    for (const statusPayload of [
      {
        status: 'failed',
        error: { code: 'rate_limit_exceeded', message: 'Status update rate limit' },
      },
      {
        interaction: {
          id: 'i_fail',
          status: 'failed',
          error: { code: 'rate_limit_exceeded', message: 'Nested status update rate limit' },
        },
      },
    ]) {
      const statusFailProvider = createGeminiInteractionsProvider({
        id: 'google',
        label: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        fetch: async () =>
          sseResponse([
            sseEvent('interaction.created', {
              interaction: { id: 'i_fail', model: 'gemini-4-neon', status: 'in_progress' },
            }),
            sseEvent('interaction.status_update', statusPayload),
          ]),
        getApiKey: () => 'AIzaTest',
        models: [GEMINI_4_NEON_SPEC],
      })
      await assert.rejects(
        () =>
          drainEvents(
            statusFailProvider.streamMessage(
              {
                model: 'gemini-4-neon',
                system: '',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
              },
              new AbortController().signal
            )
          ),
        (err: unknown) =>
          err instanceof ApiError &&
          err.kind === 'stream' &&
          err.status === 429 &&
          err.message.includes('rate limit') &&
          err.message.includes('rate_limit_exceeded') &&
          classifyApiError(err) === 'rateLimited'
      )
    }

    // 3. Dropped stream without interaction.completed -> ApiError('interrupted')
    const droppedProvider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          sseEvent('interaction.created', {
            interaction: { id: 'i2', model: 'gemini-4-neon', status: 'in_progress' },
          }),
          sseEvent('step.start', { index: 0, step: { type: 'model_output' } }),
          sseEvent('step.delta', { index: 0, delta: { type: 'text', text: 'cut off' } }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          droppedProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) => err instanceof ApiError && err.kind === 'interrupted'
    )

    // 4. Non-SSE HTTP 200 -> ApiError('protocol')
    const nonSseProvider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: 'proxy json' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          nonSseProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol'
    )

    // 5. Cross-provider signature isolation: Anthropic, DeepSeek, Responses, and generateContent strip/ignore gem-int:
    const mixedMessages: CreateMessageRequest['messages'] = [
      { role: 'user', content: 'Continue' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Gemini thought', signature: 'gem-int:secret_int' },
          { type: 'thinking', thinking: 'Gemini GC thought', signature: 'gem-ts:part:secret_gc' },
          { type: 'thinking', thinking: 'OpenAI thought', signature: 'oai-rs:secret_oai' },
          { type: 'text', text: 'Answer' },
        ],
      },
      { role: 'user', content: 'Next' },
    ]

    let anthBody: Record<string, unknown> = {}
    const anth = createAnthropicProvider({
      baseUrl: 'https://api.anthropic.com',
      fetch: async (_u, init) => {
        anthBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-6"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ])
      },
      getApiKey: () => 'sk-ant-test',
      models: [],
    })
    await drainEvents(
      anth.streamMessage(
        { model: 'claude-sonnet-4-6', system: '', messages: mixedMessages, tools: [] },
        new AbortController().signal
      )
    )
    const anthAssistant = (anthBody.messages as Array<{ content: unknown[] }>)[1]
    assert.deepEqual(anthAssistant?.content, [{ type: 'text', text: 'Answer' }])

    let dsBody: Record<string, unknown> = {}
    const ds = createDeepSeekProvider({
      apiOrigin: 'https://api.deepseek.test',
      fetch: async (_u, init) => {
        dsBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"deepseek-flash"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ])
      },
      getApiKey: () => 'sk-ds',
    })
    await drainEvents(
      ds.streamMessage(
        { model: 'deepseek-flash', system: '', messages: mixedMessages, tools: [] },
        new AbortController().signal
      )
    )
    const dsAssistant = (
      dsBody.messages as Array<{ content: Array<{ type: string; signature?: string }> }>
    )[1]
    for (const block of dsAssistant?.content ?? []) {
      if (block.type === 'thinking') {
        assert.equal(block.signature, '')
      }
    }

    let oaiBody: Record<string, unknown> = {}
    const oai = createOpenAIResponsesProvider({
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      fetch: async (_u, init) => {
        oaiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.4","status":"completed"}}\n\n',
        ])
      },
      getApiKey: () => 'sk-test',
      models: [],
    })
    await drainEvents(
      oai.streamMessage(
        { model: 'gpt-5.4', system: '', messages: mixedMessages, tools: [] },
        new AbortController().signal
      )
    )
    const oaiInput = oaiBody.input as Array<{ type: string; encrypted_content?: string }>
    const oaiReasonings = oaiInput.filter((item) => item.type === 'reasoning')
    assert.equal(oaiReasonings.length, 1)
    assert.equal(oaiReasonings[0]?.encrypted_content, 'secret_oai')

    let intBody: Record<string, unknown> = {}
    const intProvider = createGeminiInteractionsProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async (_u, init) => {
        intBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          sseEvent('interaction.completed', {
            interaction: { id: 'i3', model: 'gemini-4-neon', status: 'completed' },
          }),
        ])
      },
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await drainEvents(
      intProvider.streamMessage(
        { model: 'gemini-4-neon', system: '', messages: mixedMessages, tools: [] },
        new AbortController().signal
      )
    )
    const intInput = intBody.input as Array<{ type: string; signature?: string }>
    const intThoughts = intInput.filter((step) => step.type === 'thought')
    assert.equal(intThoughts.length, 1)
    assert.equal(intThoughts[0]?.signature, 'secret_int')
  })

  it('produces identical transcripts across 20 seeded random SSE byte-chunk splits', async () => {
    const ssePayload = [
      sseEvent('interaction.created', {
        interaction: { id: 'int_rand', model: 'gemini-4-neon', status: 'in_progress' },
      }),
      sseEvent('step.start', { index: 0, step: { type: 'thought' } }),
      sseEvent('step.delta', {
        index: 0,
        delta: { type: 'thought_summary', content: { type: 'text', text: '思考一下 🚀' } },
      }),
      sseEvent('step.delta', {
        index: 0,
        delta: { type: 'thought_signature', signature: 'sig_rand_1' },
      }),
      sseEvent('step.stop', { index: 0 }),
      sseEvent('step.start', { index: 1, step: { type: 'model_output' } }),
      sseEvent('step.delta', { index: 1, delta: { type: 'text', text: 'Running tools…' } }),
      sseEvent('step.stop', { index: 1 }),
      sseEvent('step.start', {
        index: 2,
        step: { type: 'function_call', id: 'fc_a', name: 'search' },
      }),
      sseEvent('step.delta', { index: 2, delta: { type: 'arguments_delta', arguments: '{"q":' } }),
      sseEvent('step.delta', {
        index: 2,
        delta: { type: 'arguments_delta', arguments: '"gemini"}' },
      }),
      sseEvent('step.stop', { index: 2 }),
      sseEvent('interaction.completed', {
        interaction: {
          id: 'int_rand',
          model: 'gemini-4-neon',
          status: 'requires_action',
          usage: {
            total_input_tokens: 400,
            total_cached_tokens: 50,
            total_output_tokens: 20,
            total_thought_tokens: 30,
          },
        },
      }),
    ].join('')
    const bytes = new TextEncoder().encode(ssePayload)

    const runWithCuts = async (cuts: readonly number[]) => {
      const provider = createGeminiInteractionsProvider({
        id: 'google',
        label: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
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
        getApiKey: () => 'AIzaTest',
        models: [GEMINI_4_NEON_SPEC],
      })
      let transcript = emptyTranscript()
      for await (const ev of provider.streamMessage(
        {
          model: 'gemini-4-neon',
          system: '',
          messages: [{ role: 'user', content: 'Go' }],
          tools: [],
        },
        new AbortController().signal
      )) {
        transcript = applyEvent(transcript, ev, 0)
      }
      return transcript
    }

    const baseline = await runWithCuts([])
    assert.equal(baseline.stopReason, 'tool_use')
    assert.equal(baseline.blocks.length, 3)

    let state = 0x6e00_1234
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
      assert.deepEqual(
        reduced,
        baseline,
        `mismatch on Gemini Interactions SSE split trial ${trial}`
      )
    }
  })
})

describe('GeminiProvider (generateContent)', () => {
  const gcChunk = (payload: Record<string, unknown>): string =>
    `data: ${JSON.stringify(payload)}\n\n`

  it('serializes generateContent requests (thinkingLevel vs thinkingBudget, Vertex URL, parametersJsonSchema, inlineData) and replays thoughtSignatures across parallel & sequential tool loops', async () => {
    const seenUrls: string[] = []
    const seenBodies: Record<string, unknown>[] = []

    const provider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async (input, init) => {
        seenUrls.push(String(input))
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)

        if (seenBodies.length === 1) {
          return sseResponse([
            gcChunk({
              responseId: 'resp_gc_1',
              modelVersion: 'gemini-4-neon',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: 'Need both cities.', thought: true }],
                  },
                },
              ],
            }),
            gcChunk({
              responseId: 'resp_gc_1',
              modelVersion: 'gemini-4-neon',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'call_p1',
                          name: 'get_weather',
                          args: { city: 'Paris' },
                        },
                        thoughtSignature: 'SIG_FC_FIRST',
                      },
                      {
                        functionCall: {
                          id: 'call_p2',
                          name: 'get_weather',
                          args: { city: 'London' },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: {
                promptTokenCount: 800,
                cachedContentTokenCount: 200,
                candidatesTokenCount: 30,
                thoughtsTokenCount: 70,
              },
            }),
          ])
        }

        return sseResponse([
          gcChunk({
            responseId: 'resp_gc_2',
            modelVersion: 'gemini-4-neon',
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Paris is 15C and London is 12C.' }],
                },
              },
            ],
          }),
          gcChunk({
            responseId: 'resp_gc_2',
            modelVersion: 'gemini-4-neon',
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: '', thoughtSignature: 'SIG_TEXT_END' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              cachedContentTokenCount: 400,
              candidatesTokenCount: 18,
              thoughtsTokenCount: 22,
            },
          }),
        ])
      },
      getApiKey: () => 'AIzaGcTest',
      models: [GEMINI_4_NEON_SPEC],
    })

    const request1: CreateMessageRequest = {
      model: 'gemini-4-neon',
      system: 'Be exact.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Check Paris & London.' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4A==' },
            },
            {
              type: 'document',
              source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
            },
          ],
        },
      ],
      thinking: { type: 'enabled', effort: 'high', budget_tokens: 4096 },
      tools: [
        {
          name: 'get_weather',
          description: 'Weather lookup',
          input_schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      ],
      tool_choice: { type: 'any' },
    }

    let t1 = emptyTranscript()
    for await (const ev of provider.streamMessage(request1, new AbortController().signal)) {
      t1 = applyEvent(t1, ev, 100)
    }

    assert.equal(
      seenUrls[0],
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'
    )
    const body1 = seenBodies[0]
    assert.ok(body1)
    assert.deepEqual(body1.systemInstruction, { parts: [{ text: 'Be exact.' }] })
    assert.deepEqual(body1.generationConfig, {
      thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
    })
    assert.deepEqual(body1.tools, [
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Weather lookup',
            parametersJsonSchema: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        ],
      },
    ])
    assert.deepEqual(body1.toolConfig, { functionCallingConfig: { mode: 'ANY' } })
    assert.deepEqual(body1.contents, [
      {
        role: 'user',
        parts: [
          { text: 'Check Paris & London.' },
          { inlineData: { mimeType: 'image/jpeg', data: '/9j/4A==' } },
          { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } },
        ],
      },
    ])

    assert.equal(t1.stopReason, 'tool_use')
    assert.deepEqual(t1.usage, {
      input_tokens: 600,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 200,
      output_tokens: 100,
    })
    const th1 = t1.blocks[0]
    assert.ok(th1?.type === 'thinking')
    assert.equal(th1.thinking, 'Need both cities.')
    assert.equal(th1.signature, 'gem-ts:part:SIG_FC_FIRST')
    assert.deepEqual(t1.blocks[1], {
      type: 'tool_use',
      id: 'call_p1',
      name: 'get_weather',
      input: { city: 'Paris' },
    })
    assert.deepEqual(t1.blocks[2], {
      type: 'tool_use',
      id: 'call_p2',
      name: 'get_weather',
      input: { city: 'London' },
    })

    // Turn 2: replay parallel function calls with thoughtSignature on the FIRST functionCall only
    let t2 = emptyTranscript()
    for await (const ev of provider.streamMessage(
      {
        ...request1,
        max_tokens: 1024,
        tool_choice: { type: 'tool', name: 'get_weather' },
        messages: [
          ...request1.messages,
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: th1.thinking, signature: th1.signature },
              { type: 'tool_use', id: 'call_p1', name: 'get_weather', input: { city: 'Paris' } },
              { type: 'tool_use', id: 'call_p2', name: 'get_weather', input: { city: 'London' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call_p1', content: '15C' },
              { type: 'tool_result', tool_use_id: 'call_p2', content: '12C' },
            ],
          },
        ],
      },
      new AbortController().signal
    )) {
      t2 = applyEvent(t2, ev, 200)
    }

    const body2 = seenBodies[1]
    assert.ok(body2)
    assert.deepEqual(body2.generationConfig, {
      thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
      maxOutputTokens: 1024,
    })
    assert.deepEqual(body2.toolConfig, {
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get_weather'] },
    })
    const contents2 = body2.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    assert.equal(contents2[1]?.role, 'model')
    assert.deepEqual(contents2[1]?.parts, [
      { text: 'Need both cities.', thought: true },
      {
        functionCall: { id: 'call_p1', name: 'get_weather', args: { city: 'Paris' } },
        thoughtSignature: 'SIG_FC_FIRST',
      },
      {
        functionCall: { id: 'call_p2', name: 'get_weather', args: { city: 'London' } },
      },
    ])
    assert.equal(contents2[2]?.role, 'user')
    assert.deepEqual(contents2[2]?.parts, [
      { functionResponse: { id: 'call_p1', name: 'get_weather', response: { output: '15C' } } },
      { functionResponse: { id: 'call_p2', name: 'get_weather', response: { output: '12C' } } },
    ])
    assert.equal(t2.stopReason, 'end_turn')
    assert.equal(t2.blocks[0]?.type, 'text')
    if (t2.blocks[0]?.type === 'text') {
      assert.equal(t2.blocks[0].text, 'Paris is 15C and London is 12C.')
    }
    const trailingSig = t2.blocks[1]
    assert.ok(trailingSig?.type === 'thinking')
    assert.equal(trailingSig.thinking, '')
    assert.equal(trailingSig.signature, 'gem-ts:text:SIG_TEXT_END')
  })

  it('enforces Gemini 2.5 thinkingBudget vs Gemini 3/4 thinkingLevel, Gemma 4 toggle, Vertex URL, and cross-provider skip_thought_signature_validator fallback', async () => {
    const seenUrls: string[] = []
    const seenBodies: Record<string, unknown>[] = []
    const okFetch: HttpFetch = async (input, init) => {
      seenUrls.push(String(input))
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return sseResponse([
        gcChunk({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
          ],
        }),
      ])
    }

    const vertex = createGeminiProvider({
      id: 'custom-vertex',
      label: 'Vertex AI',
      baseUrl:
        'https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/publishers/google',
      fetch: okFetch,
      getApiKey: () => 'ya29.vertex-token',
      models: [
        GEMINI_25_FLASH_LITE_SPEC,
        GEMINI_25_PRO_SPEC,
        GEMINI_36_FLASH_SPEC,
        GEMINI_4_NEON_SPEC,
        GEMMA_4_SPEC,
      ],
    })

    // 1. Gemini 2.5 Flash-Lite: budget model never receives thinkingLevel even if caller passes effort
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemini-2.5-flash-lite',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'enabled', effort: 'high', budget_tokens: 8192 },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(
      seenUrls[0],
      'https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/publishers/google/models/gemini-2.5-flash-lite:streamGenerateContent?alt=sse'
    )
    assert.deepEqual(seenBodies[0]?.generationConfig, {
      thinkingConfig: { thinkingBudget: 8192, includeThoughts: true },
    })

    // 2. Gemini 2.5 Flash-Lite disabled (has off stop) -> thinkingBudget: 0
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemini-2.5-flash-lite',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(seenBodies[1]?.generationConfig, { thinkingConfig: { thinkingBudget: 0 } })

    // 3. Gemini 2.5 Pro disabled (no off stop) -> omits thinkingConfig (never sends thinkingBudget: 0)
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemini-2.5-pro',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(seenBodies[2]?.generationConfig, undefined)

    // 4. Gemini 3.6 Flash disabled (has minimal) -> thinkingLevel: 'MINIMAL', includeThoughts: false
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemini-3.6-flash',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(seenBodies[3]?.generationConfig, {
      thinkingConfig: { thinkingLevel: 'MINIMAL', includeThoughts: false },
    })

    // 5. Gemini 4 Neon disabled (no minimal) + transferred unsigned functionCall from another provider
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemini-4-neon',
          system: '',
          messages: [
            { role: 'user', content: 'Run tool' },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'From Claude', signature: 'anthropic_sig_123' },
                { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.ts' } },
                { type: 'tool_use', id: 'tu_2', name: 'read_file', input: { path: 'b.ts' } },
              ],
            },
            {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: 'tu_1', content: 'a' },
                { type: 'tool_result', tool_use_id: 'tu_2', content: 'b' },
              ],
            },
          ],
          thinking: { type: 'disabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.equal(seenBodies[4]?.generationConfig, undefined)
    const transferredContents = seenBodies[4]?.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    assert.deepEqual(transferredContents[1]?.parts, [
      {
        functionCall: { id: 'tu_1', name: 'read_file', args: { path: 'a.ts' } },
        thoughtSignature: 'skip_thought_signature_validator',
      },
      {
        functionCall: { id: 'tu_2', name: 'read_file', args: { path: 'b.ts' } },
      },
    ])

    // 6. Gemma 4 toggle-only enabled -> includeThoughts: true, no thinkingLevel / thinkingBudget
    await drainEvents(
      vertex.streamMessage(
        {
          model: 'gemma-4-31b-it',
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'enabled' },
          tools: [],
        },
        new AbortController().signal
      )
    )
    assert.deepEqual(seenBodies[5]?.generationConfig, {
      thinkingConfig: { includeThoughts: true },
    })
  })

  it('maps finishReason (MAX_TOKENS, SAFETY, MALFORMED_FUNCTION_CALL), promptFeedback blocks, truncated streams, and array-wrapped HTTP errors', async () => {
    // 1. SAFETY -> refusal
    const safetyProvider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          gcChunk({
            promptFeedback: { blockReason: 'SAFETY' },
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    let safetyT = emptyTranscript()
    for await (const ev of safetyProvider.streamMessage(
      { model: 'gemini-4-neon', system: '', messages: [{ role: 'user', content: 'x' }], tools: [] },
      new AbortController().signal
    )) {
      safetyT = applyEvent(safetyT, ev, 0)
    }
    assert.equal(safetyT.stopReason, 'refusal')

    // 2. MAX_TOKENS -> max_tokens
    const maxTokProvider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          gcChunk({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Cut' }] }, finishReason: 'MAX_TOKENS' },
            ],
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    let maxT = emptyTranscript()
    for await (const ev of maxTokProvider.streamMessage(
      { model: 'gemini-4-neon', system: '', messages: [{ role: 'user', content: 'x' }], tools: [] },
      new AbortController().signal
    )) {
      maxT = applyEvent(maxT, ev, 0)
    }
    assert.equal(maxT.stopReason, 'max_tokens')

    // 3. MALFORMED_FUNCTION_CALL -> ApiError('stream')
    const malformedProvider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          gcChunk({
            candidates: [
              {
                finishReason: 'MALFORMED_FUNCTION_CALL',
                finishMessage: 'Invalid JSON args emitted',
              },
            ],
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          malformedProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'x' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) =>
        err instanceof ApiError &&
        err.kind === 'stream' &&
        err.message.includes('Invalid JSON args emitted')
    )

    // 4. Truncated stream without finishReason -> ApiError('interrupted')
    const truncatedProvider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        sseResponse([
          gcChunk({
            candidates: [{ content: { role: 'model', parts: [{ text: 'unfinished' }] } }],
          }),
        ]),
      getApiKey: () => 'AIzaTest',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          truncatedProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'x' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) => err instanceof ApiError && err.kind === 'interrupted'
    )

    // 5. Array-wrapped HTTP 400 API_KEY_INVALID -> ApiError('http', ..., 400) classifying as 'unauthorized'
    const badKeyProvider = createGeminiProvider({
      id: 'google',
      label: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              error: {
                code: 400,
                message: 'API key not valid. Please pass a valid API key.',
                status: 'INVALID_ARGUMENT',
              },
            },
          ]),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        ),
      getApiKey: () => 'AIzaBad',
      models: [GEMINI_4_NEON_SPEC],
    })
    await assert.rejects(
      () =>
        drainEvents(
          badKeyProvider.streamMessage(
            {
              model: 'gemini-4-neon',
              system: '',
              messages: [{ role: 'user', content: 'x' }],
              tools: [],
            },
            new AbortController().signal
          )
        ),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 400 &&
        err.message.includes('API key not valid') &&
        classifyApiError(err) === 'unauthorized'
    )
  })

  it('produces identical transcripts across 20 seeded random SSE byte-chunk splits', async () => {
    const ssePayload = [
      gcChunk({
        responseId: 'gc_rand',
        modelVersion: 'gemini-4-neon',
        candidates: [{ content: { role: 'model', parts: [{ text: '推理中 🚀', thought: true }] } }],
      }),
      gcChunk({
        responseId: 'gc_rand',
        modelVersion: 'gemini-4-neon',
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: { name: 'lookup', args: { term: 'rust' } },
                  thoughtSignature: 'SIG_RAND_FC',
                },
                { text: 'Calling tool.' },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 300,
          cachedContentTokenCount: 100,
          candidatesTokenCount: 15,
          thoughtsTokenCount: 25,
        },
      }),
    ].join('')
    const bytes = new TextEncoder().encode(ssePayload)

    const runWithCuts = async (cuts: readonly number[]) => {
      const provider = createGeminiProvider({
        id: 'google',
        label: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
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
        getApiKey: () => 'AIzaTest',
        models: [GEMINI_4_NEON_SPEC],
      })
      let transcript = emptyTranscript()
      for await (const ev of provider.streamMessage(
        {
          model: 'gemini-4-neon',
          system: '',
          messages: [{ role: 'user', content: 'Go' }],
          tools: [],
        },
        new AbortController().signal
      )) {
        transcript = applyEvent(transcript, ev, 0)
      }
      return transcript
    }

    const baseline = await runWithCuts([])
    assert.equal(baseline.stopReason, 'tool_use')
    assert.equal(baseline.blocks.length, 3)

    let state = 0x7a12_9876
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
      assert.deepEqual(
        reduced,
        baseline,
        `mismatch on Gemini generateContent SSE split trial ${trial}`
      )
    }
  })
})
