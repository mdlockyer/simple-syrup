import type { HttpFetch } from '@deepseek-chat/spine/ports'
import { ApiError, request } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import { readServerSentEvents } from './sse.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  MessageStreamEvent,
  StopReason,
  ToolChoice,
  ToolResultBlockParam,
} from './types.js'

type OpenAIContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

type OpenAIToolCall = {
  readonly id: string
  readonly type: 'function'
  readonly function: { readonly name: string; readonly arguments: string }
}

type OpenAIMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string | OpenAIContentPart[] }
  | {
      readonly role: 'assistant'
      readonly content: string | null
      readonly tool_calls?: OpenAIToolCall[]
    }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string }

type OpenAIToolDef = {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
}

type OpenAIChunkToolCallDelta = {
  readonly index?: number
  readonly id?: string
  readonly function?: {
    readonly name?: string
    readonly arguments?: string
  }
}

type OpenAIChunk = {
  readonly id?: string
  readonly model?: string
  readonly choices?: readonly {
    readonly delta?: {
      readonly content?: string | null
      readonly reasoning_content?: string | null
      readonly reasoning?: string | null
      readonly tool_calls?: readonly OpenAIChunkToolCallDelta[]
    }
    readonly finish_reason?: string | null
  }[]
  readonly usage?: {
    readonly prompt_tokens?: number
    readonly completion_tokens?: number
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number
    }
  } | null
  readonly error?: {
    readonly message?: string
  }
}

const flattenToolResult = (content: ToolResultBlockParam['content']): string => {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

const serializeOpenAIMessages = (
  system: string,
  messages: readonly MessageParam[]
): OpenAIMessage[] => {
  const out: OpenAIMessage[] = []
  if (system) {
    out.push({ role: 'system', content: system })
  }

  for (const message of messages) {
    if (message.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: OpenAIToolCall[] = []
      for (const block of message.content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments:
                typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
            },
          })
        }
      }
      out.push({
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    if (typeof message.content === 'string') {
      out.push({ role: 'user', content: message.content })
      continue
    }

    // Tool results must be emitted as `role: 'tool'` messages before any trailing user content.
    const toolResults: ToolResultBlockParam[] = []
    const userParts: OpenAIContentPart[] = []
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.push(block)
      } else if (block.type === 'text') {
        userParts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.source.type === 'base64') {
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
        })
      } else if (block.type === 'document' && block.source.type === 'base64') {
        userParts.push({
          type: 'text',
          text: `[Attached document (${block.source.media_type}); binary documents are not supported inline by this endpoint]`,
        })
      }
    }

    for (const result of toolResults) {
      out.push({
        role: 'tool',
        tool_call_id: result.tool_use_id,
        content: flattenToolResult(result.content),
      })
    }

    if (userParts.length > 0) {
      if (userParts.length === 1 && userParts[0]?.type === 'text') {
        out.push({ role: 'user', content: userParts[0].text })
      } else {
        out.push({ role: 'user', content: userParts })
      }
    }
  }

  return out
}

const serializeOpenAITools = (tools: readonly ClientTool[]): OpenAIToolDef[] =>
  tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }))

const serializeOpenAIToolChoice = (
  choice: ToolChoice | undefined
): 'auto' | 'required' | { type: 'function'; function: { name: string } } | undefined => {
  if (!choice) {
    return undefined
  }
  if (choice.type === 'auto') {
    return 'auto'
  }
  if (choice.type === 'any') {
    return 'required'
  }
  return { type: 'function', function: { name: choice.name } }
}

const mapFinishReason = (reason: string | null | undefined, sawToolCalls: boolean): StopReason => {
  if (reason === 'tool_calls' || reason === 'function_call') {
    return 'tool_use'
  }
  if (reason === 'length') {
    return 'max_tokens'
  }
  if (reason === 'content_filter') {
    return 'refusal'
  }
  return sawToolCalls ? 'tool_use' : 'end_turn'
}

const normalizeBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/+$/, '')

