import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createPreferencesSlice } from '@deepseek-chat/slice-preferences'
import { createSubagentsSlice } from '@deepseek-chat/slice-subagents'
import { createVoiceSlice } from '@deepseek-chat/slice-voice'
import { createLocaleStore } from '@deepseek-chat/spine/i18n'
import { noopNoticePort } from '@deepseek-chat/spine/ports'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { createToolRegistry } from '@deepseek-chat/lib-tools'
import { createDeepSeekProvider } from '@deepseek-chat/lib-agent'
import { memoryBlobStore, memoryStore } from '@deepseek-chat/test-support'
import {
  attachSettingsBridgeHost,
  createSettingsBridgeClient,
  createSyncedKeyValueStore,
  type SettingsBridgeMessage,
  type SettingsBridgeTransport,
} from '../settings/bridge.js'
import { createTestRuntime, memorySessionStore } from './testRuntime.js'

const createPairedTransports = (): {
  readonly main: SettingsBridgeTransport
  readonly settings: SettingsBridgeTransport
} => {
  const mainListeners = new Set<(message: SettingsBridgeMessage) => void>()
  const settingsListeners = new Set<(message: SettingsBridgeMessage) => void>()
  return {
    main: {
      send: async (message) => {
        for (const listener of [...settingsListeners]) {
          listener(structuredClone(message))
        }
      },
      listen: (handler) => {
        mainListeners.add(handler)
        return () => {
          mainListeners.delete(handler)
        }
      },
    },
    settings: {
      send: async (message) => {
        for (const listener of [...mainListeners]) {
          listener(structuredClone(message))
        }
      },
      listen: (handler) => {
        settingsListeners.add(handler)
        return () => {
          settingsListeners.delete(handler)
        }
      },
    },
  }
}

