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
  desktopSessionWorkspace,
  getFileThumbnail,
  listEnvProviderKeyNames,
  listProviderApiKeyIds,
  loadFirecrawlApiKey,
  loadProviderApiKey,
  onFileDrag,
  onFolderDragPreview,
  onFolderDropped,
  onMenuAction,
  onPythonPhase,
  openExternalLinksInBrowser,
  openExternalUrl,
  openRouterSignIn,
  pickFolder,
  pythonInterrupt,
  pythonReset,
  pythonRun,
  pythonRuntimeReset,
  pythonRuntimeStatus,
  pythonStageUpload,
  readDroppedFile,
  readEnvProviderKey,
  saveFirecrawlApiKey,
  saveProviderApiKey,
  setDesktopWindowAppearance,
} from './platform/desktop.js'
import { createAppRuntime } from './runtime.js'
import { AppRuntimeProvider } from './RuntimeContext.js'
import { saveFile } from './saveFile.js'
import { localStore, migrateLegacyStorageKeys } from './storage.js'
import { createIndexedDbBlobStore } from './storage/indexedDbBlobStore.js'
import { setupDocumentTheme } from './theme.js'

migrateLegacyStorageKeys()
ensureKatex()

const rootElement = document.getElementById('root') as HTMLElement

const runtime = createAppRuntime({
  store: localStore,
  blobs: createIndexedDbBlobStore(),
  sessions: createIndexedDbSessionStore(),
  fetch: desktopFetch,
  browserLanguage: typeof navigator === 'undefined' ? 'zh' : navigator.language,
  saveFile,
  syncDocumentTheme: true,
  desktop: {
    browserHost: desktopBrowserHost,
    previewHost: desktopPreviewHost,
    sessionWorkspace: desktopSessionWorkspace,
    mcpHost: desktopMcpHost,
    pythonNative: {
      run: pythonRun,
      interrupt: pythonInterrupt,
      reset: pythonReset,
      stageUpload: pythonStageUpload,
      onPhase: onPythonPhase,
      runtimeStatus: pythonRuntimeStatus,
      resetRuntime: pythonRuntimeReset,
      pickFolder,
      onFolderDropped,
      onFolderDragPreview,
    },
    fileDrop: {
      subscribe: onFileDrag,
      readFile: readDroppedFile,
      getThumbnail: getFileThumbnail,
    },
    localScrape: desktopScrape,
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
