import {
  ContextMenuHost,
  IconDataOutline16,
  IconKeyOutline16,
  IconPlugOutline16,
  IconSettingsOutline16,
  SettingSection,
  SettingsPageHeader,
  SimpleSyrupMark,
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
} from '@simple-syrup/lib-ui'
import { createBrowserLocalhostSetting } from '@simple-syrup/slice-browser'
import { createArchivedChatsViews } from '@simple-syrup/slice-conversations'
import { createDataSettingsViews } from '@simple-syrup/slice-history-backup'
import { createMcpSettings } from '@simple-syrup/slice-mcp'
import { createPreferencesSlice } from '@simple-syrup/slice-preferences'
import { createProvidersSettingsView } from '@simple-syrup/slice-providers'
import { createRuntimeSetting } from '@simple-syrup/slice-python'
import { createSubagentsSettingRow } from '@simple-syrup/slice-subagents'
import { createFirecrawlKeySettings } from '@simple-syrup/slice-web-research'
import { LocaleProvider, createLocaleStore, useLocale } from '@simple-syrup/spine/i18n'
import { noopOverlayPort } from '@simple-syrup/spine/ports'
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

const normalizeSection = (raw: string | undefined): AppSettingsSection =>
  raw === 'apiKey' || raw === 'mcp' || raw === 'data' ? raw : 'general'

/**
 * Self-contained native OS Settings window runtime.
 * Renders the exact slice-owned Settings views while delegating secrets, MCP connections,
 * Python runtime actions, and chat-history operations to `"main"` over the Settings bridge.
 */
export const createSettingsWindowRuntime = () => {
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

  const webResearch = createFirecrawlKeySettings({
    fetch: desktopFetch,
    secret: bridge.firecrawlSecret,
    openExternal: openExternalUrl,
  })

  const subagents = createSubagentsSettingRow(bridge.store)

  const browser = createBrowserLocalhostSetting(bridge.store)

  const PythonRuntimeSetting = createRuntimeSetting(bridge.pythonRuntime)

  const McpSettings = createMcpSettings(bridge.mcpPort)
  const ProvidersSettings = createProvidersSettingsView({
    ...bridge.providersPort,
    openExternal: openExternalUrl,
  })
  const dataViews = createDataSettingsViews(bridge.dataSettingsActions)
  const archivedChatsViews = createArchivedChatsViews(bridge.archivedChatsPort)

  const unsubTheme = setupDocumentTheme(preferences)
  openExternalLinksInBrowser()

  const hydrate = async () => {
    await bridge.ready()
    await webResearch.hydrate()
  }

  const dispose = () => {
    unsubTheme()
    contextMenu.close()
    browser.dispose()
    subagents.dispose()
    webResearch.dispose()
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
    webResearch,
    subagents,
    browser,
    PythonRuntimeSetting,
    McpSettings,
    ProvidersSettings,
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
    subagents,
    browser,
    PythonRuntimeSetting,
    webResearch,
    McpSettings,
    ProvidersSettings,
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
          <div className={styles.sidebarFooter} data-tauri-drag-region="">
            <span className={styles.sidebarBrandMark} aria-hidden="true">
              <SimpleSyrupMark height={16} />
            </span>
            <span>{t('appName')}</span>
          </div>
        </aside>

        <TabPanel value="general" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <div className={styles.contentInner}>
            <SettingsPageHeader
              title={t('settingDialogAsideGeneralOptionLabel')}
              description={t('settingsGeneralDescription')}
            />
            <div className={styles.sectionsStack}>
              <SettingSection title={t('settingsSectionAppearance')}>
                <preferences.ThemeSetting />
                <preferences.LocaleSetting />
                <preferences.LocationSetting />
              </SettingSection>
              <SettingSection title={t('settingsSectionAssistant')}>
                <preferences.CustomInstructionsSetting />
                <subagents.SubagentsSetting />
              </SettingSection>
              <SettingSection title={t('settingsSectionLocalTools')}>
                <browser.LocalhostSetting />
                <PythonRuntimeSetting />
              </SettingSection>
            </div>
          </div>
        </TabPanel>

        <TabPanel value="apiKey" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <div className={styles.contentInner}>
            <ProvidersSettings />
            <webResearch.KeySettings editor={firecrawlEditor} />
          </div>
        </TabPanel>

        <TabPanel value="mcp" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <div className={styles.contentInner}>
            <McpSettings />
          </div>
        </TabPanel>

        <TabPanel value="data" className={styles.content}>
          <div className={styles.contentTopDrag} data-tauri-drag-region="" />
          <div className={styles.contentInner}>
            {archivedSettings.manageState.opened ? (
              <runtime.archivedChatsViews.ArchivedChatsView controller={archivedSettings} />
            ) : (
              <>
                <SettingsPageHeader
                  title={t('settingDialogAsideDataOptionLabel')}
                  description={t('settingsDataDescription')}
                />
                <div className={styles.sectionsStack}>
                  <SettingSection title={t('settingsSectionArchives')}>
                    <runtime.archivedChatsViews.ArchivedChatsSettings
                      controller={archivedSettings}
                    />
                  </SettingSection>
                  <runtime.dataViews.DataSettings controller={dataSettings} />
                </div>
              </>
            )}
          </div>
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
