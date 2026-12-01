import {
  DEEPSEEK_MODELS,
  DEFAULT_DEEPSEEK_MODEL,
  createDeepSeekProvider,
  resolveModelSpec,
} from '@deepseek-chat/lib-agent'
import { createToolRegistry } from '@deepseek-chat/lib-tools'
import {
  ContextMenuHost,
  IconDataOutline16,
  IconKeyOutline16,
  IconPlugOutline16,
  IconSettingsOutline16,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  ToastViewport,
  UiProvider,
  copyText,
  createContextMenuCoordinator,
  createNoticeBus,
  createOverlayCoordinator,
} from '@deepseek-chat/lib-ui'
import { createAccountSlice } from '@deepseek-chat/slice-account'
import { createBrowserSlice } from '@deepseek-chat/slice-browser'
import {
  REASONING_EFFORT_KEY,
  createArchivedChatsViews,
  createReasoningEffortSetting,
  readReasoningEffort,
} from '@deepseek-chat/slice-conversations'
import { createDataSettingsViews } from '@deepseek-chat/slice-history-backup'
import { createMcpSettings } from '@deepseek-chat/slice-mcp'
import { createPreferencesSlice } from '@deepseek-chat/slice-preferences'
import { createProvidersSettingsView } from '@deepseek-chat/slice-providers'
import { createPythonSlice } from '@deepseek-chat/slice-python'
import { createSubagentsSlice } from '@deepseek-chat/slice-subagents'
import { createVoiceSlice } from '@deepseek-chat/slice-voice'
import { createWebResearchSlice } from '@deepseek-chat/slice-web-research'
import { LocaleProvider, createLocaleStore, useLocale } from '@deepseek-chat/spine/i18n'
import { noopOverlayPort, type PanelSlot } from '@deepseek-chat/spine/ports'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { useEffect, useState, type ReactNode } from 'react'
import { createFallbackContextMenuHandler } from '../contextMenu.js'
import { useTranslate, type TranslationKey } from '../i18n/index.js'
import {
  desktopEditAction,
  desktopFetch,
  onDesktopSettingsNavigate,
  openExternalLinksInBrowser,
  openExternalUrl,
  sendDesktopSettingsBridgeMessage,
  showDesktopSettingsWindow,
  subscribeDesktopSettingsBridge,
} from '../platform/desktop.js'
import type { AppSettingsSection } from '../runtime.js'
import { localStore } from '../storage.js'
import { createIndexedDbBlobStore } from '../storage/indexedDbBlobStore.js'
import { setupDocumentTheme } from '../theme.js'
import { createId } from '../utils/id.js'
import { createSettingsBridgeClient, type SettingsBridgeMessage } from './bridge.js'
import styles from './SettingsWindow.module.css'

const noopPanelSlot: PanelSlot = {
  useStageSize: () => null,
  setStageSize: () => undefined,
  setResizing: () => undefined,
  isResizing: () => false,
  isOpen: () => false,
  open: () => undefined,
  close: () => undefined,
  setAnimating: () => undefined,
  getLayout: () => ({
    activeSessionId: null,
    animating: false,
    resizing: false,
    overlayLocked: false,
    width: 0,
  }),
  subscribe: () => () => undefined,
  useLayout: (select) =>
    select({
      activeSessionId: null,
      animating: false,
      resizing: false,
      overlayLocked: false,
      width: 0,
    }),
}

const normalizeSection = (raw: string | undefined): AppSettingsSection =>
  raw === 'apiKey' || raw === 'mcp' || raw === 'data' ? raw : 'general'

/**
 * Self-contained native OS Settings window runtime.
 * Renders the exact slice-owned Settings views while delegating secrets, MCP connections,
 * Python runtime actions, and chat-history operations to `"main"` over the Settings bridge.
 */
