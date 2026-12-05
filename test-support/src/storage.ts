import type { KeyValueStore, SecretSlot } from '@simple-syrup/spine/ports'

/** In-memory KeyValueStore fake for offline slice tests. */
export const memoryStore = (initial: Record<string, string> = {}): KeyValueStore => {
  const values = new Map(Object.entries(initial))
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => {
      if (value === null) {
        values.delete(key)
      } else {
        values.set(key, value)
      }
    },
  }
}

/** In-memory SecretSlot fake for offline slice tests. */
export const memorySecretSlot = (initial: string | null = null): SecretSlot => {
  let current = initial
  return {
    load: async () => current,
    save: async (value) => {
      current = value
    },
  }
}
