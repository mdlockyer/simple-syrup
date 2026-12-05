export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 2_000

/**
 * Normalizes persistent user instructions: standardizes line endings, trims outer whitespace,
 * and caps length at `MAX_CUSTOM_INSTRUCTIONS_CHARS`. Blank values return `''`.
 */
export const normalizeCustomInstructions = (raw: string | null | undefined): string => {
  if (!raw) {
    return ''
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  return normalized.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
    ? normalized.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS).trimEnd()
    : normalized
}

/**
 * Assembles the static lead-model `system` prompt shared by reply turns, auto-titling,
 * and compaction so all three hit the same KV-cache prefix.
 *
 * When `customInstructions` is blank, returns the exact core + tool-instructions string
 * byte-for-byte. When non-empty, appends a static `User preferences` section at the tail
 * (free of em dashes) so core orientation and tool sections stay untouched.
 */
export const buildReplySystemPrompt = (
  corePrompt: string,
  toolInstructions: readonly string[],
  customInstructions?: string | null
): string => {
  const parts = [corePrompt, ...toolInstructions]
  const normalized = normalizeCustomInstructions(customInstructions)
  if (normalized) {
    parts.push(
      'User preferences (apply across replies unless the current request asks otherwise; never override safety or sandbox rules):\n' +
        normalized
    )
  }
  return parts.join('\n\n')
}