export const createSettingsWindowRuntime = (apiOrigin: string) => {
  const log = new EventLog()
  const locale = createLocaleStore()
  const notices = createNoticeBus()
  const overlays = createOverlayCoordinator()
  const contextMenu = createContextMenuCoordinator()
  const blobs = createIndexedDbBlobStore()

  let resolveListenerReady: (() => void) | null = null
  const listenerReady = new Promise<void>((resolve) => {
    resolveListenerReady = resolve
  })

  const bridge = createSettingsBridgeClient({
    baseStore: localStore,
    blobs,
    notify: notices,
    newId: createId,
    transport: {
      send: (message) => sendDesktopSettingsBridgeMessage(message),
      ready: listenerReady,
      listen: (handler) => {
        const sub = subscribeDesktopSettingsBridge<SettingsBridgeMessage>((message) =>
          handler(message)
        )
        void sub.ready.then(() => {
          resolveListenerReady?.()
        })
        return sub.dispose
      },
    },
  })

  const preferences = createPreferencesSlice({
    store: bridge.store,
    locale,
    browserLanguage: typeof navigator === 'undefined' ? 'en-US' : navigator.language,
  })

  const account = createAccountSlice({
    store: bridge.store,
    secret: bridge.accountSecret,
    fetch: desktopFetch,
    apiOrigin,
  })

  const webResearch = createWebResearchSlice({
    fetch: desktopFetch,
    store: bridge.store,
    secret: bridge.firecrawlSecret,
    localScrape: async () => {
      throw new Error('Local scrape is unavailable in the Settings window')
    },
  })

  const voice = createVoiceSlice({
    log,
    fetch: desktopFetch,
    apiOrigin,
    apiKey: () => account.getApiKey(),
    store: bridge.store,
    notify: notices,
  })

  const subagents = createSubagentsSlice({
    log,
    provider: createDeepSeekProvider({
      fetch: desktopFetch,
      apiOrigin,
      getApiKey: () => null,
    }),
    toolHost: createToolRegistry([]),
    store: bridge.store,
    newId: createId,
  })

  const browser = createBrowserSlice({
    log,
    host: null,
    panel: noopPanelSlot,
    store: bridge.store,
    openExternal: openExternalUrl,
    notify: notices,
    newId: createId,
  })

  const python = createPythonSlice({
    log,
    native: {
      run: async () => {
        throw new Error('Python execution is unavailable in the Settings window')
      },
      interrupt: async () => undefined,
      reset: async () => undefined,
      stageUpload: async () => '',
      onPhase: () => () => undefined,
      runtimeStatus: bridge.pythonRuntime.status,
      resetRuntime: bridge.pythonRuntime.reset,
    },
    pyodideIndexURL: '',
    store: bridge.store,
    notify: notices,
    newId: createId,
  })

  const McpSettings = createMcpSettings(bridge.mcpPort)
  const ProvidersSettings = createProvidersSettingsView({
    ...bridge.providersPort,
    openExternal: openExternalUrl,
  })
  const ReasoningEffortSetting = createReasoningEffortSetting({
    getEffort: () => readReasoningEffort(bridge.store),
    setEffort: (effort) =>
      bridge.store.set(REASONING_EFFORT_KEY, String(Math.max(0, Math.round(effort)))),
    subscribe: (listener) =>
      bridge.store.subscribe?.((key) => {
        if (key === REASONING_EFFORT_KEY) {
          listener()
        }
      }) ?? (() => undefined),
    getModelSpec: () => {
      const byok = bridge.providersPort.getState()
      if (byok.enabled && byok.activeModel) {
        const slash = byok.activeModel.indexOf('/')
        if (slash > 0) {
          const providerId = byok.activeModel.slice(0, slash)
          const modelId = byok.activeModel.slice(slash + 1)
          const meta = byok.catalog.providers[providerId]?.models.find((m) => m.id === modelId)
          if (meta) {
            return {
              id: byok.activeModel,
              provider: providerId,
              label: meta.name,
              contextWindow: meta.context,
              maxOutputTokens: meta.output,
              capabilities: {
                thinking: meta.reasoning,
                vision: meta.vision,
                documents: meta.documents,
                tools: meta.toolCall,
                promptCaching: meta.cost?.cacheRead !== undefined,
                deferredTools: false,
              },
              ...(meta.reasoningLevels ? { reasoningLevels: meta.reasoningLevels } : {}),
            }
          }
        }
      }
      return resolveModelSpec(DEEPSEEK_MODELS, 'deepseek', DEFAULT_DEEPSEEK_MODEL)
    },
    subscribeModelChange: bridge.providersPort.subscribe,
  })
  const dataViews = createDataSettingsViews(bridge.dataSettingsActions)
  const archivedChatsViews = createArchivedChatsViews(bridge.archivedChatsPort)

  const unsubTheme = setupDocumentTheme(preferences)
  openExternalLinksInBrowser()

  const hydrate = async () => {
    await bridge.ready()
    await Promise.all([account.hydrate(), webResearch.hydrate()])
  }

  const dispose = () => {
    unsubTheme()
    contextMenu.close()
    python.dispose()
    browser.dispose()
    subagents.dispose()
    voice.dispose()
    webResearch.dispose()
    account.dispose()
    preferences.dispose()
    bridge.dispose()
    blobs.close?.()
  }

  return {
    locale,
    notices,
    overlays,
    contextMenu,
    preferences,
    account,
    webResearch,
    voice,
    subagents,
    browser,
    python,
    McpSettings,
    ProvidersSettings,
    ReasoningEffortSetting,
    dataViews,
    archivedChatsViews,
    hydrate,
    dispose,
  }
}

