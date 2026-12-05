import type { HttpFetch } from '@simple-syrup/spine/ports'
import { ApiError, readErrorResponse, request } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import { buildResponsesBody, resolveResponsesDialect } from './responsesDialect.js'
import { createResponsesStreamTranslator, type ResponsesStreamPayload } from './responsesStream.js'
import { readServerSentEvents } from './sse.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

const normalizeBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/+$/, '')

const SUMMARY_UNSUPPORTED_PATTERN = /verified to generate reasoning summaries|reasoning\.summary/i

export type OpenAIResponsesProviderDeps = {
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
  /**
   * Optional initial value and notification hook for unverified-org `reasoning.summary` fallback so
   * callers that rebuild provider instances (e.g. on catalog refresh) retain the capability state.
   */
  readonly initialSummaryUnsupported?: boolean
  readonly onSummaryUnsupported?: () => void
}

/**
 * Creates a `ModelProvider` backed by the OpenAI Responses API (`/v1/responses`) and
 * Responses-compatible endpoints (OpenAI, Azure OpenAI, xAI, OpenRouter, LiteLLM, vLLM, Ollama).
 */
export const createOpenAIResponsesProvider = (deps: OpenAIResponsesProviderDeps): ModelProvider => {
  const baseUrl = normalizeBaseUrl(deps.baseUrl)
  const responsesUrl = baseUrl.endsWith('/responses') ? baseUrl : `${baseUrl}/responses`
  const dialect = resolveResponsesDialect(deps.id, baseUrl)
  // Instance-scoped fallback when an unverified org rejects `reasoning.summary: 'auto'`.
  let summaryUnsupported = Boolean(deps.initialSummaryUnsupported)

  const modelSpec = (modelId: string): ModelSpec => resolveModelSpec(deps.models, deps.id, modelId)

  const postResponses = async (
    wireBody: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Response> => {
    const apiKey = deps.getApiKey()?.trim() ?? ''
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(deps.extraHeaders ?? {}),
    }
    return request(deps.fetch, responsesUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(wireBody),
      signal,
    })
  }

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
      let wireBody = buildResponsesBody(dialect, spec, body, {
        disableSummary: summaryUnsupported,
      })

      let response: Response
      try {
        response = await postResponses(wireBody, signal)
      } catch (error) {
        const sentSummary = Boolean(
          (wireBody.reasoning as { summary?: string } | undefined)?.summary
        )
        if (
          sentSummary &&
          error instanceof ApiError &&
          error.status === 400 &&
          SUMMARY_UNSUPPORTED_PATTERN.test(error.message)
        ) {
          summaryUnsupported = true
          deps.onSummaryUnsupported?.()
          wireBody = buildResponsesBody(dialect, spec, body, { disableSummary: true })
          response = await postResponses(wireBody, signal)
        } else {
          throw error
        }
      }

      const contentType = response.headers.get('Content-Type') ?? ''
      if (!response.body || !contentType.includes('text/event-stream')) {
        throw await readErrorResponse(response, 'protocol', '')
      }

      const translator = createResponsesStreamTranslator(body.model)

      for await (const sse of readServerSentEvents(response.body, signal)) {
        const data = sse.data.trim()
        if (!data || data === '[DONE]') {
          continue
        }

        let payload: ResponsesStreamPayload
        try {
          payload = JSON.parse(data) as ResponsesStreamPayload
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
