import type { SecretSlot } from '@simple-syrup/spine/ports'

export type FirecrawlKeyState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly apiKey: string | null }

const clean = (key: string | null) => key?.trim() || null

/** The user's optional Firecrawl key stored in the desktop host's private secret slot. */
export const createKeyStore = ({ secret }: { secret: SecretSlot }) => {
  let state: FirecrawlKeyState = { status: 'loading' }
  const listeners = new Set<() => void>()

  const setState = (next: FirecrawlKeyState) => {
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
    dispose: () => {
      listeners.clear()
    },
  }
}

export type KeyStore = ReturnType<typeof createKeyStore>
