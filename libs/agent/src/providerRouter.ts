import type { ModelId, ModelSpec } from './models.js'
import type { ModelProvider, ProviderAttachmentPort } from './provider.js'
import type { CreateMessageRequest } from './types.js'

export type ResolvedModelRoute = {
  readonly provider: ModelProvider
  /** Bare wire model ID passed to `provider.streamMessage` / `provider.modelSpec`. */
  readonly wireModelId: ModelId
  /** Public model ID exposed to callers (e.g. `anthropic/claude-sonnet-4-5` or `deepseek-flash`). */
  readonly publicModelId: ModelId
}

export type ProviderRouterDeps = {
  /** Default provider used whenever BYOK is disabled or no alternate route resolves. */
  readonly primary: ModelProvider
  /**
   * Resolves the currently active route when BYOK is enabled.
   * Returning `null` falls back to `primary` with zero behavioral change.
   */
  readonly resolveActive: () => ResolvedModelRoute | null
  /**
   * Resolves a specific `publicModelId` (for example from `modelSpec(id)` or `streamMessage(body)`).
   * Returning `null` falls back to `primary`.
   */
  readonly resolveModel: (publicModelId: ModelId) => ResolvedModelRoute | null
  /** Optional catalog of all currently enabled models across active providers. */
  readonly listModels?: () => readonly ModelSpec[]
}

/**
 * Composes multiple `ModelProvider` instances behind a single provider-neutral `ModelProvider`
 * boundary. When `resolveActive()` returns `null` (BYOK off), every method delegates directly to
 * `primary` (DeepSeek) with zero overhead or behavioral drift.
 */
export const createProviderRouter = (deps: ProviderRouterDeps): ModelProvider => {
  const activeRoute = (): ResolvedModelRoute | null => deps.resolveActive()

  return {
    get id() {
      return activeRoute()?.provider.id ?? deps.primary.id
    },
    get label() {
      return activeRoute()?.provider.label ?? deps.primary.label
    },
    get defaultModel() {
      return activeRoute()?.publicModelId ?? deps.primary.defaultModel
    },
    get models() {
      return deps.listModels?.() ?? activeRoute()?.provider.models ?? deps.primary.models
    },
    get attachments(): ProviderAttachmentPort | undefined {
      return activeRoute()?.provider.attachments ?? deps.primary.attachments
    },
    isConfigured: () => {
      const route = activeRoute()
      return route ? route.provider.isConfigured() : deps.primary.isConfigured()
    },
    modelSpec: (modelId: ModelId): ModelSpec => {
      const route = deps.resolveModel(modelId)
      if (!route) {
        return deps.primary.modelSpec(modelId)
      }
      const spec = route.provider.modelSpec(route.wireModelId)
      return spec.id === route.publicModelId ? spec : { ...spec, id: route.publicModelId }
    },
    classifyError: (error: unknown) => {
      const route = activeRoute()
      return route ? route.provider.classifyError(error) : deps.primary.classifyError(error)
    },
    streamMessage: async function* (body: CreateMessageRequest, signal: AbortSignal) {
      const route = deps.resolveModel(body.model) ?? activeRoute()
      if (!route) {
        yield* deps.primary.streamMessage(body, signal)
        return
      }
      const wireBody =
        route.wireModelId === body.model ? body : { ...body, model: route.wireModelId }
      yield* route.provider.streamMessage(wireBody, signal)
    },
  }
}
