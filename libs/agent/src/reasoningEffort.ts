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

/**
 * Identifies canonical `ThinkingBlock.signature` payloads created by `OpenAIResponsesProvider`
 * so cross-provider model switches never forward OpenAI encrypted reasoning blobs to Anthropic
 * or DeepSeek (and vice versa).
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
