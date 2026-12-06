import {
  createAnthropicProvider,
  createDeepSeekProvider,
  createGeminiInteractionsProvider,
  createGeminiProvider,
  createOpenAICompatProvider,
  createOpenAIResponsesProvider,
  createProviderRouter,
  type ModelId,
  type ModelProvider,
  type ModelSpec,
  type ResolvedModelRoute,
} from '@simple-syrup/lib-agent'
import type { HttpFetch, KeyValueStore } from '@simple-syrup/spine/ports'
import {
  CATALOG_SCHEMA_VERSION,
  KNOWN_PROVIDERS,
  MODELS_DEV_SNAPSHOT,
  PROVIDERS_ACTIVE_MODEL_KEY,
  PROVIDERS_CATALOG_CACHE_KEY,
  PROVIDERS_CONFIG_KEY,
  allocateCustomEndpointId,
  catalogModelToSpec,
  detectProviderFromKey,
  ensureBuiltinCatalogProviders,
  findCatalogModel,
  listEnabledModelOptions,
  maskProviderKey,
  parseLiveModelsDevCatalog,
  parsePersistedConfig,
  pickCuratedDefaultModels,
  reconcileAfterConnect,
  reconcileAfterCustomRemove,
  reconcileAfterCustomSave,
  reconcileAfterHydration,
  reconcileAfterRemove,
  reconcileAfterToggleModel,
  resolveProviderBaseUrl,
  resolveProviderWire,
  resolveRouteTarget,
  type CatalogSnapshot,
  type ConfiguredProvider,
  type CustomEndpointConfig,
  type EnabledModelOption,
  type KeyDetectionResult,
  type PersistedCatalogCache,
  type ProbeAndSaveCustomEndpointParams,
  type ProbeAndSaveCustomEndpointResult,
  type ProviderSecretStore,
  type ProviderVerifyResult,
  type ProvidersState,
  type WireFormat,
} from '../../kernel/index.js'
import { verifyProviderEndpoint } from './verify.js'

const MODELS_DEV_URL = 'https://models.dev/api.json'
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000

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

export type ProvidersControllerDeps = {
  readonly store: KeyValueStore
  readonly fetch: HttpFetch
  readonly secrets: ProviderSecretStore
  readonly openExternal?: (url: string) => Promise<void>
  readonly now?: () => number
}

