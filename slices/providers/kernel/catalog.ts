import { DEEPSEEK_MODELS, type ModelSpec, type ReasoningLevel } from '@simple-syrup/lib-agent'
import type { CatalogModel, CatalogProvider, CatalogSnapshot, WireFormat } from './types.js'

export type KnownProviderMeta = {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly wire: WireFormat
  readonly keyUrl: string
  readonly billingUrl?: string
  readonly curatedModels: readonly string[]
  readonly extraHeaders?: Readonly<Record<string, string>>
}

/**
 * Canonical endpoints, wire formats, console key/billing URLs, and curated default chat models
 * for all featured built-in providers (every provider — including DeepSeek — is an equal peer).
 */
export const KNOWN_PROVIDERS: Readonly<Record<string, KnownProviderMeta>> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    wire: 'anthropic',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    billingUrl: 'https://console.anthropic.com/settings/billing',
    curatedModels: [
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5',
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
    ],
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    wire: 'openai-responses',
    keyUrl: 'https://platform.openai.com/api-keys',
    billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    curatedModels: [
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-5.4',
      'gpt-4.1',
      'gpt-4.1-mini',
      'o4-mini',
    ],
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    wire: 'openai',
    keyUrl: 'https://openrouter.ai/keys',
    billingUrl: 'https://openrouter.ai/credits',
    curatedModels: [
      'anthropic/claude-sonnet-5.5',
      'openai/gpt-6.2-sol',
      'google/gemini-4-neon',
      'anthropic/claude-sonnet-4.5',
      'openai/gpt-4.1',
      'google/gemini-2.5-pro',
    ],
    extraHeaders: {
      'HTTP-Referer': 'https://github.com/mdlockyer/simple-syrup',
      'X-Title': 'Simple Syrup',
    },
  },
  google: {
    id: 'google',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    wire: 'gemini-interactions',
    keyUrl: 'https://aistudio.google.com/apikey',
    billingUrl: 'https://aistudio.google.com/apikey',
    curatedModels: [
      'gemini-4-neon',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.1-pro-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ],
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    wire: 'deepseek',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    billingUrl: 'https://platform.deepseek.com/top_up',
    curatedModels: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
  },
  xai: {
    id: 'xai',
    name: 'xAI',
    baseUrl: 'https://api.x.ai/v1',
    wire: 'openai',
    keyUrl: 'https://console.x.ai/',
    billingUrl: 'https://console.x.ai/',
    curatedModels: ['grok-4.7', 'grok-4.5', 'grok-4.3', 'grok-3', 'grok-3-mini'],
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    wire: 'openai',
    keyUrl: 'https://console.groq.com/keys',
    billingUrl: 'https://console.groq.com/settings/billing',
    curatedModels: [
      'openai/gpt-oss-120b',
      'qwen/qwen3.8-27b',
      'llama-3.3-70b-versatile',
      'qwen-qwq-32b',
    ],
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    wire: 'openai',
    keyUrl: 'https://console.mistral.ai/api-keys',
    billingUrl: 'https://console.mistral.ai/billing/',
    curatedModels: ['mistral-large-latest', 'mistral-large-4', 'mistral-small-latest'],
  },
  togetherai: {
    id: 'togetherai',
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    wire: 'openai',
    keyUrl: 'https://api.together.xyz/settings/api-keys',
    billingUrl: 'https://api.together.xyz/settings/billing',
    curatedModels: [
      'Qwen/Qwen4-Max',
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    ],
  },
  'fireworks-ai': {
    id: 'fireworks-ai',
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    wire: 'openai',
    keyUrl: 'https://fireworks.ai/account/api-keys',
    billingUrl: 'https://fireworks.ai/account/billing',
    curatedModels: [
      'accounts/fireworks/models/qwen4-max',
      'accounts/fireworks/models/deepseek-v4p1-flash',
      'accounts/fireworks/models/llama-v3p3-70b-instruct',
    ],
  },
}

export const FEATURED_PROVIDER_ORDER: readonly string[] = Object.keys(KNOWN_PROVIDERS)

const BUILTIN_DEEPSEEK_CATALOG_MODELS: readonly CatalogModel[] = [
  ...DEEPSEEK_MODELS.map(
    (spec): CatalogModel => ({
      id: spec.id,
      name: spec.label,
      reasoning: spec.capabilities.thinking,
      ...(spec.reasoningLevels ? { reasoningLevels: spec.reasoningLevels } : {}),
      toolCall: spec.capabilities.tools,
      vision: spec.capabilities.vision,
      documents: spec.capabilities.documents,
      ...(spec.capabilities.deferredTools ? { deferredTools: true } : {}),
      context: spec.contextWindow,
      output: spec.maxOutputTokens,
    })
  ),
  {
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    reasoning: false,
    toolCall: true,
    vision: false,
    documents: true,
    context: 128_000,
    output: 8_192,
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek Reasoner',
    reasoning: true,
    toolCall: true,
    vision: false,
    documents: true,
    context: 128_000,
    output: 65_536,
  },
]

