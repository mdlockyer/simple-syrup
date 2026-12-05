import { ApiError, readErrorResponse, request } from './client.js'
import { classifyApiError } from './errors.js'
import { buildGeminiGenerateContentBody, buildGeminiStreamUrl } from './geminiDialect.js'
import type { GeminiProviderDeps } from './geminiInteractionsProvider.js'
import { createGeminiStreamTranslator, type GeminiStreamChunk } from './geminiStream.js'
import { resolveModelSpec, type ModelSpec } from './models.js'
import type { ModelProvider } from './provider.js'
import { buildGeminiAuthHeaders } from './reasoningEffort.js'
import { readServerSentEvents } from './sse.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

/**
 * Creates a `ModelProvider` backed by the Google Gemini `generateContent` /
 * `streamGenerateContent` REST API (Google AI Studio, Vertex AI, and Gemini-compatible proxies).
 */
export const createGeminiProvider = (deps: GeminiProviderDeps): ModelProvider => {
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
      const streamUrl = buildGeminiStreamUrl(deps.baseUrl, body.model)
      const wireBody = buildGeminiGenerateContentBody(spec, body)
      const apiKey = deps.getApiKey() ?? ''

      const response = await request(deps.fetch, streamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...buildGeminiAuthHeaders(apiKey, deps.extraHeaders),
        },
        body: JSON.stringify(wireBody),
        signal,
      })

      const contentType = response.headers.get('Content-Type') ?? ''
      if (!response.body || !contentType.includes('text/event-stream')) {
        throw await readErrorResponse(response, 'protocol', '')
      }

      const translator = createGeminiStreamTranslator(body.model)

      for await (const sse of readServerSentEvents(response.body, signal)) {
        const data = sse.data.trim()
        if (!data || data === '[DONE]') {
          continue
        }

        let payload: GeminiStreamChunk
        try {
          payload = JSON.parse(data) as GeminiStreamChunk
        } catch {
          if (sse.event === 'error') {
            throw new ApiError('stream', data)
          }
          continue
        }

        for (const event of translator.pushChunk(payload)) {
          yield event
        }
      }

      for (const event of translator.finish()) {
        yield event
      }
    },
  }
}
