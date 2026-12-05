import { ApiError } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec } from './models.js'
import type { ModelProvider, ProviderAttachmentPort } from './provider.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

export type ResolvedModelRoute = {
  readonly provider: ModelProvider
  /** Bare wire model ID passed to `provider.streamMessage` / `provider.modelSpec`. */
  readonly wireModelId: ModelId
  /** Public model ID exposed to callers (e.g. `anthropic/claude-sonnet-4-5` or `deepseek/deepseek-flash`). */
  readonly publicModelId: ModelId
}

export type ProviderRouterDeps = {
  /** Resolves the currently active route, or `null` when no model is configured. */
  readonly resolveActive: () => ResolvedModelRoute | null
  /** Resolves a specific `publicModelId` (e.g. from `modelSpec(id)` or `streamMessage(body)`). */
  readonly resolveModel: (publicModelId: ModelId) => ResolvedModelRoute | null
  /** Optional catalog of all currently enabled models across active providers. */
  readonly listModels?: () => readonly ModelSpec[]
}

const UNCONFIGURED_PROVIDER_ID = 'unconfigured'

const streamUnconfigured = async function* (
  _body: CreateMessageRequest,
  _signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  throw new ApiError('http', 'No model provider configured', 401)
}

/**
 * Composes multiple peer `ModelProvider` instances behind a single provider-neutral
 * `ModelProvider` boundary. When no route is configured, exposes an explicit unconfigured state
 * rather than falling back to any hardcoded provider.
 */
export const createProviderRouter = (deps: ProviderRouterDeps): ModelProvider => {
  const activeRoute = (): ResolvedModelRoute | null => deps.resolveActive()

  return {
    get id() {
      return activeRoute()?.provider.id ?? UNCONFIGURED_PROVIDER_ID
    },
    get label() {
      return activeRoute()?.provider.label ?? ''
    },
    get defaultModel() {
      return activeRoute()?.publicModelId ?? ''
    },
    get models() {
      if (deps.listModels) {
        return deps.listModels()
      }
      return activeRoute()?.provider.models ?? []
    },
    get billingUrl() {
      return activeRoute()?.provider.billingUrl
    },
    get attachments(): ProviderAttachmentPort | undefined {
      return activeRoute()?.provider.attachments
    },
    isConfigured: () => Boolean(activeRoute()?.provider.isConfigured()),
    modelSpec: (modelId: ModelId): ModelSpec => {
      const route = deps.resolveModel(modelId)
      if (!route) {
        return resolveModelSpec([], UNCONFIGURED_PROVIDER_ID, modelId)
      }
      const spec = route.provider.modelSpec(route.wireModelId)
      return spec.id === route.publicModelId ? spec : { ...spec, id: route.publicModelId }
    },
    classifyError: (error: unknown) => {
      const route = activeRoute()
      return route ? route.provider.classifyError(error) : classifyApiError(error)
    },
    streamMessage: async function* (body: CreateMessageRequest, signal: AbortSignal) {
      const route = deps.resolveModel(body.model) ?? activeRoute()
      if (!route) {
        yield* streamUnconfigured(body, signal)
        return
      }
      const wireBody =
        route.wireModelId === body.model ? body : { ...body, model: route.wireModelId }
      yield* route.provider.streamMessage(wireBody, signal)
    },
  }
}