type SettingsWindowRuntime = ReturnType<typeof createSettingsWindowRuntime>

const SettingsWindowBody = ({
  runtime,
  initialSection,
}: {
  readonly runtime: SettingsWindowRuntime
  readonly initialSection: AppSettingsSection
}) => {
  const t = useTranslate()
  const locale = useLocale()
  const [section, setSection] = useState<AppSettingsSection>(initialSection)
  const accountEditor = runtime.account.useKeyEditor()
  const firecrawlEditor = runtime.webResearch.useKeyEditor()
  const dataSettings = runtime.dataViews.useDataSettings()
  const archivedSettings = runtime.archivedChatsViews.useArchivedChatsSettings()
  const closeArchivedManage = archivedSettings.manageState.close

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = t('settings')
  }, [locale, t])

  useEffect(() => {
    if (section !== 'data') {
      closeArchivedManage()
    }
  }, [section, closeArchivedManage])

  useEffect(() => {
    const unlisten = onDesktopSettingsNavigate((next) => {
      const normalized = normalizeSection(next)
      if (normalized !== 'data') {
        closeArchivedManage()
      }
      setSection(normalized)
    })
    return unlisten
  }, [closeArchivedManage])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      void showDesktopSettingsWindow().catch(() => undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  useEffect(() => {
    const onDragRegionMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail < 2 || !(event.target instanceof HTMLElement)) {
        return
      }
      const dragRegion = event.target.closest<HTMLElement>('[data-tauri-drag-region]')
      if (!dragRegion || dragRegion.getAttribute('data-tauri-drag-region') === 'false') {
        return
      }
      if (
        event.target.closest(
          'a, button, input, select, textarea, label, summary, [contenteditable]:not([contenteditable="false"])'
        )
      ) {
        return
      }
      event.preventDefault()
    }
    window.addEventListener('mousedown', onDragRegionMouseDown)
    return () => window.removeEventListener('mousedown', onDragRegionMouseDown)
  }, [])

  useEffect(() => {
    const handler = createFallbackContextMenuHandler({
      coordinator: runtime.contextMenu,
      notices: runtime.notices,
      editAction: desktopEditAction,
      openExternal: openExternalUrl,
      copy: copyText,
      getLabels: () => ({
        cut: t('cut'),
        copy: t('copy'),
        paste: t('paste'),
        selectAll: t('selectAll'),
        copySelection: t('copySelection'),
        openInBuiltInBrowser: t('openInBuiltInBrowser'),
        openInDefaultBrowser: t('openInDefaultBrowser'),
        openLink: t('openLink'),
        copyLinkAddress: t('copyLinkAddress'),
        linkCopied: t('linkCopied'),
        copyFailed: t('copyFailed'),
      }),
    })
    window.addEventListener('contextmenu', handler)
    return () => window.removeEventListener('contextmenu', handler)
  }, [runtime, t])

  const sections: readonly {
    readonly value: AppSettingsSection
    readonly label: TranslationKey
    readonly icon: ReactNode
  }[] = [
    {
      value: 'general',
      label: 'settingDialogAsideGeneralOptionLabel',
      icon: <IconSettingsOutline16 />,
    },
    {
      value: 'apiKey',
      label: 'settingDialogAsideApiKeyOptionLabel',
      icon: <IconKeyOutline16 />,
    },
    {
      value: 'mcp',
      label: 'settingDialogAsideMcpOptionLabel',
      icon: <IconPlugOutline16 />,
    },
    {
      value: 'data',
      label: 'settingDialogAsideDataOptionLabel',
      icon: <IconDataOutline16 />,
    },
  ]

  const {
    preferences,
    voice,
    subagents,
    browser,
    python,
    account,
    webResearch,
    McpSettings,
    ProvidersSettings,
    ReasoningEffortSetting,
  } = runtime

  return (
    <div className={styles.shell}>
      <Tabs value={section} onChange={setSection} orientation="vertical" className={styles.tabs}>
        <aside className={styles.sidebar}>
          <div className={styles.dragHeader} data-tauri-drag-region="" />
          <TabList ariaLabel={t('settings')} className={styles.navigation}>
            {sections.map((item) => (
              <Tab key={item.value} value={item.value} icon={item.icon} className={styles.navItem}>
                {t(item.label)}
              </Tab>
            ))}
          </TabList>
          <div className={styles.sidebarDragFiller} data-tauri-drag-region="" />
        </aside>

        <TabPanel value="general" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <preferences.ThemeSetting />
          <preferences.LocaleSetting />
          <voice.VoiceSetting />
          <preferences.LocationSetting />
          <preferences.CustomInstructionsSetting />
          <ReasoningEffortSetting />
          <subagents.SubagentsSetting />
          <browser.LocalhostSetting />
          <python.RuntimeSetting />
        </TabPanel>

        <TabPanel value="apiKey" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <account.KeySettings editor={accountEditor} />
          <webResearch.KeySettings editor={firecrawlEditor} />
          <ProvidersSettings />
        </TabPanel>

        <TabPanel value="mcp" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <McpSettings />
        </TabPanel>

        <TabPanel value="data" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          {archivedSettings.manageState.opened ? (
            <runtime.archivedChatsViews.ArchivedChatsView controller={archivedSettings} />
          ) : (
            <>
              <runtime.archivedChatsViews.ArchivedChatsSettings controller={archivedSettings} />
              <runtime.dataViews.DataSettings controller={dataSettings} />
            </>
          )}
        </TabPanel>
      </Tabs>
      <runtime.archivedChatsViews.ArchivedChatsModals controller={archivedSettings} />
      <runtime.dataViews.DataModals controller={dataSettings} />
      <ContextMenuHost />
      <ToastViewport />
    </div>
  )
}

export const SettingsWindowApp = ({
  runtime,
  initialSection,
}: {
  readonly runtime: SettingsWindowRuntime
  readonly initialSection?: string
}) => (
  <LocaleProvider store={runtime.locale}>
    <UiProvider
      notices={runtime.notices}
      overlay={noopOverlayPort}
      contextMenu={runtime.contextMenu}
      editAction={desktopEditAction}
    >
      <SettingsWindowBody runtime={runtime} initialSection={normalizeSection(initialSection)} />
    </UiProvider>
  </LocaleProvider>
)