export type ProvidersController = {
  readonly getState: () => ProvidersState
  readonly subscribe: (listener: () => void) => () => void
  readonly hydrate: () => Promise<void>
  readonly setActiveModel: (qualifiedId: string | null) => void
  readonly detectProviderFromKey: (rawKey: string) => KeyDetectionResult
  readonly verifyAndConnectProvider: (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string; readonly signal?: AbortSignal }
  ) => Promise<ProviderVerifyResult>
  readonly verifyProvider: (
    providerId: string,
    options?: { readonly signal?: AbortSignal }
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
  readonly createRouter: () => ModelProvider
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

  const loadCachedCatalog = (): { catalog: CatalogSnapshot; updatedAt: number | null } => {
    const cached = readJson<PersistedCatalogCache>(deps.store, PROVIDERS_CATALOG_CACHE_KEY)
    if (
      cached?.schemaVersion === CATALOG_SCHEMA_VERSION &&
      cached.catalog?.providers &&
      typeof cached.updatedAt === 'number'
    ) {
      catalogEtag = cached.etag
      return { catalog: ensureBuiltinCatalogProviders(cached.catalog), updatedAt: cached.updatedAt }
    }
    return { catalog: ensureBuiltinCatalogProviders(MODELS_DEV_SNAPSHOT), updatedAt: null }
  }

  const initialConfig = parsePersistedConfig(deps.store.get(PROVIDERS_CONFIG_KEY))
  const initialCatalog = loadCachedCatalog()

  let state: ProvidersState = {
    ready: false,
    activeModel: deps.store.get(PROVIDERS_ACTIVE_MODEL_KEY) || null,
    connectedProviderIds: [],
    keyHints: {},
    providers: initialConfig.providers,
    customEndpoints: initialConfig.customEndpoints,
    catalog: initialCatalog.catalog,
    catalogUpdatedAt: initialCatalog.updatedAt,
  }

  const buildKeyHints = (): Readonly<Record<string, string>> => {
    const hints: Record<string, string> = {}
    for (const [id, key] of apiKeys.entries()) {
      hints[id] = maskProviderKey(key)
    }
    return hints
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
    deps.store.set(PROVIDERS_CONFIG_KEY, JSON.stringify({ providers, customEndpoints }))
  }

  const persistActiveModel = (activeModel: string | null) => {
    deps.store.set(PROVIDERS_ACTIVE_MODEL_KEY, activeModel)
  }

  const writeSecret = async (providerId: string, key: string | null): Promise<void> => {
    const cleaned = key?.trim() || null
    const previous = apiKeys.get(providerId) ?? null
    await deps.secrets.set(providerId, cleaned)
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

  const buildAdapter = (params: {
    readonly id: string
    readonly label: string
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly models: readonly ModelSpec[]
    readonly allowEmptyKey?: boolean
    readonly extraHeaders?: Readonly<Record<string, string>>
    readonly billingUrl?: string
  }): ModelProvider => {
    const getApiKey = () => apiKeys.get(params.id) ?? null
    switch (params.wire) {
      case 'deepseek':
        return createDeepSeekProvider({
          fetch: deps.fetch,
          baseUrl: params.baseUrl,
          getApiKey,
          models: params.models.length > 0 ? params.models : undefined,
          billingUrl: params.billingUrl,
        })
      case 'anthropic':
        return createAnthropicProvider({
          id: params.id,
          label: params.label,
          baseUrl: params.baseUrl,
          fetch: deps.fetch,
          getApiKey,
          models: params.models,
          extraHeaders: params.extraHeaders,
          billingUrl: params.billingUrl,
        })
      case 'openai-responses':
        return createOpenAIResponsesProvider({
          id: params.id,
          label: params.label,
          baseUrl: params.baseUrl,
          fetch: deps.fetch,
          getApiKey,
          models: params.models,
          allowEmptyKey: params.allowEmptyKey,
          extraHeaders: params.extraHeaders,
          billingUrl: params.billingUrl,
          initialSummaryUnsupported: responsesSummaryUnsupported.has(
            summaryCacheKey(params.id, params.baseUrl)
          ),
          onSummaryUnsupported: () => {
            responsesSummaryUnsupported.add(summaryCacheKey(params.id, params.baseUrl))
          },
        })
      case 'gemini-interactions':
        return createGeminiInteractionsProvider({
          id: params.id,
          label: params.label,
          baseUrl: params.baseUrl,
          fetch: deps.fetch,
          getApiKey,
          models: params.models,
          allowEmptyKey: params.allowEmptyKey,
          extraHeaders: params.extraHeaders,
          billingUrl: params.billingUrl,
        })
      case 'gemini':
        return createGeminiProvider({
          id: params.id,
          label: params.label,
          baseUrl: params.baseUrl,
          fetch: deps.fetch,
          getApiKey,
          models: params.models,
          allowEmptyKey: params.allowEmptyKey,
          extraHeaders: params.extraHeaders,
          billingUrl: params.billingUrl,
        })
      case 'openai':
        return createOpenAICompatProvider({
          id: params.id,
          label: params.label,
          baseUrl: params.baseUrl,
          fetch: deps.fetch,
          getApiKey,
          models: params.models,
          allowEmptyKey: params.allowEmptyKey,
          extraHeaders: params.extraHeaders,
          billingUrl: params.billingUrl,
        })
    }
  }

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
      const adapter = buildAdapter({
        id: custom.id,
        label: custom.name,
        baseUrl: custom.baseUrl,
        wire: custom.wire,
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
    const meta = KNOWN_PROVIDERS[providerId]
    const label = meta?.name ?? catalogProvider?.name ?? providerId
    const models = (catalogProvider?.models ?? []).map((m) => catalogModelToSpec(providerId, m))
    const adapter = buildAdapter({
      id: providerId,
      label,
      baseUrl,
      wire,
      models,
      extraHeaders: meta?.extraHeaders,
      billingUrl: meta?.billingUrl,
    })
    adapterCache.set(providerId, adapter)
    return adapter
  }

  const refreshCatalog = async (force = false): Promise<boolean> => {
    if (disposed) {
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
          PROVIDERS_CATALOG_CACHE_KEY,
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
        PROVIDERS_CATALOG_CACHE_KEY,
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
    try {
      const ids = await deps.secrets.listIds()
      await Promise.all(
        ids.map(async (id) => {
          try {
            const key = await deps.secrets.get(id)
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

    const connectedIds = [...apiKeys.keys()].sort()
    const reconciled = reconcileAfterHydration(state, connectedIds)
    if (reconciled.configChanged) {
      persistConfig(reconciled.providers, state.customEndpoints)
    }
    if (reconciled.activeChanged) {
      persistActiveModel(reconciled.activeModel)
    }
    setState({
      ready: true,
      connectedProviderIds: connectedIds,
      keyHints: buildKeyHints(),
      providers: reconciled.providers,
      activeModel: reconciled.activeModel,
    })
    if (connectedIds.length > 0 || state.customEndpoints.length > 0) {
      void refreshCatalog(false)
    }
  }

  const setActiveModel = (qualifiedId: string | null): void => {
    const cleaned = qualifiedId?.trim() || null
    persistActiveModel(cleaned)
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

    const connectedIds = [...apiKeys.keys()].sort()
    const reconciled = reconcileAfterConnect(
      state,
      providerId,
      enabledModels,
      options?.baseUrlOverride,
      connectedIds
    )
    persistConfig(reconciled.providers, state.customEndpoints)
    if (reconciled.activeModel !== state.activeModel) {
      persistActiveModel(reconciled.activeModel)
    }

    setState(
      {
        providers: reconciled.providers,
        connectedProviderIds: connectedIds,
        keyHints: buildKeyHints(),
        activeModel: reconciled.activeModel,
      },
      providerId
    )
    return result
  }

  const verifyProvider = async (
    providerId: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<ProviderVerifyResult> => {
    const storedKey = apiKeys.get(providerId)
    if (!storedKey) {
      return { kind: 'invalid' }
    }
    const existing = state.providers[providerId]
    const baseUrl = resolveProviderBaseUrl(providerId, state.catalog, existing?.baseUrlOverride)
    if (!baseUrl) {
      return { kind: 'failed', message: `Unknown provider endpoint for ${providerId}` }
    }
    const wire = resolveProviderWire(providerId, state.catalog)
    return verifyProviderEndpoint({
      fetchFn: deps.fetch,
      providerId,
      baseUrl,
      wire,
      apiKey: storedKey,
      signal: options?.signal,
    })
  }

  const removeProvider = async (providerId: string): Promise<void> => {
    await writeSecret(providerId, null)
    clearSummaryUnsupportedFor(providerId)
    const connectedIds = [...apiKeys.keys()].sort()
    const reconciled = reconcileAfterRemove(state, providerId, connectedIds)
    persistConfig(reconciled.providers, state.customEndpoints)
    if (reconciled.activeModel !== state.activeModel) {
      persistActiveModel(reconciled.activeModel)
    }
    setState(
      {
        providers: reconciled.providers,
        connectedProviderIds: connectedIds,
        keyHints: buildKeyHints(),
        activeModel: reconciled.activeModel,
      },
      providerId
    )
  }

  const toggleModel = (providerId: string, modelId: string, enabled: boolean): void => {
    const reconciled = reconcileAfterToggleModel(state, providerId, modelId, enabled)
    persistConfig(reconciled.providers, reconciled.customEndpoints)
    if (reconciled.activeModel !== state.activeModel) {
      persistActiveModel(reconciled.activeModel)
    }
    setState(
      {
        providers: reconciled.providers,
        customEndpoints: reconciled.customEndpoints,
        activeModel: reconciled.activeModel,
      },
      providerId
    )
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
    const id = allocateCustomEndpointId(config.id, config.name, state.customEndpoints)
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
    const connectedIds = [...apiKeys.keys()].sort()
    const reconciled = reconcileAfterCustomSave(state, nextRecord, connectedIds)
    persistConfig(state.providers, reconciled.customEndpoints)
    if (reconciled.activeModel !== state.activeModel) {
      persistActiveModel(reconciled.activeModel)
    }

    setState(
      {
        customEndpoints: reconciled.customEndpoints,
        connectedProviderIds: connectedIds,
        keyHints: buildKeyHints(),
        activeModel: reconciled.activeModel,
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
    const connectedIds = [...apiKeys.keys()].sort()
    const reconciled = reconcileAfterCustomRemove(state, id, connectedIds)
    persistConfig(state.providers, reconciled.customEndpoints)
    if (reconciled.activeModel !== state.activeModel) {
      persistActiveModel(reconciled.activeModel)
    }
    setState(
      {
        customEndpoints: reconciled.customEndpoints,
        connectedProviderIds: connectedIds,
        keyHints: buildKeyHints(),
        activeModel: reconciled.activeModel,
      },
      id
    )
  }

  const listEnabled = (): readonly EnabledModelOption[] => listEnabledModelOptions(state)

  const resolveQualifiedRoute = (publicModelId: ModelId): ResolvedModelRoute | null => {
    const target = resolveRouteTarget(publicModelId, state)
    if (!target) {
      return null
    }
    const adapter = getOrCreateAdapter(target.providerId)
    if (!adapter || !adapter.isConfigured()) {
      return null
    }
    return {
      provider: adapter,
      wireModelId: target.wireModelId,
      publicModelId: target.publicModelId,
    }
  }

  const createRouter = (): ModelProvider =>
    createProviderRouter({
      resolveActive: () => {
        if (state.activeModel) {
          const direct = resolveQualifiedRoute(state.activeModel)
          if (direct) {
            return direct
          }
        }
        const first = listEnabled()[0]
        return first ? resolveQualifiedRoute(first.qualifiedId) : null
      },
      resolveModel: (publicModelId) => resolveQualifiedRoute(publicModelId),
    })

  // Listen to cross-window KV changes (desktop Settings window bridge).
  const unsubStore = deps.store.subscribe?.((key) => {
    if (key === PROVIDERS_ACTIVE_MODEL_KEY) {
      setState({ activeModel: deps.store.get(PROVIDERS_ACTIVE_MODEL_KEY) || null }, 'none')
    } else if (key === PROVIDERS_CONFIG_KEY) {
      const next = parsePersistedConfig(deps.store.get(PROVIDERS_CONFIG_KEY))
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
    setActiveModel,
    detectProviderFromKey,
    verifyAndConnectProvider,
    verifyProvider,
    removeProvider,
    toggleModel,
    setProviderBaseUrl,
    probeCustomEndpoint,
    saveCustomEndpoint,
    probeAndSaveCustomEndpoint,
    removeCustomEndpoint,
    refreshCatalog,
    listEnabledModelOptions: listEnabled,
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
