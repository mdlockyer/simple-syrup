import {
  FEATURED_PROVIDER_ORDER,
  KNOWN_PROVIDERS,
  findCatalogModel,
  makeQualifiedModelId,
  parseQualifiedModelId,
  pickCuratedDefaultModels,
} from './catalog.js'
import type {
  CatalogSnapshot,
  ConfiguredProvider,
  CustomEndpointConfig,
  EnabledModelOption,
  ProvidersState,
  WireFormat,
} from './types.js'

export const PROVIDERS_CONFIG_KEY = 'simple-syrup:byok-config'
export const PROVIDERS_ACTIVE_MODEL_KEY = 'simple-syrup:byok-active-model'
export const PROVIDERS_CATALOG_CACHE_KEY = 'simple-syrup:byok-catalog-cache'

export const CATALOG_SCHEMA_VERSION = 3

export type PersistedConfig = {
  readonly providers: Record<string, ConfiguredProvider>
  readonly customEndpoints: CustomEndpointConfig[]
}

const VALID_WIRES = new Set<WireFormat>([
  'openai',
  'openai-responses',
  'anthropic',
  'gemini-interactions',
  'gemini',
  'deepseek',
])

export const parsePersistedConfig = (raw: string | null): PersistedConfig => {
  if (!raw) {
    return { providers: {}, customEndpoints: [] }
  }
  let parsed: Partial<PersistedConfig> | null = null
  try {
    parsed = JSON.parse(raw) as Partial<PersistedConfig>
  } catch {
    return { providers: {}, customEndpoints: [] }
  }
  const providers: Record<string, ConfiguredProvider> = {}
  if (parsed?.providers && typeof parsed.providers === 'object') {
    for (const [id, entry] of Object.entries(parsed.providers)) {
      if (entry && typeof entry === 'object' && Array.isArray(entry.enabledModels)) {
        providers[id] = {
          id,
          enabledModels: entry.enabledModels.filter((m): m is string => typeof m === 'string'),
          ...(typeof entry.baseUrlOverride === 'string' && entry.baseUrlOverride.trim()
            ? { baseUrlOverride: entry.baseUrlOverride.trim() }
            : {}),
        }
      }
    }
  }
  const customEndpoints: CustomEndpointConfig[] = Array.isArray(parsed?.customEndpoints)
    ? parsed.customEndpoints.filter(
        (e): e is CustomEndpointConfig =>
          Boolean(e) &&
          typeof e.id === 'string' &&
          typeof e.name === 'string' &&
          typeof e.baseUrl === 'string' &&
          VALID_WIRES.has(e.wire) &&
          Array.isArray(e.enabledModels)
      )
    : []
  return { providers, customEndpoints }
}

export const sanitizeCustomEndpointId = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'custom'

export const allocateCustomEndpointId = (
  requestedId: string | undefined,
  name: string,
  existingEndpoints: readonly CustomEndpointConfig[]
): string => {
  if (requestedId) {
    return sanitizeCustomEndpointId(requestedId)
  }
  const baseId = `custom-${sanitizeCustomEndpointId(name)}`
  let id = baseId
  let n = 2
  while (existingEndpoints.some((e) => e.id === id) || Boolean(KNOWN_PROVIDERS[id])) {
    id = `${baseId}-${n++}`
  }
  return id
}

/**
 * Lists every enabled model across connected built-in providers (in featured order, plus any
 * extra connected provider IDs) and configured custom endpoints whose key requirements are met.
 */
