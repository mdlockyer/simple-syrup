import { resolveReasoningLevel, type ModelSpec } from '@deepseek-chat/lib-agent'

const KIBI = 1024
const MEBI = KIBI * KIBI

/**
 * A token count in compact form: binary multiples as written by providers (8192 → `8K`,
 * 1048576 → `1M`), anything else rounded in thousands (32000 → `32K`, 400000 → `400K`).
 */
export const formatTokenCount = (tokens: number): string => {
  const count = Math.max(0, Math.round(tokens))
  if (count >= MEBI && count % MEBI === 0) {
    return `${count / MEBI}M`
  }
  if (count >= 1_000_000) {
    return `${Math.round(count / 100_000) / 10}M`
  }
  if (count >= KIBI && count % KIBI === 0) {
    return `${count / KIBI}K`
  }
  if (count >= 1000) {
    return `${Math.round(count / 1000)}K`
  }
  return String(count)
}

/** What the reasoning control shows for one model at one preset. Levels are numbers only. */
export type ReasoningView = {
  /** Slider bounds and position: `0..N` when the first stop is off, otherwise `1..N`. */
  readonly min: number
  readonly max: number
  readonly value: number
}

/**
 * The reasoning control's content for `spec` at the stored `preset`, or `null` when the model
 * does not reason. The preset is clamped to the model's stops for display only; the stored
 * preset changes only when the user moves the control.
 */
export const describeReasoning = (spec: ModelSpec, preset: number): ReasoningView | null => {
  const resolved = resolveReasoningLevel(spec, preset)
  return resolved ? { min: resolved.min, max: resolved.max, value: resolved.value } : null
}
