export type ModelId = string
export type ProviderId = string

export type ModelCapabilities = {
  readonly thinking: boolean
  readonly vision: boolean
  readonly documents: boolean
  readonly tools: boolean
  readonly promptCaching: boolean
  readonly deferredTools?: boolean
}

export type ReasoningLevel =
  | { readonly kind: 'off'; readonly wire?: 'none' | 'toggle' }
  | { readonly kind: 'on' }
  | { readonly kind: 'effort'; readonly value: string }
  | { readonly kind: 'budget'; readonly tokens: number }

export type ResolvedReasoningEffort = {
  readonly min: number
  readonly max: number
  readonly value: number
  readonly level: ReasoningLevel
}

export const DEFAULT_REASONING_EFFORT = 2

export type ModelPricing = {
  /** USD per 1M input tokens. */
  readonly inputPerMillion: number
  /** USD per 1M output tokens. */
  readonly outputPerMillion: number
  /** USD per 1M cached input tokens when supported. */
  readonly cacheReadPerMillion?: number
}

export type ModelSpec = {
  readonly id: ModelId
  readonly provider: ProviderId
  readonly label: string
  /** Maximum total context window tokens (input + output). */
  readonly contextWindow: number
  /** Maximum output tokens the model can produce in one response. */
  readonly maxOutputTokens: number
  readonly capabilities: ModelCapabilities
  /** Ordered discrete reasoning stops (`0..N` when first stop is `off`, else `1..N`). */
  readonly reasoningLevels?: readonly ReasoningLevel[]
  readonly pricing?: ModelPricing
}

export const DEFAULT_DEEPSEEK_MODEL: ModelId = 'deepseek-flash'

const DEFAULT_FALLBACK_CAPABILITIES: ModelCapabilities = {
  thinking: true,
  vision: true,
  documents: true,
  tools: true,
  promptCaching: false,
  deferredTools: false,
}

export const DEEPSEEK_MODELS: readonly ModelSpec[] = [
  {
    id: 'deepseek-flash',
    provider: 'deepseek',
    label: 'DeepSeek Flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
    capabilities: {
      thinking: true,
      vision: true,
      documents: true,
      tools: true,
      promptCaching: true,
      deferredTools: true,
    },
    reasoningLevels: [
      { kind: 'off' },
      { kind: 'effort', value: 'low' },
      { kind: 'effort', value: 'high' },
      { kind: 'effort', value: 'max' },
    ],
  },
]

const DEFAULT_TOGGLE_REASONING_LEVELS: readonly ReasoningLevel[] = [{ kind: 'off' }, { kind: 'on' }]

/**
 * A model's ordered reasoning stops: its declared `reasoningLevels`, or off/on for a thinking
 * model that declares none. Returns `null` for non-reasoning models.
 */
export const reasoningLevelsOf = (spec: ModelSpec): readonly ReasoningLevel[] | null => {
  if (!spec.capabilities.thinking) {
    return null
  }
  return spec.reasoningLevels && spec.reasoningLevels.length > 0
    ? spec.reasoningLevels
    : DEFAULT_TOGGLE_REASONING_LEVELS
}

/**
 * Resolves a numeric effort preset against a model's discrete reasoning levels.
 * Models whose first stop is `off` expose `0..N`; always-reasoning models expose `1..N`.
 * Returns `null` for non-reasoning models.
 */
export const resolveReasoningLevel = (
  spec: ModelSpec,
  preset: number
): ResolvedReasoningEffort | null => {
  const levels = reasoningLevelsOf(spec)
  if (!levels) {
    return null
  }
  const startsAtZero = levels[0]?.kind === 'off'
  const min = startsAtZero ? 0 : 1
  const max = min + levels.length - 1
  const safePreset = Number.isFinite(preset) ? Math.round(preset) : DEFAULT_REASONING_EFFORT
  const value = Math.min(max, Math.max(min, safePreset))
  const level = levels[value - min] ?? levels[0] ?? { kind: 'on' }
  return { min, max, value, level }
}

export const resolveModelSpec = (
  models: readonly ModelSpec[],
  providerId: ProviderId,
  modelId: ModelId,
  fallbackOverrides?: Partial<Pick<ModelSpec, 'contextWindow' | 'maxOutputTokens'>>
): ModelSpec => {
  const exact = models.find((spec) => spec.id === modelId)
  if (exact) {
    return exact
  }
  return {
    id: modelId,
    provider: providerId,
    label: modelId,
    contextWindow: fallbackOverrides?.contextWindow ?? 128_000,
    maxOutputTokens: fallbackOverrides?.maxOutputTokens ?? 16_384,
    capabilities: DEFAULT_FALLBACK_CAPABILITIES,
  }
}
