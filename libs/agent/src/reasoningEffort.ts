const EFFORT_RANK: Readonly<Record<string, number>> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
}

/**
 * Clamps a requested reasoning effort string to the nearest effort value declared by the model.
 */
export const clampEffort = (requested: string, allowed: readonly string[]): string => {
  if (allowed.length === 0 || allowed.includes(requested)) {
    return requested
  }
  const targetRank = EFFORT_RANK[requested]
  if (targetRank === undefined) {
    return allowed[Math.floor(allowed.length / 2)] ?? requested
  }
  let best = allowed[0] ?? requested
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of allowed) {
    const rank = EFFORT_RANK[candidate]
    if (rank === undefined) {
      continue
    }
    const distance = Math.abs(rank - targetRank)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

const RESPONSES_REASONING_SIG_PREFIX = 'oai-rs:'
const GEMINI_INTERACTIONS_SIG_PREFIX = 'gem-int:'
const GEMINI_THOUGHT_SIG_PREFIX = 'gem-ts:'
const DEEPSEEK_REASONING_SIG_PREFIX = 'ds-sig:'

export type GeminiThoughtSignatureKind = 'part' | 'thought' | 'text'

/**
 * Identifies canonical `ThinkingBlock.signature` payloads created by `OpenAIResponsesProvider`.
 */
export const isResponsesReasoningSignature = (signature: string | undefined): signature is string =>
  typeof signature === 'string' && signature.startsWith(RESPONSES_REASONING_SIG_PREFIX)

export const encodeResponsesReasoningSignature = (encryptedContent: string): string =>
  `${RESPONSES_REASONING_SIG_PREFIX}${encryptedContent}`

export const decodeResponsesReasoningSignature = (signature: string | undefined): string | null => {
  if (!isResponsesReasoningSignature(signature)) {
    return null
  }
  const payload = signature.slice(RESPONSES_REASONING_SIG_PREFIX.length)
  return payload.length > 0 ? payload : null
}

/**
 * Identifies canonical `ThinkingBlock.signature` payloads created by `GeminiInteractionsProvider`.
 */
export const isGeminiInteractionsSignature = (signature: string | undefined): signature is string =>
  typeof signature === 'string' && signature.startsWith(GEMINI_INTERACTIONS_SIG_PREFIX)

export const encodeGeminiInteractionsSignature = (sig: string): string =>
  `${GEMINI_INTERACTIONS_SIG_PREFIX}${sig}`

export const decodeGeminiInteractionsSignature = (signature: string | undefined): string | null => {
  if (!isGeminiInteractionsSignature(signature)) {
    return null
  }
  const payload = signature.slice(GEMINI_INTERACTIONS_SIG_PREFIX.length)
  return payload.length > 0 ? payload : null
}

/**
 * Identifies canonical `ThinkingBlock.signature` payloads created by `GeminiProvider` (`generateContent`).
 */
export const isGeminiThoughtSignature = (signature: string | undefined): signature is string =>
  typeof signature === 'string' && signature.startsWith(GEMINI_THOUGHT_SIG_PREFIX)

export const encodeGeminiThoughtSignature = (
  kind: GeminiThoughtSignatureKind,
  sig: string
): string => `${GEMINI_THOUGHT_SIG_PREFIX}${kind}:${sig}`

export const decodeGeminiThoughtSignature = (
  signature: string | undefined
): { readonly kind: GeminiThoughtSignatureKind; readonly signature: string } | null => {
  if (!isGeminiThoughtSignature(signature)) {
    return null
  }
  const rest = signature.slice(GEMINI_THOUGHT_SIG_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) {
    return null
  }
  const kind = rest.slice(0, colon)
  const payload = rest.slice(colon + 1)
  if (!payload || (kind !== 'part' && kind !== 'thought' && kind !== 'text')) {
    return null
  }
  return { kind, signature: payload }
}

/**
 * Identifies canonical `ThinkingBlock.signature` payloads created by `DeepSeekProvider`.
 */
export const isDeepSeekReasoningSignature = (signature: string | undefined): signature is string =>
  typeof signature === 'string' && signature.startsWith(DEEPSEEK_REASONING_SIG_PREFIX)

export const encodeDeepSeekReasoningSignature = (signature: string): string =>
  `${DEEPSEEK_REASONING_SIG_PREFIX}${signature}`

export const decodeDeepSeekReasoningSignature = (signature: string | undefined): string | null => {
  if (!isDeepSeekReasoningSignature(signature)) {
    return null
  }
  const payload = signature.slice(DEEPSEEK_REASONING_SIG_PREFIX.length)
  return payload.length > 0 ? payload : null
}

/**
 * True when `signature` is a protocol-tagged reasoning payload from a non-Anthropic adapter
 * (OpenAI Responses, Google Gemini, or DeepSeek), so Anthropic never forwards it upstream.
 */
export const isForeignReasoningSignature = (signature: string | undefined): boolean =>
  isResponsesReasoningSignature(signature) ||
  isGeminiInteractionsSignature(signature) ||
  isGeminiThoughtSignature(signature) ||
  isDeepSeekReasoningSignature(signature)

/**
 * Strips any leading `models/` resource prefix from a Gemini model ID.
 */
export const stripGeminiModelPrefix = (modelId: string): string =>
  modelId.trim().replace(/^models\//, '')

/**
 * Normalizes a Gemini API base URL: strips trailing slashes, strips legacy `/openai` on
 * `generativelanguage.googleapis.com`, and defaults bare Google AI Studio origin to `/v1beta`.
 */
export const normalizeGeminiBaseUrl = (baseUrl: string): string => {
  let clean = baseUrl.trim().replace(/\/+$/, '')
  try {
    const parsed = new URL(clean)
    if (parsed.hostname.toLowerCase() === 'generativelanguage.googleapis.com') {
      let pathname = parsed.pathname.replace(/\/+$/, '')
      if (pathname.endsWith('/openai')) {
        pathname = pathname.slice(0, -'/openai'.length)
      }
      if (!pathname) {
        pathname = '/v1beta'
      }
      clean = `${parsed.origin}${pathname}`
    }
  } catch {
    // Non-standard or relative URL: leave trimmed without trailing slashes.
  }
  return clean
}

/**
 * Builds auth headers for Google AI Studio, Vertex AI Express, OAuth access tokens (`ya29.*`),
 * and custom Gemini gateways without leaking keys into URL query strings.
 */
export const buildGeminiAuthHeaders = (
  apiKey: string,
  extraHeaders?: Readonly<Record<string, string>>
): Record<string, string> => {
  const trimmed = apiKey.trim()
  const authHeader: Record<string, string> = trimmed
    ? trimmed.startsWith('ya29.')
      ? { Authorization: `Bearer ${trimmed}` }
      : { 'x-goog-api-key': trimmed }
    : {}
  return {
    ...authHeader,
    ...(extraHeaders ?? {}),
  }
}

/**
 * Strips the top-level JSON Schema `$schema` meta-header that Gemini tool validators may reject.
 */
export const sanitizeToolParameters = (
  schema: Record<string, unknown>
): Record<string, unknown> => {
  if (!Object.hasOwn(schema, '$schema')) {
    return schema
  }
  const rest = { ...schema }
  delete rest.$schema
  return rest
}
