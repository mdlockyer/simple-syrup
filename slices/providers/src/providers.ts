import {
  createAnthropicProvider,
  createGeminiInteractionsProvider,
  createGeminiProvider,
  createOpenAICompatProvider,
  createOpenAIResponsesProvider,
  createProviderRouter,
  type ModelId,
  type ModelProvider,
  type ModelSpec,
  type ResolvedModelRoute,
} from '@deepseek-chat/lib-agent'
import type { HttpFetch, KeyValueStore } from '@deepseek-chat/spine/ports'
import {
  FEATURED_PROVIDER_ORDER,
  KNOWN_PROVIDERS,
  catalogModelToSpec,
  findCatalogModel,
  makeQualifiedModelId,
  parseLiveModelsDevCatalog,
  parseQualifiedModelId,
  pickCuratedDefaultModels,
  resolveProviderBaseUrl,
  resolveProviderWire,
} from './catalog.js'
import { MODELS_DEV_SNAPSHOT } from './catalogSnapshot.js'
import { detectProviderFromKey, verifyProviderEndpoint } from './detect.js'
import type {
  CatalogSnapshot,
  ConfiguredProvider,
  CustomEndpointConfig,
  EnabledModelOption,
  KeyDetectionResult,
  ProbeAndSaveCustomEndpointParams,
  ProbeAndSaveCustomEndpointResult,
  ProviderSecretStore,
  ProviderVerifyResult,
  ProvidersState,
  WireFormat,
} from './types.js'

const BYOK_ENABLED_KEY = 'chat-demo:byok-enabled'
const BYOK_CONFIG_KEY = 'chat-demo:byok-config'
const BYOK_ACTIVE_MODEL_KEY = 'chat-demo:byok-active-model'
const BYOK_CATALOG_CACHE_KEY = 'chat-demo:byok-catalog-cache'
const BYOK_WEB_KEYS_PREFIX = 'chat-demo:byok-key:'

const MODELS_DEV_URL = 'https://models.dev/api.json'
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000
const CATALOG_SCHEMA_VERSION = 3

type PersistedConfig = {
  readonly providers: Record<string, ConfiguredProvider>
  readonly customEndpoints: CustomEndpointConfig[]
}

type PersistedCatalogCache = {
  readonly schemaVersion?: number
  readonly etag?: string
  readonly updatedAt: number
  readonly catalog: CatalogSnapshot
}

