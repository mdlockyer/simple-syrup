import type { KeyDetectionResult, SetupProviderId } from './types.js'

/** Order of the first-run logo rail, the provider grid, and detection. */
export const SETUP_PROVIDERS: readonly SetupProviderId[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'openrouter',
  'xai',
  'mistral',
  'groq',
  'togetherai',
  'fireworks-ai',
]

const isSetupProvider = (id: string): id is SetupProviderId =>
  (SETUP_PROVIDERS as readonly string[]).includes(id)

/** Provider key environment variables the host may find, and which provider each maps to. */
export const ENV_KEY_PROVIDERS: Readonly<Record<string, SetupProviderId>> = {
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
  GEMINI_API_KEY: 'google',
  GOOGLE_API_KEY: 'google',
  DEEPSEEK_API_KEY: 'deepseek',
  OPENROUTER_API_KEY: 'openrouter',
  XAI_API_KEY: 'xai',
  GROQ_API_KEY: 'groq',
  MISTRAL_API_KEY: 'mistral',
  TOGETHER_API_KEY: 'togetherai',
  FIREWORKS_API_KEY: 'fireworks-ai',
}

/**
 * Auto-detects the most likely provider from a pasted API key prefix.
 * OpenAI project/service keys start with `sk-proj-` / `sk-svcacct-`; generic `sk-` keys are
 * ambiguous across OpenAI, DeepSeek, OpenRouter, and Together AI.
 */
export const detectProviderFromKey = (rawKey: string): KeyDetectionResult => {
  const key = rawKey.trim()
  if (!key) {
    return { kind: 'unknown' }
  }
  if (key.startsWith('sk-ant-')) {
    return { kind: 'exact', providerId: 'anthropic' }
  }
  if (key.startsWith('sk-or-v1-') || key.startsWith('sk-or-')) {
    return { kind: 'exact', providerId: 'openrouter' }
  }
  if (key.startsWith('AIza')) {
    return { kind: 'exact', providerId: 'google' }
  }
  if (key.startsWith('gsk_')) {
    return { kind: 'exact', providerId: 'groq' }
  }
  if (key.startsWith('xai-')) {
    return { kind: 'exact', providerId: 'xai' }
  }
  if (key.startsWith('fw_')) {
    return { kind: 'exact', providerId: 'fireworks-ai' }
  }
  if (key.startsWith('tgp_v1_')) {
    return { kind: 'exact', providerId: 'togetherai' }
  }
  if (key.startsWith('sk-proj-') || key.startsWith('sk-svcacct-')) {
    return { kind: 'exact', providerId: 'openai' }
  }
  if (key.startsWith('sk-')) {
    return { kind: 'ambiguous', candidates: ['openai', 'deepseek', 'openrouter', 'togetherai'] }
  }
  return { kind: 'unknown' }
}

export type KeyDetection =
  | { readonly kind: 'empty' }
  | { readonly kind: 'exact'; readonly providerId: SetupProviderId }
  | { readonly kind: 'unclear' }

const KNOWN_KEY_PREFIXES = [
  'sk-svcacct-',
  'sk-or-v1-',
  'sk-proj-',
  'sk-ant-',
  'tgp_v1_',
  'sk-or-',
  'AIza',
  'gsk_',
  'xai-',
  'sk-',
  'fw_',
] as const

/**
 * Redacts a raw API key into a non-secret display mask (`prefix + •••••••••• + last 4`).
 * Short keys are masked completely so secret material is never exposed in UI state.
 */
export const maskProviderKey = (rawKey: string): string => {
  const key = rawKey.trim()
  if (key.length < 10) {
    return '•'.repeat(Math.max(4, key.length))
  }
  const matchedPrefix = KNOWN_KEY_PREFIXES.find(
    (prefix) => key.startsWith(prefix) && key.length >= prefix.length + 8
  )
  const prefix = matchedPrefix ?? key.slice(0, 2)
  return `${prefix}${'•'.repeat(10)}${key.slice(-4)}`
}

/** What the key's prefix says for first-run setup. A bare `sk-` key is unclear and asks once. */
export const detectSetupKey = (raw: string): KeyDetection => {
  if (!raw.trim()) {
    return { kind: 'empty' }
  }
  const detected = detectProviderFromKey(raw)
  return detected.kind === 'exact' && isSetupProvider(detected.providerId)
    ? { kind: 'exact', providerId: detected.providerId }
    : { kind: 'unclear' }
}