/**
 * Ensures built-in DeepSeek model metadata (including `deepseek-flash` with deferred-tool
 * support) is always present in any offline or live-refreshed catalog snapshot.
 */
export const ensureBuiltinCatalogProviders = (catalog: CatalogSnapshot): CatalogSnapshot => {
  const existing = catalog.providers.deepseek
  const byId = new Map<string, CatalogModel>()
  for (const model of existing?.models ?? []) {
    byId.set(model.id, model)
  }
  const mergedModels: CatalogModel[] = []
  for (const builtin of BUILTIN_DEEPSEEK_CATALOG_MODELS) {
    const live = byId.get(builtin.id)
    if (live) {
      mergedModels.push({
        ...live,
        ...(builtin.deferredTools ? { deferredTools: true } : {}),
        ...(builtin.reasoningLevels && !live.reasoningLevels
          ? { reasoningLevels: builtin.reasoningLevels }
          : {}),
      })
      byId.delete(builtin.id)
    } else {
      mergedModels.push(builtin)
    }
  }
  for (const remaining of byId.values()) {
    mergedModels.push(remaining)
  }
  return {
    providers: {
      ...catalog.providers,
      deepseek: {
        id: 'deepseek',
        name: existing?.name ?? 'DeepSeek',
        api: existing?.api ?? KNOWN_PROVIDERS.deepseek?.baseUrl,
        ...(existing?.npm ? { npm: existing.npm } : {}),
        ...(existing?.doc ? { doc: existing.doc } : {}),
        models: mergedModels,
      },
    },
  }
}

export const makeQualifiedModelId = (providerId: string, modelId: string): string =>
  `${providerId}/${modelId}`

export const parseQualifiedModelId = (
  qualifiedId: string
): { readonly providerId: string; readonly modelId: string } | null => {
  const slash = qualifiedId.indexOf('/')
  if (slash <= 0 || slash === qualifiedId.length - 1) {
    return null
  }
  return {
    providerId: qualifiedId.slice(0, slash),
    modelId: qualifiedId.slice(slash + 1),
  }
}

export const resolveProviderBaseUrl = (
  providerId: string,
  catalog: CatalogSnapshot,
  override?: string
): string => {
  const trimmedOverride = override?.trim()
  if (trimmedOverride) {
    return trimmedOverride.replace(/\/+$/, '')
  }
  const known = KNOWN_PROVIDERS[providerId]
  if (known) {
    return known.baseUrl
  }
  const fromCatalog = catalog.providers[providerId]?.api?.trim()
  return fromCatalog ? fromCatalog.replace(/\/+$/, '') : ''
}

export const resolveProviderWire = (providerId: string, catalog: CatalogSnapshot): WireFormat => {
  const known = KNOWN_PROVIDERS[providerId]
  if (known) {
    return known.wire
  }
  const npm = catalog.providers[providerId]?.npm ?? ''
  if (npm.includes('anthropic')) {
    return 'anthropic'
  }
  if (npm === '@ai-sdk/google') {
    return 'gemini-interactions'
  }
  if (npm === '@ai-sdk/google-vertex') {
    return 'gemini'
  }
  if (npm === '@ai-sdk/openai' || npm === '@ai-sdk/azure') {
    return 'openai-responses'
  }
  return 'openai'
}

const wireMatchRank = (actual: WireFormat, preferred: WireFormat): number => {
  if (actual === preferred) {
    return 0
  }
  if (
    (actual === 'openai' || actual === 'openai-responses') &&
    (preferred === 'openai' || preferred === 'openai-responses')
  ) {
    return 1
  }
  if (
    (actual === 'gemini' || actual === 'gemini-interactions') &&
    (preferred === 'gemini' || preferred === 'gemini-interactions')
  ) {
    return 1
  }
  return 2
}

/**
 * Finds a matching `CatalogModel` in `catalog` for a custom endpoint's model ID (exact ID or bare
 * suffix after `/`), prioritizing providers whose wire format matches `preferredWire`.
 */