export type OpenAICompatProviderDeps = {
  readonly id: ProviderId
  readonly label: string
  readonly baseUrl: string
  readonly fetch: HttpFetch
  readonly getApiKey: () => string | null
  readonly models: readonly ModelSpec[]
  readonly defaultModel?: ModelId
  /** True for local endpoints (Ollama / LM Studio) where an API key is optional. */
  readonly allowEmptyKey?: boolean
  readonly extraHeaders?: Readonly<Record<string, string>>
}

/**
 * Creates a `ModelProvider` backed by any OpenAI Chat Completions-compatible endpoint
 * (OpenAI, OpenRouter, Google Gemini OpenAI endpoint, xAI, Groq, Together, Ollama, LM Studio, etc.).
 */
export const createOpenAICompatProvider = (deps: OpenAICompatProviderDeps): ModelProvider => {
  const baseUrl = normalizeBaseUrl(deps.baseUrl)
  const chatUrl = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`

  const modelSpec = (modelId: string): ModelSpec => resolveModelSpec(deps.models, deps.id, modelId)

  return {
    id: deps.id,
    label: deps.label,
    defaultModel: deps.defaultModel ?? deps.models[0]?.id ?? '',
    models: deps.models,
    isConfigured: () => Boolean(deps.allowEmptyKey || deps.getApiKey()?.trim()),
    modelSpec,
    classifyError: classifyApiError,
    streamMessage: async function* (
      body: CreateMessageRequest,
      signal: AbortSignal
    ): AsyncGenerator<MessageStreamEvent> {
      const tools = serializeOpenAITools(body.tools)
      const toolChoice = tools.length > 0 ? serializeOpenAIToolChoice(body.tool_choice) : undefined
      const spec = modelSpec(body.model)
      const reasoningEffort =
        spec.capabilities.thinking && body.thinking?.type === 'enabled' && body.thinking.effort
          ? body.thinking.effort
          : undefined
      const wireBody: Record<string, unknown> = {
        model: body.model,
        messages: serializeOpenAIMessages(body.system, body.messages),
        stream: true,
        stream_options: { include_usage: true },
        ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
      }

      const apiKey = deps.getApiKey()?.trim() ?? ''
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(deps.extraHeaders ?? {}),
      }

      const response = await request(deps.fetch, chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(wireBody),
        signal,
      })

      let started = false
      let nextBlockIndex = 0
      let thinkingIndex: number | null = null
      let textIndex: number | null = null
      const toolBlockByCallIndex = new Map<number, number>()
      const openBlockIndices = new Set<number>()
      let finishReason: string | null | undefined
      let inputTokens = 0
      let outputTokens = 0
      let cachedTokens = 0
      let sawUsage = false

      const ensureMessageStart = (id?: string, model?: string): MessageStreamEvent | null => {
        if (started) {
          return null
        }
        started = true
        return {
          type: 'message_start',
          message: {
            id: id || `oai-${Date.now()}`,
            model: model || body.model,
          },
        }
      }

      const closeBlock = (index: number): MessageStreamEvent | null => {
        if (!openBlockIndices.has(index)) {
          return null
        }
        openBlockIndices.delete(index)
        return { type: 'content_block_stop', index }
      }

      if (!response.body) {
        throw new ApiError('stream', 'Response body is empty')
      }

      for await (const sse of readServerSentEvents(response.body, signal)) {
        const data = sse.data.trim()
        if (!data || data === '[DONE]') {
          continue
        }

        let chunk: OpenAIChunk
        try {
          chunk = JSON.parse(data) as OpenAIChunk
        } catch {
          continue
        }

        if (chunk.error?.message) {
          throw new ApiError('stream', chunk.error.message)
        }

        const startEv = ensureMessageStart(chunk.id, chunk.model)
        if (startEv) {
          yield startEv
        }

        if (chunk.usage) {
          sawUsage = true
          if (typeof chunk.usage.prompt_tokens === 'number') {
            inputTokens = chunk.usage.prompt_tokens
          }
          if (typeof chunk.usage.completion_tokens === 'number') {
            outputTokens = chunk.usage.completion_tokens
          }
          if (typeof chunk.usage.prompt_tokens_details?.cached_tokens === 'number') {
            cachedTokens = chunk.usage.prompt_tokens_details.cached_tokens
          }
        }

        const choice = chunk.choices?.[0]
        if (!choice) {
          continue
        }
        if (choice.finish_reason) {
          finishReason = choice.finish_reason
        }

        const delta = choice.delta
        if (!delta) {
          continue
        }

        const reasoningText = delta.reasoning_content ?? delta.reasoning
        if (typeof reasoningText === 'string' && reasoningText.length > 0) {
          if (thinkingIndex === null) {
            thinkingIndex = nextBlockIndex++
            openBlockIndices.add(thinkingIndex)
            yield {
              type: 'content_block_start',
              index: thinkingIndex,
              content_block: { type: 'thinking', thinking: '' },
            }
          }
          yield {
            type: 'content_block_delta',
            index: thinkingIndex,
            delta: { type: 'thinking_delta', thinking: reasoningText },
          }
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (thinkingIndex !== null) {
            const stopThinking = closeBlock(thinkingIndex)
            if (stopThinking) {
              yield stopThinking
            }
            thinkingIndex = null
          }
          if (textIndex === null) {
            textIndex = nextBlockIndex++
            openBlockIndices.add(textIndex)
            yield {
              type: 'content_block_start',
              index: textIndex,
              content_block: { type: 'text', text: '' },
            }
          }
          yield {
            type: 'content_block_delta',
            index: textIndex,
            delta: { type: 'text_delta', text: delta.content },
          }
        }

        if (Array.isArray(delta.tool_calls)) {
          if (thinkingIndex !== null) {
            const stopThinking = closeBlock(thinkingIndex)
            if (stopThinking) {
              yield stopThinking
            }
            thinkingIndex = null
          }
          if (textIndex !== null) {
            const stopText = closeBlock(textIndex)
            if (stopText) {
              yield stopText
            }
            textIndex = null
          }

          for (const tc of delta.tool_calls) {
            const callIdx = tc.index ?? 0
            let blockIdx = toolBlockByCallIndex.get(callIdx)
            if (blockIdx === undefined) {
              blockIdx = nextBlockIndex++
              toolBlockByCallIndex.set(callIdx, blockIdx)
              openBlockIndices.add(blockIdx)
              yield {
                type: 'content_block_start',
                index: blockIdx,
                content_block: {
                  type: 'tool_use',
                  id: tc.id || `call_${callIdx}_${blockIdx}`,
                  name: tc.function?.name || '',
                  input: {},
                },
              }
            }
            const argsDelta = tc.function?.arguments
            if (typeof argsDelta === 'string' && argsDelta.length > 0) {
              yield {
                type: 'content_block_delta',
                index: blockIdx,
                delta: { type: 'input_json_delta', partial_json: argsDelta },
              }
            }
          }
        }
      }

      if (!started) {
        yield {
          type: 'message_start',
          message: { id: `oai-${Date.now()}`, model: body.model },
        }
      }

      for (const index of [...openBlockIndices].sort((a, b) => a - b)) {
        yield { type: 'content_block_stop', index }
      }
      openBlockIndices.clear()

      const stopReason = mapFinishReason(finishReason, toolBlockByCallIndex.size > 0)
      yield {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopReason === 'refusal'
            ? { stop_details: { type: 'refusal', category: null, explanation: null } }
            : {}),
        },
        ...(sawUsage
          ? {
              usage: {
                input_tokens: Math.max(0, inputTokens - cachedTokens),
                cache_read_input_tokens: cachedTokens,
                cache_creation_input_tokens: 0,
                output_tokens: outputTokens,
              },
            }
          : {}),
      }
      yield { type: 'message_stop' }
    },
  }
}