export const listEnabledModelOptions = (
  state: Pick<ProvidersState, 'providers' | 'customEndpoints' | 'catalog' | 'connectedProviderIds'>,
  connectedSet: ReadonlySet<string> = new Set(state.connectedProviderIds)
): readonly EnabledModelOption[] => {
  const options: EnabledModelOption[] = []
  const visitedBuiltins = new Set<string>()
  const orderedBuiltins = [
    ...FEATURED_PROVIDER_ORDER,
    ...Object.keys(state.providers).filter((id) => !KNOWN_PROVIDERS[id]),
  ]

  for (const providerId of orderedBuiltins) {
    if (visitedBuiltins.has(providerId)) {
      continue
    }
    visitedBuiltins.add(providerId)
    if (!connectedSet.has(providerId)) {
      continue
    }
    const config = state.providers[providerId]
    if (!config || config.enabledModels.length === 0) {
      continue
    }
    const catalogProvider = state.catalog.providers[providerId]
    const providerName = KNOWN_PROVIDERS[providerId]?.name ?? catalogProvider?.name ?? providerId
    for (const modelId of config.enabledModels) {
      const meta = catalogProvider?.models.find((m) => m.id === modelId)
      options.push({
        qualifiedId: makeQualifiedModelId(providerId, modelId),
        providerId,
        providerName,
        modelId,
        label: meta?.name ?? modelId,
        reasoning: meta?.reasoning ?? false,
        vision: meta?.vision ?? false,
        contextWindow: meta?.context ?? 128_000,
      })
    }
  }

  for (const custom of state.customEndpoints) {
    if (!custom.allowEmptyKey && !connectedSet.has(custom.id)) {
      continue
    }
    for (const modelId of custom.enabledModels) {
      const matched = findCatalogModel(state.catalog, modelId, custom.wire)
      options.push({
        qualifiedId: makeQualifiedModelId(custom.id, modelId),
        providerId: custom.id,
        providerName: custom.name,
        modelId,
        label: matched?.name ?? modelId,
        reasoning: matched?.reasoning ?? false,
        vision: matched?.vision ?? true,
        contextWindow: matched?.context ?? 128_000,
      })
    }
  }

  return options
}

/**
 * Ensures `activeModel` points to a currently routable enabled model if any exist, otherwise
 * returns `null`.
 */
export const reconcileActiveModel = (
  currentActiveModel: string | null,
  options: readonly EnabledModelOption[]
): string | null => {
  if (currentActiveModel && options.some((opt) => opt.qualifiedId === currentActiveModel)) {
    return currentActiveModel
  }
  return options[0]?.qualifiedId ?? null
}

/**
 * Resolves a public model ID (`<providerId>/<modelId>`, or a historic bare DeepSeek model ID
 * from saved chats) into its target provider ID and wire model ID.
 */
export const resolveRouteTarget = (
  publicModelId: string,
  state: Pick<ProvidersState, 'providers' | 'customEndpoints' | 'connectedProviderIds'>,
  connectedSet: ReadonlySet<string> = new Set(state.connectedProviderIds)
): {
  readonly providerId: string
  readonly wireModelId: string
  readonly publicModelId: string
} | null => {
  const parsed = parseQualifiedModelId(publicModelId)
  if (parsed) {
    return {
      providerId: parsed.providerId,
      wireModelId: parsed.modelId,
      publicModelId,
    }
  }
  // Backward compatibility for historic chats saved with bare `deepseek-flash` before unified IDs.
  if (publicModelId === 'deepseek-flash' && connectedSet.has('deepseek')) {
    return {
      providerId: 'deepseek',
      wireModelId: publicModelId,
      publicModelId: makeQualifiedModelId('deepseek', publicModelId),
    }
  }
  return null
}

/**
 * Reconciles provider configs and active model immediately after secrets hydration.
 * Auto-populates curated default models for any connected built-in provider key that has no
 * persisted config entry yet (e.g. a legacy `api-key` silently migrated into `provider-keys/deepseek`).
 */
export const reconcileAfterHydration = (
  state: ProvidersState,
  connectedProviderIds: readonly string[]
): {
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly activeModel: string | null
  readonly configChanged: boolean
  readonly activeChanged: boolean
} => {
  const connectedSet = new Set(connectedProviderIds)
  const customIds = new Set(state.customEndpoints.map((e) => e.id))
  let nextProviders: Record<string, ConfiguredProvider> = { ...state.providers }
  let configChanged = false

  for (const id of connectedProviderIds) {
    if (customIds.has(id) || nextProviders[id]) {
      continue
    }
    if (!KNOWN_PROVIDERS[id] && !state.catalog.providers[id]) {
      continue
    }
    const defaults = pickCuratedDefaultModels(id, state.catalog)
    if (defaults.length > 0) {
      nextProviders = {
        ...nextProviders,
        [id]: { id, enabledModels: defaults },
      }
      configChanged = true
    }
  }

  const options = listEnabledModelOptions(
    {
      providers: nextProviders,
      customEndpoints: state.customEndpoints,
      catalog: state.catalog,
      connectedProviderIds,
    },
    connectedSet
  )
  const nextActive = reconcileActiveModel(state.activeModel, options)
  return {
    providers: nextProviders,
    activeModel: nextActive,
    configChanged,
    activeChanged: nextActive !== state.activeModel,
  }
}