export const findCatalogModel = (
  catalog: CatalogSnapshot,
  modelId: string,
  preferredWire: WireFormat
): CatalogModel | null => {
  const needle = modelId.trim()
  if (!needle) {
    return null
  }
  const bareNeedle = needle.includes('/') ? needle.slice(needle.lastIndexOf('/') + 1) : needle
  const providerIds = Object.keys(catalog.providers).sort((a, b) => {
    const aMatch = wireMatchRank(resolveProviderWire(a, catalog), preferredWire)
    const bMatch = wireMatchRank(resolveProviderWire(b, catalog), preferredWire)
    if (aMatch !== bMatch) {
      return aMatch - bMatch
    }
    if (a === 'openrouter' && b !== 'openrouter') {
      return 1
    }
    if (b === 'openrouter' && a !== 'openrouter') {
      return -1
    }
    return a.localeCompare(b)
  })
  for (const providerId of providerIds) {
    const models = catalog.providers[providerId]?.models
    if (!models) {
      continue
    }
    const exact = models.find((m) => m.id === needle)
    if (exact) {
      return exact
    }
  }
  for (const providerId of providerIds) {
    const models = catalog.providers[providerId]?.models
    if (!models) {
      continue
    }
    const byBare = models.find((m) => {
      const bare = m.id.includes('/') ? m.id.slice(m.id.lastIndexOf('/') + 1) : m.id
      return bare === bareNeedle
    })
    if (byBare) {
      return byBare
    }
  }
  return null
}

export const catalogModelToSpec = (providerId: string, model: CatalogModel): ModelSpec => ({
  id: model.id,
  provider: providerId,
  label: model.name,
  contextWindow: model.context,
  maxOutputTokens: model.output,
  capabilities: {
    thinking: model.reasoning,
    vision: model.vision,
    documents: model.documents,
    tools: model.toolCall,
    promptCaching: model.cost?.cacheRead !== undefined || providerId === 'deepseek',
    deferredTools: Boolean(model.deferredTools),
  },
  ...(model.reasoningLevels ? { reasoningLevels: model.reasoningLevels } : {}),
  ...(model.cost
    ? {
        pricing: {
          inputPerMillion: model.cost.input,
          outputPerMillion: model.cost.output,
          ...(model.cost.cacheRead !== undefined
            ? { cacheReadPerMillion: model.cost.cacheRead }
            : {}),
        },
      }
    : {}),
})

/**
 * Picks 1-3 flagship chat/tool models for a newly connected provider so the user can chat
 * immediately without manually browsing dozens of models.
 */
export const pickCuratedDefaultModels = (
  providerId: string,
  catalog: CatalogSnapshot,
  availableIds?: readonly string[]
): string[] => {
  const catalogModels = catalog.providers[providerId]?.models ?? []
  const availableSet = availableIds && availableIds.length > 0 ? new Set(availableIds) : null
  const isAvailable = (id: string) => !availableSet || availableSet.has(id)

  const known = KNOWN_PROVIDERS[providerId]
  const picked: string[] = []
  if (known) {
    for (const wanted of known.curatedModels) {
      const exact = catalogModels.find((m) => m.id === wanted && isAvailable(m.id))
      if (exact) {
        picked.push(exact.id)
      }
    }
  }
  if (picked.length > 0) {
    return picked.slice(0, 3)
  }

  const toolCapable = catalogModels.filter((m) => m.toolCall && isAvailable(m.id))
  const pool = toolCapable.length > 0 ? toolCapable : catalogModels.filter((m) => isAvailable(m.id))
  if (pool.length > 0) {
    return pool.slice(0, 3).map((m) => m.id)
  }
  if (availableIds && availableIds.length > 0) {
    return [...availableIds.slice(0, 3)]
  }
  return []
}

/**
 * Parses a live `https://models.dev/api.json` payload into our compact `CatalogSnapshot`,
 * keeping all featured providers plus any extra providers already present in `fallback`.
 */
