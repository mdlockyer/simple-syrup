import type { ReasoningLevel } from '@deepseek-chat/lib-agent'

export type WireFormat =
  | 'anthropic'
  | 'openai'
  | 'openai-responses'
  | 'gemini-interactions'
  | 'gemini'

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
  readonly enabled: boolean
  /** Qualified ID (`<providerId>/<modelId>`) or `null` for primary DeepSeek. */
  readonly activeModel: string | null
  readonly connectedProviderIds: readonly string[]
  readonly providers: Readonly<Record<string, ConfiguredProvider>>
  readonly customEndpoints: readonly CustomEndpointConfig[]
  readonly catalog: CatalogSnapshot
  readonly catalogUpdatedAt: number | null
}
