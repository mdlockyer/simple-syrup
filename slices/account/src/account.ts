import type { HttpFetch, SecretSlot } from '@simple-syrup/spine/ports'

/** Outcome of verifying a DeepSeek API key against `/models`. */
export type KeyCheck =
  | { readonly kind: 'valid' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'failed'; readonly message: string }

export type AccountState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly apiKey: string | null }

export type AccountParams = { verifyTimeoutMs: number }

export const DEFAULT_ACCOUNT_PARAMS: AccountParams = { verifyTimeoutMs: 15_000 }

export type AccountDeps = {
  /** Desktop private storage for the user's DeepSeek API key. */
  readonly secret: SecretSlot
  readonly fetch: HttpFetch
  /** DeepSeek API origin, e.g. https://api.deepseek.com */
  readonly apiOrigin: string
  readonly params?: Partial<AccountParams>
}

const clean = (key: string | null) => key?.trim() || null

/** Sends one GET with a timeout and maps the outcome to a KeyCheck. */
const checkKey = async (
  fetch: HttpFetch,
  url: string,
  apiKey: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<KeyCheck> => {
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) {
    controller.abort(signal.reason)
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
    return { kind: 'unreachable' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (response.ok) {
    return { kind: 'valid' }
  }
  if (response.status === 401) {
    return { kind: 'invalid' }
  }
  const text = await response.text().catch(() => '')
  let message = text || response.statusText
  try {
    const body = JSON.parse(text) as { error?: unknown }
    const error = body.error
    if (typeof error === 'string') {
      message = error
    } else if (
      typeof error === 'object' &&
      error !== null &&
      typeof (error as { message?: unknown }).message === 'string'
    ) {
      message = (error as { message: string }).message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return { kind: 'failed', message }
}

export const createAccount = (deps: AccountDeps) => {
  const params = { ...DEFAULT_ACCOUNT_PARAMS, ...deps.params }
  const { secret } = deps
  let state: AccountState = { status: 'loading' }
  const listeners = new Set<() => void>()

  const setState = (next: AccountState) => {
    state = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  let hydration: Promise<void> | null = null
  const hydrate = (): Promise<void> => {
    hydration ??= (async () => {
      let apiKey: string | null = null
      try {
        apiKey = clean(await secret.load())
      } catch {
        apiKey = null
      }
      // A key saved through setApiKey while hydrating wins over what was read.
      if (state.status === 'loading') {
        setState({ status: 'ready', apiKey })
      }
    })()
    return hydration
  }

  const setApiKey = async (key: string | null): Promise<void> => {
    const apiKey = clean(key)
    await secret.save(apiKey)
    setState({ status: 'ready', apiKey })
  }

  const verifyKey = (key: string, signal?: AbortSignal): Promise<KeyCheck> =>
    checkKey(deps.fetch, `${deps.apiOrigin}/models`, key.trim(), params.verifyTimeoutMs, signal)

  return {
    getState: () => state,
    getApiKey: () => (state.status === 'ready' ? state.apiKey : null),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    hydrate,
    setApiKey,
    verifyKey,
    dispose: () => {
      listeners.clear()
    },
  }
}

export type Account = ReturnType<typeof createAccount>