describe('native settings window routing & cross-window bridge', () => {
  it('delegates openSettings to the native window on desktop and keeps the web modal fallback', () => {
    const opened: (string | undefined)[] = []
    const desktopRuntime = createTestRuntime({
      platform: 'desktop',
      desktop: {
        openSettingsWindow: async (section) => {
          opened.push(section)
        },
      },
    })
    assert.equal(desktopRuntime.usesNativeSettingsWindow, true)
    desktopRuntime.settingsDialog.open('mcp')
    desktopRuntime.settingsDialog.openFromShortcut()
    assert.equal(desktopRuntime.settingsDialog.ensureApiKey(), false)
    assert.deepEqual(opened, ['mcp', undefined, 'apiKey'])
    assert.equal(desktopRuntime.settingsDialog.useStore.getState().open, false)
    desktopRuntime.dispose()

    const webRuntime = createTestRuntime({ platform: 'web' })
    assert.equal(webRuntime.usesNativeSettingsWindow, false)
    webRuntime.settingsDialog.open('data')
    assert.equal(webRuntime.settingsDialog.useStore.getState().open, true)
    assert.equal(webRuntime.settingsDialog.useStore.getState().section, 'data')
    webRuntime.dispose()
  })

  it('keeps main as the single state owner and syncs all four tabs live over the bridge', async () => {
    const transports = createPairedTransports()
    const mainBaseStore = memoryStore()
    const settingsBaseStore = memoryStore()
    const sharedBlobs = memoryBlobStore()

    let savedDeepSeekKey: string | null = 'sk-initial-1234'
    let savedFirecrawlKey: string | null = null
    let pythonResets = 0
    let mainFocused = 0
    const exportedFiles: { name: string; size: number }[] = []

    const mainStore = createSyncedKeyValueStore(mainBaseStore, (key, value) => {
      void transports.main.send({ kind: 'kv-changed', key, value })
    })

    const runtime = createTestRuntime({
      platform: 'desktop',
      store: mainStore,
      blobs: sharedBlobs,
      sessions: memorySessionStore([
        {
          id: 'session-1',
          title: 'First chat',
          createdAt: 1000,
          updatedAt: 2000,
          messages: [],
        },
      ]),
      saveFile: async (name, blob) => {
        exportedFiles.push({ name, size: blob.size })
      },
      desktop: {
        accountSecret: {
          load: async () => savedDeepSeekKey,
          save: async (value) => {
            savedDeepSeekKey = value
          },
        },
        firecrawlSecret: {
          load: async () => savedFirecrawlKey,
          save: async (value) => {
            savedFirecrawlKey = value
          },
        },
        pythonNative: {
          run: async () => {
            throw new Error('unused')
          },
          interrupt: async () => undefined,
          reset: async () => undefined,
          stageUpload: async () => '',
          onPhase: () => () => undefined,
          runtimeStatus: async () => ({
            ready: true,
            version: '3.12.9',
            venvPython: '/venv/bin/python',
            packages: ['numpy'],
          }),
          resetRuntime: async () => {
            pythonResets += 1
          },
        },
      },
    })

    await runtime.hydrate()

    const detachHost = attachSettingsBridgeHost({
      runtime,
      store: mainStore,
      transport: transports.main,
      saveFile: async (name, blob) => {
        exportedFiles.push({ name, size: blob.size })
      },
      focusMainWindow: () => {
        mainFocused += 1
      },
    })

    let idCounter = 0
    const client = createSettingsBridgeClient({
      baseStore: settingsBaseStore,
      blobs: sharedBlobs,
      transport: transports.settings,
      notify: noopNoticePort,
      newId: () => `id-${++idCounter}`,
    })

    await client.ready()

    // 1. General tab: Preferences, Voice, Subagents sync live into main without leaking keys to app/.
    const settingsLocale = createLocaleStore('en-US')
    const settingsPrefs = createPreferencesSlice({
      store: client.store,
      locale: settingsLocale,
      browserLanguage: 'en-US',
    })
    const settingsVoice = createVoiceSlice({
      log: new EventLog(),
      fetch: async () => new Response(),
      apiOrigin: 'https://api.deepseek.com',
      apiKey: () => null,
      store: client.store,
    })
    const settingsSubagents = createSubagentsSlice({
      log: new EventLog(),
      provider: createDeepSeekProvider({
        fetch: async () => new Response(),
        apiOrigin: 'https://api.deepseek.com',
        getApiKey: () => null,
      }),
      toolHost: createToolRegistry([]),
      store: client.store,
    })

    settingsPrefs.setThemePreference('dark')
    settingsPrefs.setLocale('zh-CN')
    settingsPrefs.setCustomInstructions('Always answer concisely.')
    settingsPrefs.setCustomInstructionsEnabled(false)
    settingsVoice.setTtsVoice('tide')
    settingsSubagents.setEnabled(false)

    assert.equal(runtime.slices.preferences?.getThemePreference(), 'dark')
    assert.equal(runtime.slices.preferences?.getLocale(), 'zh-CN')
    assert.equal(runtime.slices.preferences?.getCustomInstructions(), 'Always answer concisely.')
    assert.equal(runtime.slices.preferences?.getCustomInstructionsEnabled(), false)
    assert.equal(runtime.slices.preferences?.getEffectiveCustomInstructions(), '')
    assert.equal(runtime.slices.voice?.getTtsVoice(), 'tide')
    assert.equal(runtime.slices.subagents?.isEnabled(), false)

    // Re-enabling from main syncs back to the Settings window immediately
    runtime.slices.preferences?.setCustomInstructionsEnabled(true)
    assert.equal(settingsPrefs.getCustomInstructionsEnabled(), true)
    assert.equal(settingsPrefs.getEffectiveCustomInstructions(), 'Always answer concisely.')

    // 2. Python runtime status + reset proxy cleanly through main.
    const pyStatus = await client.pythonRuntime.status()
    assert.equal(pyStatus.ready, true)
    assert.equal(pyStatus.version, '3.12.9')
    await client.pythonRuntime.reset()
    assert.equal(pythonResets, 1)

    // 3. API keys tab: loading & saving updates main's Account and WebResearch slices live.
    assert.equal(await client.accountSecret.load(), 'sk-initial-1234')
    await client.accountSecret.save('sk-updated-9999')
    assert.equal(runtime.slices.account.getApiKey(), 'sk-updated-9999')
    assert.equal(savedDeepSeekKey, 'sk-updated-9999')

    await client.firecrawlSecret.save('fc-new-key')
    assert.equal(runtime.slices.webResearch?.getApiKey(), 'fc-new-key')
    assert.equal(await client.firecrawlSecret.load(), 'fc-new-key')

    // 4. MCP tab: mutations drive main's single McpClient and push live snapshots back.
    const added = await client.mcpPort.addServer(
      {
        name: 'Demo HTTP',
        enabled: false,
        approvalPolicy: 'ask-changes',
        config: { transport: 'http', url: 'https://example.com/mcp', headers: {} },
        disabledTools: [],
      },
      undefined,
      { waitForConnect: false }
    )
    assert.equal(runtime.slices.mcp?.getServers().length, 1)
    assert.equal(client.mcpPort.getServers().length, 1)
    assert.equal(client.mcpPort.getServers()[0]?.id, added.id)

    client.mcpPort.setCimdUrl('https://example.com/client.json')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(runtime.slices.mcp?.settingsPort.getCimdUrl(), 'https://example.com/client.json')

    // 5. Data tab: archived chats bridge RPCs, export, and clearHistory drive main directly.
    assert.equal(await client.archivedChatsPort.archiveAllActive(), 1)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().archived.length, 1)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().activeCount, 0)

    await client.archivedChatsPort.openSession('session-1')
    assert.equal(runtime.slices.conversations.getState().activeId, 'session-1')
    assert.equal(mainFocused, 1)

    assert.equal(await client.archivedChatsPort.unarchiveSession('session-1'), true)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().archived.length, 0)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().activeCount, 1)

    // Re-archive via bridge preserves explicit archivedAt (Undo-from-unarchive path).
    assert.equal(await client.archivedChatsPort.archiveSession('session-1', 42_000), true)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().archived.length, 1)
    assert.equal(
      runtime.slices.conversations.getArchivedChatsState().archived[0]?.archivedAt,
      42_000
    )

    // Bulk unarchive over bridge restores all archived sessions.
    assert.equal(await client.archivedChatsPort.unarchiveAllArchived(), 1)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().archived.length, 0)
    assert.equal(runtime.slices.conversations.getArchivedChatsState().activeCount, 1)

    assert.equal(await client.archivedChatsPort.archiveAllActive(), 1)
    assert.equal(await client.archivedChatsPort.deleteSession('session-1'), true)
    assert.equal(runtime.slices.conversations.getState().sessions.length, 0)

    // Restore one session to test export & clearHistory over bridge.
    await runtime.slices.conversations.replaceSessions(async () => ({
      sessions: [
        {
          id: 'session-2',
          title: 'Second chat',
          createdAt: 1000,
          updatedAt: 2000,
          messages: [],
        },
      ],
      blobs: [],
    }))

    await client.dataSettingsActions.exportHistory()
    assert.equal(exportedFiles.length, 1)
    assert.ok(exportedFiles[0]?.name.endsWith('.zip'))
    assert.ok((exportedFiles[0]?.size ?? 0) > 0)

    await client.dataSettingsActions.clearHistory()
    assert.equal(runtime.slices.conversations.getState().sessions.length, 0)
    assert.equal(runtime.slices.conversations.getHistoryState().empty, true)

    settingsSubagents.dispose()
    settingsVoice.dispose()
    settingsPrefs.dispose()
    client.dispose()
    detachHost()
    mainStore.dispose()
    runtime.dispose()
  })

  it('preserves stored custom-endpoint API key and allowEmptyKey across JSON-serialized bridge RPCs', async () => {
    const mainListeners = new Set<(message: SettingsBridgeMessage) => void>()
    const settingsListeners = new Set<(message: SettingsBridgeMessage) => void>()
    const jsonRoundTrip = (msg: SettingsBridgeMessage): SettingsBridgeMessage =>
      JSON.parse(JSON.stringify(msg)) as SettingsBridgeMessage
    const transports = {
      main: {
        send: async (message: SettingsBridgeMessage) => {
          for (const listener of [...settingsListeners]) {
            listener(jsonRoundTrip(message))
          }
        },
        listen: (handler: (message: SettingsBridgeMessage) => void) => {
          mainListeners.add(handler)
          return () => {
            mainListeners.delete(handler)
          }
        },
      },
      settings: {
        send: async (message: SettingsBridgeMessage) => {
          for (const listener of [...mainListeners]) {
            listener(jsonRoundTrip(message))
          }
        },
        listen: (handler: (message: SettingsBridgeMessage) => void) => {
          settingsListeners.add(handler)
          return () => {
            settingsListeners.delete(handler)
          }
        },
      },
    }

    const mainBaseStore = memoryStore()
    const settingsBaseStore = memoryStore()
    const mainStore = createSyncedKeyValueStore(mainBaseStore, (key, value) => {
      void transports.main.send({ kind: 'kv-changed', key, value })
    })
    const secretMap = new Map<string, string>()
    const probeAuthHeaders: Array<string | undefined> = []

    const runtime = createTestRuntime({
      platform: 'desktop',
      store: mainStore,
      fetch: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (url.includes('models.dev')) {
          return new Response(null, { status: 304 })
        }
        if (url === 'https://gateway.example.com/v1/models') {
          probeAuthHeaders.push(headers.Authorization)
          if (headers.Authorization === 'Bearer sk-bridge-secret') {
            return new Response(JSON.stringify({ data: [{ id: 'gw-1' }, { id: 'gw-2' }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return new Response('{}', { status: 401 })
        }
        return new Response('{}', { status: 404 })
      },
      desktop: {
        providerSecrets: {
          get: async (id) => secretMap.get(id) ?? null,
          set: async (id, key) => {
            if (key?.trim()) {
              secretMap.set(id, key.trim())
            } else {
              secretMap.delete(id)
            }
          },
          listIds: async () => [...secretMap.keys()].sort(),
        },
      },
    })

    const detachHost = attachSettingsBridgeHost({
      runtime,
      store: mainStore,
      transport: transports.main,
      saveFile: async () => undefined,
    })
    const client = createSettingsBridgeClient({
      baseStore: settingsBaseStore,
      blobs: memoryBlobStore(),
      transport: transports.settings,
      notify: noopNoticePort,
      newId: () => 'bridge-test-id',
    })
    await client.ready()

    client.providersPort.setEnabled(true)
    const created = await client.providersPort.probeAndSaveCustomEndpoint({
      name: 'Gateway',
      baseUrl: 'https://gateway.example.com/v1',
      wire: 'openai',
      apiKey: 'sk-bridge-secret',
      manualModels: ['gw-1'],
    })
    assert.equal(created.kind, 'saved')
    if (created.kind !== 'saved') {
      return
    }
    assert.equal(secretMap.get(created.endpoint.id), 'sk-bridge-secret')

    // Re-probe and save without re-entering key over JSON-serialized RPC
    const updated = await client.providersPort.probeAndSaveCustomEndpoint({
      id: created.endpoint.id,
      name: 'Gateway Renamed',
      baseUrl: 'https://gateway.example.com/v1',
      wire: 'openai',
      apiKey: '',
      manualModels: [],
    })
    assert.equal(updated.kind, 'saved')
    if (updated.kind !== 'saved') {
      return
    }
    assert.equal(updated.endpoint.allowEmptyKey, false)
    assert.deepEqual(updated.endpoint.enabledModels, ['gw-1', 'gw-2'])
    assert.equal(secretMap.get(created.endpoint.id), 'sk-bridge-secret')
    assert.deepEqual(probeAuthHeaders, ['Bearer sk-bridge-secret', 'Bearer sk-bridge-secret'])

    // Direct saveCustomEndpoint(config, undefined) over JSON-serialized RPC must NOT wipe the key!
    await client.providersPort.saveCustomEndpoint(
      { ...updated.endpoint, name: 'Gateway Direct' },
      undefined
    )
    assert.equal(secretMap.get(created.endpoint.id), 'sk-bridge-secret')

    client.dispose()
    detachHost()
    mainStore.dispose()
    runtime.dispose()
  })
})
