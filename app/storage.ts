import type { KeyValueStore } from '@simple-syrup/spine/ports'

const LEGACY_STORAGE_PREFIX = 'chat-demo:'
const CURRENT_STORAGE_PREFIX = 'simple-syrup:'

/**
 * One-time silent migration of legacy `chat-demo:*` localStorage keys to `simple-syrup:*`.
 * Preserves any existing `simple-syrup:*` value without overwriting it and removes legacy keys
 * so repeated calls are fast no-ops.
 */
export const migrateLegacyStorageKeys = (
  storage: Storage | null = typeof localStorage === 'undefined' ? null : localStorage
): number => {
  if (!storage) {
    return 0
  }
  try {
    const legacyKeys: string[] = []
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (key?.startsWith(LEGACY_STORAGE_PREFIX)) {
        legacyKeys.push(key)
      }
    }
    let migrated = 0
    for (const oldKey of legacyKeys) {
      const nextKey = `${CURRENT_STORAGE_PREFIX}${oldKey.slice(LEGACY_STORAGE_PREFIX.length)}`
      const oldValue = storage.getItem(oldKey)
      if (oldValue !== null && storage.getItem(nextKey) === null) {
        storage.setItem(nextKey, oldValue)
        migrated += 1
      }
      storage.removeItem(oldKey)
    }
    return migrated
  } catch {
    return 0
  }
}

/**
 * localStorage as the spine KeyValueStore. When storage is unavailable (private mode, quota),
 * reads return null and writes are dropped: the owning slice keeps the value in memory for the
 * session, as before.
 */
export const localStore: KeyValueStore = {
  get: (key) => {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set: (key, value) => {
    try {
      if (value === null) {
        localStorage.removeItem(key)
      } else {
        localStorage.setItem(key, value)
      }
    } catch {
      // Storage unavailable: keep value in memory for this session only.
    }
  },
}
