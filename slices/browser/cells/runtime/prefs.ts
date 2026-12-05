import type { KeyValueStore } from '@simple-syrup/spine/ports'
import type { LocalhostPreference } from '../../kernel/index.js'

/** Storage key kept from the original app so the saved choice survives the upgrade. */
const ALLOW_LOCALHOST_KEY = 'simple-syrup:browser-allow-localhost'

/** Whether the model may navigate the built-in browser to localhost / private addresses. */
export const createLocalhostPreference = (store: KeyValueStore): LocalhostPreference => {
  const read = () => store.get(ALLOW_LOCALHOST_KEY) === 'true'
  let allow = read()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const unsubscribeStore =
    store.subscribe?.((key) => {
      if (key !== ALLOW_LOCALHOST_KEY) {
        return
      }
      const next = read()
      if (next !== allow) {
        allow = next
        notify()
      }
    }) ?? (() => {})
  return {
    get: () => allow,
    set: (next: boolean) => {
      allow = next
      store.set(ALLOW_LOCALHOST_KEY, String(next))
      notify()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: () => {
      unsubscribeStore()
      listeners.clear()
    },
  }
}
