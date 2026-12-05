import { ensureKatex } from '@simple-syrup/lib-markdown'
import { createIndexedDbSessionStore, type StreamTrace } from '@simple-syrup/slice-conversations'
import '@simple-syrup/spine/tokens.css'
import '@fontsource-variable/google-sans-flex/opsz.css'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { AppErrorBoundary } from './AppErrorBoundary.js'
import './global.css'
import {
  desktopBrowserHost,
  desktopEditAction,
  desktopFetch,
  desktopMcpHost,
  desktopPreviewHost,
  desktopScrape,
  focusDesktopMainWindow,
  listEnvProviderKeyNames,
  listProviderApiKeyIds,
  loadFirecrawlApiKey,
  loadKeychainApiKey,
  loadProviderApiKey,
  onMenuAction,
  onPythonPhase,
  openDesktopSettingsWindow,
  openExternalLinksInBrowser,
  openExternalUrl,
  openRouterSignIn,
  pythonInterrupt,
  pythonReset,
  pythonRun,
  pythonRuntimeReset,
  pythonRuntimeStatus,
  pythonStageUpload,
  readEnvProviderKey,
  saveFirecrawlApiKey,
  saveKeychainApiKey,
  saveProviderApiKey,
  sendDesktopSettingsBridgeMessage,
  setDesktopWindowAppearance,
  subscribeDesktopSettingsBridge,
} from './platform/desktop.js'
import { createAppRuntime } from './runtime.js'
import { AppRuntimeProvider } from './RuntimeContext.js'
import { saveFile } from './saveFile.js'
import {
  attachSettingsBridgeHost,
  createSyncedKeyValueStore,
  type SettingsBridgeMessage,
} from './settings/bridge.js'
import { createSettingsWindowRuntime, SettingsWindowApp } from './settings/SettingsWindow.js'
import { localStore } from './storage.js'
import { createIndexedDbBlobStore } from './storage/indexedDbBlobStore.js'
import { setupDocumentTheme } from './theme.js'

const rootElement = document.getElementById('root') as HTMLElement

if (window.__SIMPLE_SYRUP_WINDOW__ === 'settings') {
  const settingsRuntime = createSettingsWindowRuntime(__API_ORIGIN__)
  const renderSettings = () =>
    createRoot(rootElement).render(
      <AppErrorBoundary fullScreen>
        <SettingsWindowApp
          runtime={settingsRuntime}
          initialSection={window.__SIMPLE_SYRUP_SETTINGS_SECTION__}
        />
      </AppErrorBoundary>
    )
  void Promise.race([
    settingsRuntime.hydrate(),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]).then(renderSettings)
} else {
  ensureKatex()

  const syncedStore = createSyncedKeyValueStore(localStore, (key, value) => {
    void sendDesktopSettingsBridgeMessage({ kind: 'kv-changed', key, value }).catch(() => undefined)
  })

  const runtime = createAppRuntime({
    store: syncedStore,
    blobs: createIndexedDbBlobStore(),
    sessions: createIndexedDbSessionStore(),
    fetch: desktopFetch,
    apiOrigin: __API_ORIGIN__,
    browserLanguage: typeof navigator === 'undefined' ? 'zh' : navigator.language,
    saveFile,
    syncDocumentTheme: true,
    desktop: {
      browserHost: desktopBrowserHost,
      previewHost: desktopPreviewHost,
      mcpHost: desktopMcpHost,
      pythonNative: {
        run: pythonRun,
        interrupt: pythonInterrupt,
        reset: pythonReset,
        stageUpload: pythonStageUpload,
        onPhase: onPythonPhase,
        runtimeStatus: pythonRuntimeStatus,
        resetRuntime: pythonRuntimeReset,
      },
      localScrape: desktopScrape,
      accountSecret: { load: loadKeychainApiKey, save: saveKeychainApiKey },
      firecrawlSecret: { load: loadFirecrawlApiKey, save: saveFirecrawlApiKey },
      providerSecrets: {
        get: loadProviderApiKey,
        set: saveProviderApiKey,
        listIds: listProviderApiKeyIds,
      },
      providerSetup: {
        signInWithOpenRouter: openRouterSignIn,
        listEnvKeyNames: listEnvProviderKeyNames,
        readEnvKey: readEnvProviderKey,
      },
      openExternal: openExternalUrl,
      editAction: desktopEditAction,
      openSettingsWindow: openDesktopSettingsWindow,
      onMenuAction,
    },
    ...(__DEV__
      ? {
          onStreamTrace: (trace: StreamTrace) => {
            void fetch('/__dev/stream-trace', {
              method: 'POST',
              body: JSON.stringify({ at: new Date().toISOString(), ...trace }),
            }).catch(() => undefined)
          },
        }
      : {}),
  })

  attachSettingsBridgeHost({
    runtime,
    store: syncedStore,
    saveFile,
    focusMainWindow: () => {
      void focusDesktopMainWindow().catch(() => undefined)
    },
    transport: {
      send: (message) => sendDesktopSettingsBridgeMessage(message),
      listen: (handler) =>
        subscribeDesktopSettingsBridge<SettingsBridgeMessage>((message) => handler(message))
          .dispose,
    },
  })

  setupDocumentTheme(runtime.slices.preferences, {
    onAppearanceChange: ({ preference, backgroundColor }) => {
      void setDesktopWindowAppearance(preference, backgroundColor).catch(() => undefined)
    },
  })

  if (runtime.slices.browser) {
    const browserSlice = runtime.slices.browser
    openExternalLinksInBrowser((url) => {
      void browserSlice.openUrl(url, { initiator: 'user' })
    })
  }

  const render = () =>
    createRoot(rootElement).render(
      <AppRuntimeProvider runtime={runtime}>
        <AppErrorBoundary fullScreen>
          <App />
        </AppErrorBoundary>
      </AppRuntimeProvider>
    )

  void Promise.race([runtime.hydrate(), new Promise((resolve) => setTimeout(resolve, 2000))]).then(
    render
  )
}
