import { createDeepSeekProvider } from '@simple-syrup/lib-agent'
import { createToolRegistry } from '@simple-syrup/lib-tools'
import type { HttpFetch } from '@simple-syrup/spine/ports'
import { EventLog } from '@simple-syrup/spine/runtime'
import { memoryBlobStore, memoryStore } from '@simple-syrup/test-support'
import { createConversationsSlice, type ConversationsDeps } from '@simple-syrup/slice-conversations'
import { memorySessionStore } from './memorySessionStore.js'

export type TestSliceOverrides = Partial<ConversationsDeps> & {
  readonly apiOrigin?: string
  readonly fetch?: HttpFetch
  readonly getApiKey?: () => string | null
}

/** Creates an isolated conversations slice instance with in-memory offline ports. */
export const createTestSlice = (overrides: TestSliceOverrides = {}) => {
  const { apiOrigin, fetch, getApiKey, provider, ...rest } = overrides
  return createConversationsSlice({
    log: new EventLog(),
    provider:
      provider ??
      createDeepSeekProvider({
        apiOrigin: apiOrigin ?? 'https://api.test',
        fetch:
          fetch ??
          ((url) => {
            throw new Error(`Unexpected offline fetch in conversations test: ${String(url)}`)
          }),
        getApiKey: getApiKey ?? (() => 'sk-test'),
      }),
    store: memoryStore(),
    blobs: memoryBlobStore(),
    sessions: memorySessionStore(),
    tools: createToolRegistry([]),
    platform: 'web',
    getLocationLabel: () => '',
    ui: {
      voice: null,
      openSettings: () => {},
      openInApp: null,
      saveFile: async () => {},
    },
    ...rest,
  })
}
