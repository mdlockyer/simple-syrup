import type { HttpFetch } from '@simple-syrup/spine/ports'
import { KNOWN_PROVIDERS } from './catalog.js'
import type { KeyDetectionResult, ProviderVerifyResult, WireFormat } from './types.js'

const VERIFY_TIMEOUT_MS = 12_000
const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Auto-detects the most likely provider from a pasted API key prefix.
 * Ambiguous `sk-` keys return `['openai']` vs `['openai', 'mistral']`? OpenAI project/service keys
 * start with `sk-proj-` / `sk-svcacct-`; generic `sk-` is commonly OpenAI or Fireworks/Together.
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
    return { kind: 'ambiguous', candidates: ['openai', 'openrouter', 'togetherai'] }
  }
  return { kind: 'unknown' }
}

const isGeminiWire = (wire: WireFormat): boolean =>
  wire === 'gemini' || wire === 'gemini-interactions'

const normalizeGeminiVerifyBase = (baseUrl: string): string => {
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
    // Non-standard URL: keep trimmed.
  }
  return clean
}

const buildModelsUrl = (baseUrl: string, wire: WireFormat): string => {
  const clean = isGeminiWire(wire)
    ? normalizeGeminiVerifyBase(baseUrl)
    : baseUrl.replace(/\/+$/, '')
  if (wire === 'anthropic') {
    if (clean.endsWith('/v1/models') || clean.endsWith('/models')) {
      return clean
    }
    return clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`
  }
  return clean.endsWith('/models') ? clean : `${clean}/models`
}

const extractModelIds = (payload: unknown): string[] => {
  if (!payload || typeof payload !== 'object') {
    return []
  }
  const data =
    (payload as { data?: unknown; models?: unknown }).data ??
    (payload as { models?: unknown }).models
  if (!Array.isArray(data)) {
    return []
  }
  const ids: string[] = []
  for (const item of data) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim())
    } else if (item && typeof item === 'object') {
      const rec = item as {
        id?: unknown
        name?: unknown
        supportedGenerationMethods?: unknown
      }
      if (typeof rec.id === 'string' && rec.id.trim()) {
        ids.push(rec.id.trim())
      } else if (typeof rec.name === 'string' && rec.name.trim()) {
        if (
          Array.isArray(rec.supportedGenerationMethods) &&
          !rec.supportedGenerationMethods.includes('generateContent')
        ) {
          continue
        }
        const cleaned = rec.name.trim().replace(/^models\//, '')
        if (cleaned) {
          ids.push(cleaned)
        }
      }
    }
  }
  return ids
}

const extractErrorMessage = async (response: Response): Promise<string> => {
  try {
    const text = await response.text()
    if (!text) {
      return response.statusText || `HTTP ${response.status}`
    }
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      if (typeof parsed.error === 'string' && parsed.error) {
        return parsed.error
      }
      if (
        parsed.error &&
        typeof parsed.error === 'object' &&
        typeof parsed.error.message === 'string'
      ) {
        return parsed.error.message
      }
      if (typeof parsed.message === 'string' && parsed.message) {
        return parsed.message
      }
    } catch {
      // Plain-text error body
    }
    return text.slice(0, 180)
  } catch {
    return response.statusText || `HTTP ${response.status}`
  }
}

/**
 * Verifies a provider API key (or probes a custom/local endpoint) at zero token cost via
 * `GET /models`. Never spends tokens.
 */
export const verifyProviderEndpoint = async ({
  fetchFn,
  providerId,
  baseUrl,
  wire,
  apiKey,
  allowEmptyKey = false,
  signal,
}: {
  readonly fetchFn: HttpFetch
  readonly providerId?: string
  readonly baseUrl: string
  readonly wire: WireFormat
  readonly apiKey: string | null
  readonly allowEmptyKey?: boolean
  readonly signal?: AbortSignal
}): Promise<ProviderVerifyResult> => {
  const key = apiKey?.trim() ?? ''
  if (!key && !allowEmptyKey) {
    return { kind: 'invalid' }
  }
  // OpenRouter lists models without a key, so a model list proves nothing there; its key
  // endpoint answers 401 for a bad key and costs nothing either.
  const url =
    providerId === 'openrouter'
      ? `${baseUrl.replace(/\/+$/, '')}/key`
      : buildModelsUrl(baseUrl, wire)
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)

  try {
    const extra = providerId ? KNOWN_PROVIDERS[providerId]?.extraHeaders : undefined
    const headers: Record<string, string> =
      wire === 'anthropic'
        ? {
            'x-api-key': key,
            'anthropic-version': ANTHROPIC_VERSION,
            // The request carries an Origin header (the webview's, or the desktop HTTP plugin's),
            // and without this Anthropic answers 401 for a valid key.
            'anthropic-dangerous-direct-browser-access': 'true',
            ...(extra ?? {}),
          }
        : isGeminiWire(wire)
          ? {
              ...(key
                ? key.startsWith('ya29.')
                  ? { Authorization: `Bearer ${key}` }
                  : { 'x-goog-api-key': key }
                : {}),
              ...(extra ?? {}),
            }
          : {
              ...(key ? { Authorization: `Bearer ${key}` } : {}),
              ...(extra ?? {}),
            }

    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (response.status === 401 || response.status === 403) {
      return { kind: 'invalid' }
    }
    if (!response.ok) {
      const message = await extractErrorMessage(response)
      if (
        isGeminiWire(wire) &&
        response.status === 400 &&
        /API key not valid|API_KEY_INVALID/i.test(message)
      ) {
        return { kind: 'invalid' }
      }
      return { kind: 'failed', message }
    }
    let availableModelIds: string[] = []
    if (providerId === 'openrouter') {
      return { kind: 'valid', availableModelIds }
    }
    try {
      const json: unknown = await response.json()
      availableModelIds = extractModelIds(json)
    } catch {
      // Some gateways return 200 without JSON list; key is still valid.
    }
    return { kind: 'valid', availableModelIds }
  } catch {
    return { kind: 'unreachable' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