export const reconcileAfterConnect = (
  state: ProvidersState,
  providerId: string,
  enabledModels: readonly string[],
  baseUrlOverride: string | undefined,
  connectedProviderIds: readonly string[]
): {
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly activeModel: string | null
} => {
  const existing = state.providers[providerId]
  const resolvedBaseUrl = baseUrlOverride?.trim() || existing?.baseUrlOverride
  const nextProviders: Record<string, ConfiguredProvider> = {
    ...state.providers,
    [providerId]: {
      id: providerId,
      enabledModels,
      ...(resolvedBaseUrl ? { baseUrlOverride: resolvedBaseUrl } : {}),
    },
  }
  const options = listEnabledModelOptions({
    providers: nextProviders,
    customEndpoints: state.customEndpoints,
    catalog: state.catalog,
    connectedProviderIds,
  })
  const preferred =
    state.activeModel && options.some((o) => o.qualifiedId === state.activeModel)
      ? state.activeModel
      : enabledModels[0]
        ? makeQualifiedModelId(providerId, enabledModels[0])
        : (options[0]?.qualifiedId ?? null)
  return {
    providers: nextProviders,
    activeModel: preferred,
  }
}

export const reconcileAfterRemove = (
  state: ProvidersState,
  providerId: string,
  connectedProviderIds: readonly string[]
): {
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly activeModel: string | null
} => {
  const nextProviders = Object.fromEntries(
    Object.entries(state.providers).filter(([id]) => id !== providerId)
  )
  const options = listEnabledModelOptions({
    providers: nextProviders,
    customEndpoints: state.customEndpoints,
    catalog: state.catalog,
    connectedProviderIds,
  })
  return {
    providers: nextProviders,
    activeModel: reconcileActiveModel(state.activeModel, options),
  }
}

export const reconcileAfterToggleModel = (
  state: ProvidersState,
  providerId: string,
  modelId: string,
  enabled: boolean
): {
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly customEndpoints: readonly CustomEndpointConfig[]
  readonly activeModel: string | null
} => {
  const custom = state.customEndpoints.find((e) => e.id === providerId)
  let nextProviders = state.providers
  let nextCustom = state.customEndpoints

  if (custom) {
    const set = new Set(custom.enabledModels)
    if (enabled) {
      set.add(modelId)
    } else {
      set.delete(modelId)
    }
    nextCustom = state.customEndpoints.map((e) =>
      e.id === providerId ? { ...e, enabledModels: [...set] } : e
    )
  } else {
    const existing = state.providers[providerId] ?? { id: providerId, enabledModels: [] }
    const set = new Set(existing.enabledModels)
    if (enabled) {
      set.add(modelId)
    } else {
      set.delete(modelId)
    }
    nextProviders = {
      ...state.providers,
      [providerId]: { ...existing, enabledModels: [...set] },
    }
  }

  const options = listEnabledModelOptions({
    providers: nextProviders,
    customEndpoints: nextCustom,
    catalog: state.catalog,
    connectedProviderIds: state.connectedProviderIds,
  })
  return {
    providers: nextProviders,
    customEndpoints: nextCustom,
    activeModel: reconcileActiveModel(state.activeModel, options),
  }
}

export const reconcileAfterCustomSave = (
  state: ProvidersState,
  nextRecord: CustomEndpointConfig,
  connectedProviderIds: readonly string[]
): {
  readonly customEndpoints: readonly CustomEndpointConfig[]
  readonly activeModel: string | null
} => {
  const existing = state.customEndpoints.find((e) => e.id === nextRecord.id)
  const nextCustom = existing
    ? state.customEndpoints.map((e) => (e.id === nextRecord.id ? nextRecord : e))
    : [...state.customEndpoints, nextRecord]
  const options = listEnabledModelOptions({
    providers: state.providers,
    customEndpoints: nextCustom,
    catalog: state.catalog,
    connectedProviderIds,
  })
  return {
    customEndpoints: nextCustom,
    activeModel: reconcileActiveModel(state.activeModel, options),
  }
}

export const reconcileAfterCustomRemove = (
  state: ProvidersState,
  id: string,
  connectedProviderIds: readonly string[]
): {
  readonly customEndpoints: readonly CustomEndpointConfig[]
  readonly activeModel: string | null
} => {
  const nextCustom = state.customEndpoints.filter((e) => e.id !== id)
  const options = listEnabledModelOptions({
    providers: state.providers,
    customEndpoints: nextCustom,
    catalog: state.catalog,
    connectedProviderIds,
  })
  return {
    customEndpoints: nextCustom,
    activeModel: reconcileActiveModel(state.activeModel, options),
  }
}

export type PersistedCatalogCache = {
  readonly schemaVersion?: number
  readonly etag?: string
  readonly updatedAt: number
  readonly catalog: CatalogSnapshot
}