export const parseLiveModelsDevCatalog = (
  raw: unknown,
  fallback: CatalogSnapshot
): CatalogSnapshot => {
  if (!raw || typeof raw !== 'object') {
    return ensureBuiltinCatalogProviders(fallback)
  }
  const source = raw as Record<string, unknown>
  const providers: Record<string, CatalogProvider> = { ...fallback.providers }

  for (const id of FEATURED_PROVIDER_ORDER) {
    const entry = source[id]
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const rec = entry as Record<string, unknown>
    const modelsObj = rec.models
    if (!modelsObj || typeof modelsObj !== 'object') {
      continue
    }
    const parsedModels: CatalogModel[] = []
    for (const rawModel of Object.values(modelsObj as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object') {
        continue
      }
      const m = rawModel as Record<string, unknown>
      if (typeof m.id !== 'string' || m.status === 'deprecated') {
        continue
      }
      const modalities =
        m.modalities && typeof m.modalities === 'object'
          ? (m.modalities as { input?: unknown; output?: unknown })
          : undefined
      const outputMods = Array.isArray(modalities?.output) ? modalities.output : ['text']
      if (!outputMods.includes('text')) {
        continue
      }
      const inputMods = Array.isArray(modalities?.input) ? modalities.input : ['text']
      const limit =
        m.limit && typeof m.limit === 'object'
          ? (m.limit as { context?: unknown; output?: unknown })
          : undefined
      const cost =
        m.cost && typeof m.cost === 'object'
          ? (m.cost as { input?: unknown; output?: unknown; cache_read?: unknown })
          : undefined
      const reasoningLevels: ReasoningLevel[] = []
      if (Boolean(m.reasoning) && Array.isArray(m.reasoning_options)) {
        let hasToggle = false
        let hasNoneEffort = false
        let budgetOpt: { min?: unknown; max?: unknown } | null = null
        const efforts: string[] = []
        for (const opt of m.reasoning_options) {
          if (!opt || typeof opt !== 'object') {
            continue
          }
          const o = opt as { type?: unknown; values?: unknown; min?: unknown; max?: unknown }
          if (o.type === 'toggle') {
            hasToggle = true
          } else if (o.type === 'budget_tokens') {
            budgetOpt = o
          } else if (o.type === 'effort' && Array.isArray(o.values)) {
            for (const v of o.values) {
              if (typeof v !== 'string') {
                continue
              }
              if (v === 'none') {
                hasNoneEffort = true
              } else if (!efforts.includes(v)) {
                efforts.push(v)
              }
            }
          }
        }
        if (hasNoneEffort) {
          reasoningLevels.push({ kind: 'off', wire: 'none' })
        } else if (hasToggle) {
          reasoningLevels.push({ kind: 'off', wire: 'toggle' })
        }
        if (efforts.length > 0) {
          for (const value of efforts) {
            reasoningLevels.push({ kind: 'effort', value })
          }
        } else if (budgetOpt) {
          const modelOutput =
            typeof limit?.output === 'number' && limit.output > 0 ? limit.output : 16_384
          const min = typeof budgetOpt.min === 'number' && budgetOpt.min > 0 ? budgetOpt.min : 1024
          const fallbackMax = Math.min(32_768, Math.max(min, Math.floor(modelOutput / 2)))
          const max =
            typeof budgetOpt.max === 'number' && budgetOpt.max >= min ? budgetOpt.max : fallbackMax
          const seen = new Set<number>()
          for (const candidate of [2048, 8192, 16_384, 32_768]) {
            const tokens = Math.min(max, Math.max(min, candidate))
            if (!seen.has(tokens)) {
              seen.add(tokens)
              reasoningLevels.push({ kind: 'budget', tokens })
            }
          }
        } else if (hasToggle || hasNoneEffort) {
          reasoningLevels.push({ kind: 'on' })
        }
      }
      parsedModels.push({
        id: m.id,
        name: typeof m.name === 'string' && m.name ? m.name : m.id,
        reasoning: Boolean(m.reasoning),
        ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
        toolCall: m.tool_call !== false,
        vision: inputMods.includes('image'),
        documents: inputMods.includes('pdf'),
        context: typeof limit?.context === 'number' && limit.context > 0 ? limit.context : 128_000,
        output: typeof limit?.output === 'number' && limit.output > 0 ? limit.output : 16_384,
        ...(typeof m.release_date === 'string' ? { releaseDate: m.release_date } : {}),
        ...(typeof cost?.input === 'number' && typeof cost?.output === 'number'
          ? {
              cost: {
                input: cost.input,
                output: cost.output,
                ...(typeof cost.cache_read === 'number' ? { cacheRead: cost.cache_read } : {}),
              },
            }
          : {}),
      })
    }
    parsedModels.sort(
      (a, b) =>
        (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.name.localeCompare(b.name)
    )
    if (parsedModels.length > 0) {
      providers[id] = {
        id,
        name:
          typeof rec.name === 'string' && rec.name ? rec.name : (KNOWN_PROVIDERS[id]?.name ?? id),
        ...(typeof rec.api === 'string' && rec.api ? { api: rec.api } : {}),
        ...(typeof rec.npm === 'string' && rec.npm ? { npm: rec.npm } : {}),
        ...(typeof rec.doc === 'string' && rec.doc ? { doc: rec.doc } : {}),
        models: parsedModels,
      }
    }
  }

  return ensureBuiltinCatalogProviders({ providers })
}