const readJson = <T>(store: KeyValueStore, key: string): T | null => {
  const raw = store.get(key)
  if (!raw) {
    return null
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const sanitizeId = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'custom'

export type ProvidersControllerDeps = {
  readonly store: KeyValueStore
  readonly fetch: HttpFetch
  readonly secrets?: ProviderSecretStore | null
  readonly isDeepSeekConfigured?: () => boolean
  readonly openExternal?: (url: string) => Promise<void>
  readonly now?: () => number
}

export type ProvidersController = {
  readonly getState: () => ProvidersState
  readonly subscribe: (listener: () => void) => () => void
  readonly hydrate: () => Promise<void>
  readonly setEnabled: (enabled: boolean) => void
  readonly setActiveModel: (qualifiedId: string | null) => void
  readonly detectProviderFromKey: (rawKey: string) => KeyDetectionResult
  readonly verifyAndConnectProvider: (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string; readonly signal?: AbortSignal }
  ) => Promise<ProviderVerifyResult>
  readonly removeProvider: (providerId: string) => Promise<void>
  readonly toggleModel: (providerId: string, modelId: string, enabled: boolean) => void
  readonly setProviderBaseUrl: (providerId: string, baseUrl: string) => void
  readonly probeCustomEndpoint: (params: {
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly apiKey?: string | null
    readonly endpointId?: string
    readonly signal?: AbortSignal
  }) => Promise<ProviderVerifyResult>
  readonly saveCustomEndpoint: (
    config: Omit<CustomEndpointConfig, 'id'> & { readonly id?: string },
    apiKey?: string | null
  ) => Promise<CustomEndpointConfig>
  readonly probeAndSaveCustomEndpoint: (
    params: ProbeAndSaveCustomEndpointParams
  ) => Promise<ProbeAndSaveCustomEndpointResult>
  readonly removeCustomEndpoint: (id: string) => Promise<void>
  readonly refreshCatalog: (force?: boolean) => Promise<boolean>
  readonly listEnabledModelOptions: () => readonly EnabledModelOption[]
  readonly createRouter: (primary: ModelProvider) => ModelProvider
  readonly openExternal: (url: string) => Promise<void>
  readonly dispose: () => void
}

export const createProvidersController = (deps: ProvidersControllerDeps): ProvidersController => {
  const now = deps.now ?? Date.now
  const listeners = new Set<() => void>()
  const apiKeys = new Map<string, string>()
  const adapterCache = new Map<string, ModelProvider>()
  const responsesSummaryUnsupported = new Set<string>()
  let catalogAbort: AbortController | null = null
  let catalogEtag: string | undefined
  let disposed = false

  const summaryCacheKey = (providerId: string, baseUrl: string): string =>
    `${providerId}\n${baseUrl.replace(/\/+$/, '')}`

  const clearSummaryUnsupportedFor = (providerId: string): void => {
    const prefix = `${providerId}\n`
    for (const key of [...responsesSummaryUnsupported]) {
      if (key.startsWith(prefix)) {
        responsesSummaryUnsupported.delete(key)
      }
    }
  }

  const loadPersistedConfig = (): PersistedConfig => {
    const parsed = readJson<Partial<PersistedConfig>>(deps.store, BYOK_CONFIG_KEY)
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
            (e.wire === 'openai' ||
              e.wire === 'openai-responses' ||
              e.wire === 'anthropic' ||
              e.wire === 'gemini-interactions' ||
              e.wire === 'gemini') &&
            Array.isArray(e.enabledModels)
        )
      : []
    return { providers, customEndpoints }
  }

  const loadCachedCatalog = (): { catalog: CatalogSnapshot; updatedAt: number | null } => {
    const cached = readJson<PersistedCatalogCache>(deps.store, BYOK_CATALOG_CACHE_KEY)
    if (
      cached?.schemaVersion === CATALOG_SCHEMA_VERSION &&
      cached.catalog?.providers &&
      typeof cached.updatedAt === 'number'
    ) {
      catalogEtag = cached.etag
      return { catalog: cached.catalog, updatedAt: cached.updatedAt }
    }
    return { catalog: MODELS_DEV_SNAPSHOT, updatedAt: null }
  }

  const initialConfig = loadPersistedConfig()
  const initialCatalog = loadCachedCatalog()

  // Hydrate web keys synchronously when no desktop secret store is injected.
  if (!deps.secrets) {
    for (const id of [
      ...Object.keys(initialConfig.providers),
      ...initialConfig.customEndpoints.map((e) => e.id),
    ]) {
      const stored = deps.store.get(`${BYOK_WEB_KEYS_PREFIX}${id}`)?.trim()
      if (stored) {
        apiKeys.set(id, stored)
      }
    }
  }

  let state: ProvidersState = {
    ready: !deps.secrets,
    enabled: deps.store.get(BYOK_ENABLED_KEY) === 'true',
    activeModel: deps.store.get(BYOK_ACTIVE_MODEL_KEY) || null,
    connectedProviderIds: [...apiKeys.keys()].sort(),
    providers: initialConfig.providers,
    customEndpoints: initialConfig.customEndpoints,
    catalog: initialCatalog.catalog,
    catalogUpdatedAt: initialCatalog.updatedAt,
  }

  const emit = () => {
    if (disposed) {
      return
    }
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const setState = (
    patch: Partial<ProvidersState>,
    invalidateAdapters: 'all' | 'none' | string = 'all'
  ) => {
    if (invalidateAdapters === 'all') {
      adapterCache.clear()
    } else if (invalidateAdapters !== 'none') {
      adapterCache.delete(invalidateAdapters)
    }
    state = { ...state, ...patch }
    emit()
  }

  const persistConfig = (
    providers: Readonly<Record<string, ConfiguredProvider>>,
    customEndpoints: readonly CustomEndpointConfig[]
  ) => {
    deps.store.set(BYOK_CONFIG_KEY, JSON.stringify({ providers, customEndpoints }))
  }

  const writeSecret = async (providerId: string, key: string | null): Promise<void> => {
    const cleaned = key?.trim() || null
    const previous = apiKeys.get(providerId) ?? null
    if (deps.secrets) {
      await deps.secrets.set(providerId, cleaned)
    } else if (cleaned) {
      deps.store.set(`${BYOK_WEB_KEYS_PREFIX}${providerId}`, cleaned)
    } else {
      deps.store.set(`${BYOK_WEB_KEYS_PREFIX}${providerId}`, null)
    }
    if (cleaned) {
      apiKeys.set(providerId, cleaned)
    } else {
      apiKeys.delete(providerId)
    }
    if (cleaned !== previous) {
      clearSummaryUnsupportedFor(providerId)
    }
  }

  const getCustomEndpoint = (providerId: string): CustomEndpointConfig | undefined =>
    state.customEndpoints.find((e) => e.id === providerId)

  const getOrCreateAdapter = (providerId: string): ModelProvider | null => {
    const cached = adapterCache.get(providerId)
    if (cached) {
      return cached
    }

    const custom = getCustomEndpoint(providerId)
    if (custom) {
      const models: ModelSpec[] = custom.enabledModels.map((modelId) => {
        const matched = findCatalogModel(state.catalog, modelId, custom.wire)
        if (matched) {
          return {
            ...catalogModelToSpec(custom.id, matched),
            id: modelId,
            label: matched.name || modelId,
          }
        }
        return {
          id: modelId,
          provider: custom.id,
          label: modelId,
          contextWindow: 128_000,
          maxOutputTokens: 64_000,
          capabilities: {
            thinking: false,
            vision: true,
            documents: false,
            tools: true,
            promptCaching: false,
            deferredTools: false,
          },
        }
      })
      const adapter =
        custom.wire === 'anthropic'
          ? createAnthropicProvider({
              id: custom.id,
              label: custom.name,
              baseUrl: custom.baseUrl,
              fetch: deps.fetch,
              getApiKey: () => apiKeys.get(custom.id) ?? null,
              models,
            })
          : custom.wire === 'openai-responses'
            ? createOpenAIResponsesProvider({
                id: custom.id,
                label: custom.name,
                baseUrl: custom.baseUrl,
                fetch: deps.fetch,
                getApiKey: () => apiKeys.get(custom.id) ?? null,
                models,
                allowEmptyKey: custom.allowEmptyKey,
                initialSummaryUnsupported: responsesSummaryUnsupported.has(
                  summaryCacheKey(custom.id, custom.baseUrl)
                ),
                onSummaryUnsupported: () => {
                  responsesSummaryUnsupported.add(summaryCacheKey(custom.id, custom.baseUrl))
                },
              })
            : custom.wire === 'gemini-interactions'
              ? createGeminiInteractionsProvider({
                  id: custom.id,
                  label: custom.name,
                  baseUrl: custom.baseUrl,
                  fetch: deps.fetch,
                  getApiKey: () => apiKeys.get(custom.id) ?? null,
                  models,
                  allowEmptyKey: custom.allowEmptyKey,
                })
              : custom.wire === 'gemini'
                ? createGeminiProvider({
                    id: custom.id,
                    label: custom.name,
                    baseUrl: custom.baseUrl,
                    fetch: deps.fetch,
                    getApiKey: () => apiKeys.get(custom.id) ?? null,
                    models,
                    allowEmptyKey: custom.allowEmptyKey,
                  })
                : createOpenAICompatProvider({
                    id: custom.id,
                    label: custom.name,
                    baseUrl: custom.baseUrl,
                    fetch: deps.fetch,
                    getApiKey: () => apiKeys.get(custom.id) ?? null,
                    models,
                    allowEmptyKey: custom.allowEmptyKey,
                  })
      adapterCache.set(providerId, adapter)
      return adapter
    }

    if (!apiKeys.has(providerId)) {
      return null
    }
    const configured = state.providers[providerId]
    const baseUrl = resolveProviderBaseUrl(providerId, state.catalog, configured?.baseUrlOverride)
    if (!baseUrl) {
      return null
    }
    const wire = resolveProviderWire(providerId, state.catalog)
    const catalogProvider = state.catalog.providers[providerId]
    const label = KNOWN_PROVIDERS[providerId]?.name ?? catalogProvider?.name ?? providerId
    const models = (catalogProvider?.models ?? []).map((m) => catalogModelToSpec(providerId, m))
    const adapter =
      wire === 'anthropic'
        ? createAnthropicProvider({
            id: providerId,
            label,
            baseUrl,
            fetch: deps.fetch,
            getApiKey: () => apiKeys.get(providerId) ?? null,
            models,
            extraHeaders: KNOWN_PROVIDERS[providerId]?.extraHeaders,
          })
        : wire === 'openai-responses'
          ? createOpenAIResponsesProvider({
              id: providerId,
              label,
              baseUrl,
              fetch: deps.fetch,
              getApiKey: () => apiKeys.get(providerId) ?? null,
              models,
              extraHeaders: KNOWN_PROVIDERS[providerId]?.extraHeaders,
              initialSummaryUnsupported: responsesSummaryUnsupported.has(
                summaryCacheKey(providerId, baseUrl)
              ),
              onSummaryUnsupported: () => {
                responsesSummaryUnsupported.add(summaryCacheKey(providerId, baseUrl))
              },
            })
          : wire === 'gemini-interactions'
            ? createGeminiInteractionsProvider({
                id: providerId,
                label,
                baseUrl,
                fetch: deps.fetch,
                getApiKey: () => apiKeys.get(providerId) ?? null,
                models,
                extraHeaders: KNOWN_PROVIDERS[providerId]?.extraHeaders,
              })
            : wire === 'gemini'
              ? createGeminiProvider({
                  id: providerId,
                  label,
                  baseUrl,
                  fetch: deps.fetch,
                  getApiKey: () => apiKeys.get(providerId) ?? null,
                  models,
                  extraHeaders: KNOWN_PROVIDERS[providerId]?.extraHeaders,
                })
              : createOpenAICompatProvider({
                  id: providerId,
                  label,
                  baseUrl,
                  fetch: deps.fetch,
                  getApiKey: () => apiKeys.get(providerId) ?? null,
                  models,
                  extraHeaders: KNOWN_PROVIDERS[providerId]?.extraHeaders,
                })
    adapterCache.set(providerId, adapter)
    return adapter
  }

  const refreshCatalog = async (force = false): Promise<boolean> => {
    if (disposed || (!force && !state.enabled)) {
      return false
    }
    if (
      !force &&
      state.catalogUpdatedAt !== null &&
      now() - state.catalogUpdatedAt < CATALOG_TTL_MS
    ) {
      return false
    }
    catalogAbort?.abort()
    const controller = new AbortController()
    catalogAbort = controller
    try {
      const response = await deps.fetch(MODELS_DEV_URL, {
        method: 'GET',
        headers: catalogEtag ? { 'If-None-Match': catalogEtag } : {},
        signal: controller.signal,
      })
      if (response.status === 304) {
        const updatedAt = now()
        deps.store.set(
          BYOK_CATALOG_CACHE_KEY,
          JSON.stringify({
            schemaVersion: CATALOG_SCHEMA_VERSION,
            etag: catalogEtag,
            updatedAt,
            catalog: state.catalog,
          })
        )
        setState({ catalogUpdatedAt: updatedAt }, 'none')
        return false
      }
      if (!response.ok) {
        return false
      }
      const raw: unknown = await response.json()
      const nextCatalog = parseLiveModelsDevCatalog(raw, state.catalog)
      const nextEtag = response.headers.get('etag') ?? undefined
      const updatedAt = now()
      catalogEtag = nextEtag
      deps.store.set(
        BYOK_CATALOG_CACHE_KEY,
        JSON.stringify({
          schemaVersion: CATALOG_SCHEMA_VERSION,
          etag: nextEtag,
          updatedAt,
          catalog: nextCatalog,
        })
      )
      setState({ catalog: nextCatalog, catalogUpdatedAt: updatedAt })
      return true
    } catch {
      return false
    } finally {
      if (catalogAbort === controller) {
        catalogAbort = null
      }
    }
  }

  const hydrate = async (): Promise<void> => {
    if (deps.secrets) {
      try {
        const ids = await deps.secrets.listIds()
        await Promise.all(
          ids.map(async (id) => {
            try {
              const key = await deps.secrets?.get(id)
              if (key?.trim()) {
                apiKeys.set(id, key.trim())
              }
            } catch {
              // Ignore unreadable single key so hydration never blocks boot.
            }
          })
        )
      } catch {
        // Ignore secret-store list failures so hydration never blocks boot.
      }
      setState({
        ready: true,
        connectedProviderIds: [...apiKeys.keys()].sort(),
      })
    }
    if (state.enabled) {
      void refreshCatalog(false)
    }
  }

  const setEnabled = (enabled: boolean): void => {
    if (enabled) {
      deps.store.set(BYOK_ENABLED_KEY, 'true')
    } else {
      deps.store.set(BYOK_ENABLED_KEY, null)
    }
    setState({ enabled }, 'none')
    if (enabled) {
      void refreshCatalog(false)
    }
  }

  const setActiveModel = (qualifiedId: string | null): void => {
    const cleaned = qualifiedId?.trim() || null
    if (cleaned) {
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, cleaned)
    } else {
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, null)
    }
    setState({ activeModel: cleaned }, 'none')
  }

  const verifyAndConnectProvider = async (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string; readonly signal?: AbortSignal }
  ): Promise<ProviderVerifyResult> => {
    const existing = state.providers[providerId]
    const baseUrl = resolveProviderBaseUrl(
      providerId,
      state.catalog,
      options?.baseUrlOverride ?? existing?.baseUrlOverride
    )
    if (!baseUrl) {
      return { kind: 'failed', message: `Unknown provider endpoint for ${providerId}` }
    }
    const wire = resolveProviderWire(providerId, state.catalog)
    const result = await verifyProviderEndpoint({
      fetchFn: deps.fetch,
      providerId,
      baseUrl,
      wire,
      apiKey,
      signal: options?.signal,
    })
    if (result.kind !== 'valid') {
      return result
    }

    await writeSecret(providerId, apiKey)
    const enabledModels =
      existing && existing.enabledModels.length > 0
        ? existing.enabledModels
        : pickCuratedDefaultModels(providerId, state.catalog, result.availableModelIds)

    const nextProviders: Record<string, ConfiguredProvider> = {
      ...state.providers,
      [providerId]: {
        id: providerId,
        enabledModels,
        ...(options?.baseUrlOverride?.trim()
          ? { baseUrlOverride: options.baseUrlOverride.trim() }
          : existing?.baseUrlOverride
            ? { baseUrlOverride: existing.baseUrlOverride }
            : {}),
      },
    }
    persistConfig(nextProviders, state.customEndpoints)

    // If the user has no active BYOK model yet and DeepSeek isn't configured, select the first model.
    let nextActive = state.activeModel
    if (
      !nextActive &&
      enabledModels[0] &&
      deps.isDeepSeekConfigured &&
      !deps.isDeepSeekConfigured()
    ) {
      nextActive = makeQualifiedModelId(providerId, enabledModels[0])
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, nextActive)
    }

    setState(
      {
        providers: nextProviders,
        connectedProviderIds: [...apiKeys.keys()].sort(),
        activeModel: nextActive,
      },
      providerId
    )
    return result
  }

  const removeProvider = async (providerId: string): Promise<void> => {
    await writeSecret(providerId, null)
    clearSummaryUnsupportedFor(providerId)
    const nextProviders = Object.fromEntries(
      Object.entries(state.providers).filter(([id]) => id !== providerId)
    )
    persistConfig(nextProviders, state.customEndpoints)

    const activeParsed = state.activeModel ? parseQualifiedModelId(state.activeModel) : null
    let nextActive = state.activeModel
    if (activeParsed?.providerId === providerId) {
      nextActive = null
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, null)
    }
    setState(
      {
        providers: nextProviders,
        connectedProviderIds: [...apiKeys.keys()].sort(),
        activeModel: nextActive,
      },
      providerId
    )
  }

  const clearActiveIfDisabled = (
    providerId: string,
    modelId: string,
    enabled: boolean
  ): string | null => {
    let nextActive = state.activeModel
    if (!enabled && nextActive === makeQualifiedModelId(providerId, modelId)) {
      nextActive = null
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, null)
    }
    return nextActive
  }

  const toggleModel = (providerId: string, modelId: string, enabled: boolean): void => {
    const custom = getCustomEndpoint(providerId)
    if (custom) {
      const set = new Set(custom.enabledModels)
      if (enabled) {
        set.add(modelId)
      } else {
        set.delete(modelId)
      }
      const nextCustom = state.customEndpoints.map((e) =>
        e.id === providerId ? { ...e, enabledModels: [...set] } : e
      )
      persistConfig(state.providers, nextCustom)
      const nextActive = clearActiveIfDisabled(providerId, modelId, enabled)
      setState({ customEndpoints: nextCustom, activeModel: nextActive }, providerId)
      return
    }

    const existing = state.providers[providerId] ?? { id: providerId, enabledModels: [] }
    const set = new Set(existing.enabledModels)
    if (enabled) {
      set.add(modelId)
    } else {
      set.delete(modelId)
    }
    const nextProviders = {
      ...state.providers,
      [providerId]: { ...existing, enabledModels: [...set] },
    }
    persistConfig(nextProviders, state.customEndpoints)

    const nextActive = clearActiveIfDisabled(providerId, modelId, enabled)
    setState({ providers: nextProviders, activeModel: nextActive }, providerId)
  }

  const setProviderBaseUrl = (providerId: string, baseUrl: string): void => {
    const existing = state.providers[providerId] ?? { id: providerId, enabledModels: [] }
    const cleaned = baseUrl.trim()
    if ((existing.baseUrlOverride ?? '') !== cleaned) {
      clearSummaryUnsupportedFor(providerId)
    }
    const nextProviders: Record<string, ConfiguredProvider> = {
      ...state.providers,
      [providerId]: {
        id: providerId,
        enabledModels: existing.enabledModels,
        ...(cleaned ? { baseUrlOverride: cleaned } : {}),
      },
    }
    persistConfig(nextProviders, state.customEndpoints)
    setState({ providers: nextProviders }, providerId)
  }

  const probeCustomEndpoint = async ({
    baseUrl,
    wire,
    apiKey,
    endpointId,
    signal,
  }: {
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly apiKey?: string | null
    readonly endpointId?: string
    readonly signal?: AbortSignal
  }): Promise<ProviderVerifyResult> => {
    const resolvedKey =
      apiKey !== undefined ? apiKey : endpointId ? (apiKeys.get(endpointId) ?? null) : null
    return verifyProviderEndpoint({
      fetchFn: deps.fetch,
      baseUrl,
      wire,
      apiKey: resolvedKey,
      allowEmptyKey: true,
      signal,
    })
  }

  const saveCustomEndpoint = async (
    config: Omit<CustomEndpointConfig, 'id'> & { readonly id?: string },
    apiKey?: string | null
  ): Promise<CustomEndpointConfig> => {
    const baseId = config.id ? sanitizeId(config.id) : `custom-${sanitizeId(config.name)}`
    let id = baseId
    if (!config.id) {
      let n = 2
      while (
        state.customEndpoints.some((e) => e.id === id) ||
        Boolean(KNOWN_PROVIDERS[id]) ||
        id === 'deepseek'
      ) {
        id = `${baseId}-${n++}`
      }
    }
    const existing = state.customEndpoints.find((e) => e.id === id)
    const nextRecord: CustomEndpointConfig = {
      id,
      name: config.name.trim() || id,
      baseUrl: config.baseUrl.trim().replace(/\/+$/, ''),
      wire: config.wire,
      allowEmptyKey: config.allowEmptyKey,
      enabledModels: [...new Set(config.enabledModels.map((m) => m.trim()).filter(Boolean))],
      discoveredModels: [...new Set(config.discoveredModels.map((m) => m.trim()).filter(Boolean))],
    }
    if (existing && existing.baseUrl !== nextRecord.baseUrl) {
      clearSummaryUnsupportedFor(id)
    }
    if (apiKey !== undefined) {
      await writeSecret(id, apiKey)
    }
    const nextCustom = existing
      ? state.customEndpoints.map((e) => (e.id === id ? nextRecord : e))
      : [...state.customEndpoints, nextRecord]
    persistConfig(state.providers, nextCustom)

    const activeParsed = state.activeModel ? parseQualifiedModelId(state.activeModel) : null
    let nextActive = state.activeModel
    if (
      activeParsed?.providerId === id &&
      (!nextRecord.enabledModels.includes(activeParsed.modelId) ||
        (!nextRecord.allowEmptyKey && !apiKeys.has(id)))
    ) {
      nextActive = null
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, null)
    }

    setState(
      {
        customEndpoints: nextCustom,
        connectedProviderIds: [...apiKeys.keys()].sort(),
        activeModel: nextActive,
      },
      id
    )
    return nextRecord
  }

  const probeAndSaveCustomEndpoint = async (
    params: ProbeAndSaveCustomEndpointParams
  ): Promise<ProbeAndSaveCustomEndpointResult> => {
    const existing = params.id ? getCustomEndpoint(params.id) : undefined
    const trimmedKey = params.apiKey?.trim() ?? ''
    const manual = (params.manualModels ?? []).map((m) => m.trim()).filter(Boolean)
    const probe = await probeCustomEndpoint({
      baseUrl: params.baseUrl,
      wire: params.wire,
      ...(trimmedKey
        ? { apiKey: trimmedKey }
        : existing
          ? { endpointId: existing.id }
          : { apiKey: null }),
      signal: params.signal,
    })
    const discovered = probe.kind === 'valid' ? (probe.availableModelIds ?? []) : []
    const enabledModels = manual.length > 0 ? manual : discovered.slice(0, 5)
    if (probe.kind !== 'valid' && enabledModels.length === 0) {
      return probe
    }
    const allowEmptyKey = trimmedKey ? false : existing ? existing.allowEmptyKey : true
    const endpoint = await saveCustomEndpoint(
      {
        ...(existing ? { id: existing.id } : {}),
        name: params.name.trim() || 'Custom Endpoint',
        baseUrl: params.baseUrl.trim(),
        wire: params.wire,
        allowEmptyKey,
        enabledModels,
        discoveredModels: probe.kind === 'valid' ? discovered : (existing?.discoveredModels ?? []),
      },
      trimmedKey ? trimmedKey : existing ? undefined : null
    )
    return { kind: 'saved', endpoint }
  }

  const removeCustomEndpoint = async (id: string): Promise<void> => {
    await writeSecret(id, null)
    clearSummaryUnsupportedFor(id)
    const nextCustom = state.customEndpoints.filter((e) => e.id !== id)
    persistConfig(state.providers, nextCustom)
    const activeParsed = state.activeModel ? parseQualifiedModelId(state.activeModel) : null
    let nextActive = state.activeModel
    if (activeParsed?.providerId === id) {
      nextActive = null
      deps.store.set(BYOK_ACTIVE_MODEL_KEY, null)
    }
    setState(
      {
        customEndpoints: nextCustom,
        connectedProviderIds: [...apiKeys.keys()].sort(),
        activeModel: nextActive,
      },
      id
    )
  }

  const listEnabledModelOptions = (): readonly EnabledModelOption[] => {
    const options: EnabledModelOption[] = []
    for (const providerId of FEATURED_PROVIDER_ORDER) {
      if (!apiKeys.has(providerId)) {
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
      if (!custom.allowEmptyKey && !apiKeys.has(custom.id)) {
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

  const resolveQualifiedRoute = (publicModelId: ModelId): ResolvedModelRoute | null => {
    if (!state.enabled) {
      return null
    }
    const parsed = parseQualifiedModelId(publicModelId)
    if (!parsed || parsed.providerId === 'deepseek') {
      return null
    }
    const adapter = getOrCreateAdapter(parsed.providerId)
    if (!adapter || !adapter.isConfigured()) {
      return null
    }
    return {
      provider: adapter,
      wireModelId: parsed.modelId,
      publicModelId,
    }
  }

  const createRouter = (primary: ModelProvider): ModelProvider =>
    createProviderRouter({
      primary,
      resolveActive: () => {
        if (!state.enabled || !state.activeModel) {
          return null
        }
        return resolveQualifiedRoute(state.activeModel)
      },
      resolveModel: (publicModelId) => resolveQualifiedRoute(publicModelId),
    })

  // Listen to cross-window KV changes (desktop Settings window bridge).
  const unsubStore = deps.store.subscribe?.((key) => {
    if (key === BYOK_ENABLED_KEY) {
      setState({ enabled: deps.store.get(BYOK_ENABLED_KEY) === 'true' }, 'none')
    } else if (key === BYOK_ACTIVE_MODEL_KEY) {
      setState({ activeModel: deps.store.get(BYOK_ACTIVE_MODEL_KEY) || null }, 'none')
    } else if (key === BYOK_CONFIG_KEY) {
      const next = loadPersistedConfig()
      setState({ providers: next.providers, customEndpoints: next.customEndpoints }, 'all')
    }
  })

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    hydrate,
    setEnabled,
    setActiveModel,
    detectProviderFromKey,
    verifyAndConnectProvider,
    removeProvider,
    toggleModel,
    setProviderBaseUrl,
    probeCustomEndpoint,
    saveCustomEndpoint,
    probeAndSaveCustomEndpoint,
    removeCustomEndpoint,
    refreshCatalog,
    listEnabledModelOptions,
    createRouter,
    openExternal:
      deps.openExternal ??
      (async (url) => {
        if (typeof window !== 'undefined') {
          window.open(url, '_blank', 'noopener,noreferrer')
        }
      }),
    dispose: () => {
      disposed = true
      catalogAbort?.abort()
      catalogAbort = null
      unsubStore?.()
      listeners.clear()
      adapterCache.clear()
      responsesSummaryUnsupported.clear()
      apiKeys.clear()
    },
  }
}
