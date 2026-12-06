import type { ReasoningLevel } from '@simple-syrup/lib-agent'

export type WireFormat =
  | 'anthropic'
  | 'openai'
  | 'openai-responses'
  | 'gemini-interactions'
  | 'gemini'
  | 'deepseek'

export type SetupProviderId =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'deepseek'
  | 'openrouter'
  | 'xai'
  | 'groq'
  | 'mistral'
  | 'togetherai'
  | 'fireworks-ai'

export type CatalogModelCost = {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
}

export type CatalogModel = {
  readonly id: string
  readonly name: string
  readonly reasoning: boolean
  readonly reasoningLevels?: readonly ReasoningLevel[]
  readonly toolCall: boolean
  readonly vision: boolean
  readonly documents: boolean
  readonly deferredTools?: boolean
  readonly context: number
  readonly output: number
  readonly releaseDate?: string
  readonly cost?: CatalogModelCost
}

export type CatalogProvider = {
  readonly id: string
  readonly name: string
  readonly api?: string
  readonly npm?: string
  readonly doc?: string
  readonly models: readonly CatalogModel[]
}

export type CatalogSnapshot = {
  readonly providers: Readonly<Record<string, CatalogProvider>>
}

export type ConfiguredProvider = {
  readonly id: string
  readonly enabledModels: readonly string[]
  readonly baseUrlOverride?: string
}

export type CustomEndpointConfig = {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly wire: WireFormat
  readonly allowEmptyKey: boolean
  readonly enabledModels: readonly string[]
  readonly discoveredModels: readonly string[]
}

export type ProviderVerifyResult =
  | { readonly kind: 'valid'; readonly availableModelIds?: readonly string[] }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'failed'; readonly message: string }

export type ProbeAndSaveCustomEndpointParams = {
  readonly id?: string
  readonly name: string
  readonly baseUrl: string
  readonly wire: WireFormat
  readonly apiKey?: string
  readonly manualModels?: readonly string[]
  readonly signal?: AbortSignal
}

export type ProbeAndSaveCustomEndpointResult =
  | { readonly kind: 'saved'; readonly endpoint: CustomEndpointConfig }
  | Exclude<ProviderVerifyResult, { readonly kind: 'valid' }>

export type KeyDetectionResult =
  | { readonly kind: 'exact'; readonly providerId: string }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | { readonly kind: 'unknown' }

export type EnabledModelOption = {
  readonly qualifiedId: string
  readonly providerId: string
  readonly providerName: string
  readonly modelId: string
  readonly label: string
  readonly reasoning: boolean
  readonly vision: boolean
  readonly contextWindow: number
}

export type ProviderSecretStore = {
  get(providerId: string): Promise<string | null>
  set(providerId: string, key: string | null): Promise<void>
  listIds(): Promise<readonly string[]>
}

export type ProvidersState = {
  readonly ready: boolean
  /** Qualified ID (`<providerId>/<modelId>`) or `null` when zero enabled models are configured. */
  readonly activeModel: string | null
  readonly connectedProviderIds: readonly string[]
  /** Non-secret masked display hints keyed by connected provider ID. */
  readonly keyHints: Readonly<Record<string, string>>
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly customEndpoints: readonly CustomEndpointConfig[]
  readonly catalog: CatalogSnapshot
  readonly catalogUpdatedAt: number | null
}

/** What the host can do beyond fetch: sign in to OpenRouter, read keys from the environment. */
export type SetupHost = {
  readonly signInWithOpenRouter?: (signal: AbortSignal) => Promise<string>
  readonly listEnvKeyNames?: () => Promise<readonly string[]>
  readonly readEnvKey?: (name: string) => Promise<string | null>
}

export type ProvidersSettingsPort = {
  readonly getState: () => ProvidersState
  readonly subscribe: (listener: () => void) => () => void
  readonly verifyAndConnectProvider: (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string }
  ) => Promise<ProviderVerifyResult>
  readonly verifyProvider: (providerId: string) => Promise<ProviderVerifyResult>
  readonly removeProvider: (providerId: string) => Promise<void>
  readonly toggleModel: (providerId: string, modelId: string, enabled: boolean) => void
  readonly setProviderBaseUrl: (providerId: string, baseUrl: string) => void
  readonly probeCustomEndpoint: (params: {
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly apiKey?: string | null
    readonly endpointId?: string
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
  readonly openExternal: (url: string) => Promise<void>
}

export type ModelListPort = {
  readonly getState: () => ProvidersState
  readonly subscribe: (listener: () => void) => () => void
  readonly listEnabledModelOptions: () => readonly EnabledModelOption[]
  readonly setActiveModel: (qualifiedId: string | null) => void
}

export type FirstRunProvidersPort = {
  readonly getState: () => ProvidersState
  readonly verifyAndConnectProvider: (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string; readonly signal?: AbortSignal }
  ) => Promise<ProviderVerifyResult>
  readonly probeCustomEndpoint: (params: {
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly apiKey?: string | null
    readonly endpointId?: string
    readonly signal?: AbortSignal
  }) => Promise<ProviderVerifyResult>
  readonly probeAndSaveCustomEndpoint: (
    params: ProbeAndSaveCustomEndpointParams
  ) => Promise<ProbeAndSaveCustomEndpointResult>
  readonly setActiveModel: (qualifiedId: string | null) => void
  readonly openExternal: (url: string) => Promise<void>
}
