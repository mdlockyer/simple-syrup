import type { HttpFetch } from '@deepseek-chat/spine/ports'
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

const buildModelsUrl = (baseUrl: string, wire: WireFormat): string => {
  const clean = baseUrl.replace(/\/+$/, '')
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
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { id?: unknown }).id === 'string'
    ) {
      const id = (item as { id: string }).id.trim()
      if (id) {
        ids.push(id)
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
  const url = buildModelsUrl(baseUrl, wire)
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
      return { kind: 'failed', message: await extractErrorMessage(response) }
    }
    let availableModelIds: string[] = []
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
