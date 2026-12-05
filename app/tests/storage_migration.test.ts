import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { migrateLegacyStorageKeys } from '../storage.js'

const createFakeStorage = (initial: Record<string, string> = {}): Storage => {
  const map = new Map(Object.entries(initial))
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key)
    },
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

describe('migrateLegacyStorageKeys', () => {
  it('migrates chat-demo:* keys to simple-syrup:* and removes legacy entries', () => {
    const storage = createFakeStorage({
      'chat-demo:theme-preference': 'dark',
      'chat-demo:sider-width': '260',
      'chat-demo:byok-active-model': 'deepseek/deepseek-chat',
      'unrelated-key': 'keep-me',
    })

    const count = migrateLegacyStorageKeys(storage)
    assert.equal(count, 3)
    assert.equal(storage.getItem('simple-syrup:theme-preference'), 'dark')
    assert.equal(storage.getItem('simple-syrup:sider-width'), '260')
    assert.equal(storage.getItem('simple-syrup:byok-active-model'), 'deepseek/deepseek-chat')
    assert.equal(storage.getItem('chat-demo:theme-preference'), null)
    assert.equal(storage.getItem('chat-demo:sider-width'), null)
    assert.equal(storage.getItem('chat-demo:byok-active-model'), null)
    assert.equal(storage.getItem('unrelated-key'), 'keep-me')

    // Second pass is an idempotent no-op.
    assert.equal(migrateLegacyStorageKeys(storage), 0)
  })

  it('preserves existing simple-syrup:* values without overwriting while removing stale chat-demo:* keys', () => {
    const storage = createFakeStorage({
      'chat-demo:locale': 'zh-CN',
      'simple-syrup:locale': 'en-US',
    })

    const count = migrateLegacyStorageKeys(storage)
    assert.equal(count, 0)
    assert.equal(storage.getItem('simple-syrup:locale'), 'en-US')
    assert.equal(storage.getItem('chat-demo:locale'), null)
  })

  it('swallows storage access errors gracefully', () => {
    const broken: Storage = {
      get length(): number {
        throw new Error('SecurityError')
      },
      clear: () => {},
      getItem: () => null,
      key: () => null,
      removeItem: () => {},
      setItem: () => {},
    }

    assert.equal(migrateLegacyStorageKeys(broken), 0)
    assert.equal(migrateLegacyStorageKeys(null), 0)
  })
})
