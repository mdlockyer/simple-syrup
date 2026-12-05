import type { HttpFetch } from '@simple-syrup/spine/ports'
import { ApiError, readErrorResponse, request } from './client.js'
import { classifyApiError } from './errors.js'
import { buildGeminiInteractionsBody } from './geminiInteractionsDialect.js'
import {
  createGeminiInteractionsStreamTranslator,
  type GeminiInteractionsStreamPayload,
} from './geminiInteractionsStream.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import { buildGeminiAuthHeaders, normalizeGeminiBaseUrl } from './reasoningEffort.js'
import { readServerSentEvents } from './sse.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

export type GeminiProviderDeps = {
  readonly id: ProviderId
  readonly label: string
  readonly baseUrl: string
  readonly fetch: HttpFetch
  readonly getApiKey: () => string | null
  readonly models: readonly ModelSpec[]
  readonly defaultModel?: ModelId
  /** True for local/proxy endpoints where an API key is optional. */
  readonly allowEmptyKey?: boolean
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly billingUrl?: string
}

/**
 * Creates a `ModelProvider` backed by the Google Gemini Interactions API (`/v1beta/interactions`).
 * Runs strictly stateless (`store: false`), translating `thought` / `model_output` / `function_call`
 * steps and SSE deltas into canonical `MessageStreamEvent`s.
 */
export const createGeminiInteractionsProvider = (deps: GeminiProviderDeps): ModelProvider => {
  const baseUrl = normalizeGeminiBaseUrl(deps.baseUrl)
  const interactionsUrl = baseUrl.endsWith('/interactions') ? baseUrl : `${baseUrl}/interactions`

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
      const wireBody = buildGeminiInteractionsBody(spec, body)
      const apiKey = deps.getApiKey() ?? ''

      const response = await request(deps.fetch, interactionsUrl, {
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

      const translator = createGeminiInteractionsStreamTranslator(body.model)

      for await (const sse of readServerSentEvents(response.body, signal)) {
        const data = sse.data.trim()
        if (!data || data === '[DONE]') {
          continue
        }

        let payload: GeminiInteractionsStreamPayload
        try {
          payload = JSON.parse(data) as GeminiInteractionsStreamPayload
        } catch {
          if (sse.event === 'error') {
            throw new ApiError('stream', data)
          }
          continue
        }

        for (const event of translator.pushEvent(sse.event, payload)) {
          yield event
        }
      }

      for (const event of translator.finish()) {
        yield event
      }
    },
  }
}
