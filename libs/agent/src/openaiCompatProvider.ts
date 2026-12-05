import type { HttpFetch } from '@simple-syrup/spine/ports'
import {
  buildChatCompletionsBody,
  resolveChatCompletionsDialect,
} from './chatCompletionsDialect.js'
import { createChatCompletionsStreamTranslator, type OpenAIChunk } from './chatCompletionsStream.js'
import { ApiError, readErrorResponse, request } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import { readServerSentEvents } from './sse.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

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
  readonly billingUrl?: string
}

/**
 * Creates a `ModelProvider` backed by any OpenAI Chat Completions-compatible endpoint
 * (OpenAI, OpenRouter, Google Gemini OpenAI endpoint, xAI, Groq, Mistral, Together, Fireworks,
 * Ollama, LM Studio, LiteLLM, vLLM, etc.).
 */
export const createOpenAICompatProvider = (deps: OpenAICompatProviderDeps): ModelProvider => {
  const baseUrl = normalizeBaseUrl(deps.baseUrl)
  const chatUrl = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
  const dialect = resolveChatCompletionsDialect(deps.id, baseUrl)

  const modelSpec = (modelId: string): ModelSpec => resolveModelSpec(deps.models, deps.id, modelId)

  return {
    id: deps.id,
    label: deps.label,
    defaultModel: deps.defaultModel ?? deps.models[0]?.id ?? '',
    models: deps.models,
    isConfigured: () => Boolean(deps.allowEmptyKey || deps.getApiKey()?.trim()),
    modelSpec,
    classifyError: classifyApiError,
    ...(deps.billingUrl ? { billingUrl: deps.billingUrl } : {}),
    streamMessage: async function* (
      body: CreateMessageRequest,
      signal: AbortSignal
    ): AsyncGenerator<MessageStreamEvent> {
      const spec = modelSpec(body.model)
      const wireBody = buildChatCompletionsBody(dialect, spec, body)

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

      const contentType = response.headers.get('Content-Type') ?? ''
      if (!response.body || !contentType.includes('text/event-stream')) {
        throw await readErrorResponse(response, 'protocol', '')
      }

      const translator = createChatCompletionsStreamTranslator(body.model)

      for await (const sse of readServerSentEvents(response.body, signal)) {
        const data = sse.data.trim()
        if (!data) {
          continue
        }
        if (data === '[DONE]') {
          translator.markDone()
          continue
        }

        let chunk: OpenAIChunk
        try {
          chunk = JSON.parse(data) as OpenAIChunk
        } catch {
          if (sse.event === 'error') {
            throw new ApiError('stream', data)
          }
          continue
        }

        for (const event of translator.pushChunk(chunk)) {
          yield event
        }
      }

      for (const event of translator.finish()) {
        yield event
      }
    },
  }
}
