import {
  Dialog,
  IconButton,
  IconCloseOutline16,
  IconDataOutline16,
  IconKeyOutline16,
  IconPlugOutline16,
  IconProjectsOutline16,
  IconSettingsOutline16,
  SettingSection,
  SettingsPageHeader,
  SimpleSyrupMark,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  useIsMobile,
} from '@simple-syrup/lib-ui'
import type { ArchivedChatsSettingsController } from '@simple-syrup/slice-conversations'
import type { DataSettingsController, HistoryBackupSlice } from '@simple-syrup/slice-history-backup'
import type { WebResearchSlice } from '@simple-syrup/slice-web-research'
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslate, type TranslationKey } from '../i18n/index.js'
import type { AppSettingsSection } from '../runtime.js'
import { useAppRuntime } from '../RuntimeContext.js'
import styles from './SettingsDialog.module.css'

type FirecrawlKeyEditor = ReturnType<WebResearchSlice['useKeyEditor']>

/**
 * Full-bleed in-app Settings modal directly bound to the live `AppRuntime` slices.
 * Optional slices that are disabled in runtime config are omitted cleanly.
 */
export const SettingsDialog = () => {
  const { settings, slices } = useAppRuntime()
  const { conversations, historyBackup, webResearch } = slices
  const archivedSettings = conversations.useArchivedChatsSettings({
    onOpenChat: (id) => {
      conversations.commands.selectSession(id)
      settings.close()
    },
  })

  if (historyBackup) {
    return (
      <SettingsDialogWithBackup
        historyBackup={historyBackup}
        webResearch={webResearch}
        archivedSettings={archivedSettings}
      />
    )
  }

  if (webResearch) {
    return (
      <SettingsDialogWithWebResearch
        webResearch={webResearch}
        dataSettings={null}
        historyBackup={null}
        archivedSettings={archivedSettings}
      />
    )
  }

  return (
    <>
      <SettingsDialogFrame
        dataSettings={null}
        historyBackup={null}
        firecrawlEditor={null}
        archivedSettings={archivedSettings}
      />
      <conversations.ArchivedChatsModals controller={archivedSettings} />
    </>
  )
}

const SettingsDialogWithBackup = ({
  historyBackup,
  webResearch,
  archivedSettings,
}: {
  readonly historyBackup: HistoryBackupSlice
  readonly webResearch: WebResearchSlice | null
  readonly archivedSettings: ArchivedChatsSettingsController
}) => {
  const { slices } = useAppRuntime()
  const dataSettings = historyBackup.useDataSettings()

  if (webResearch) {
    return (
      <>
        <SettingsDialogWithWebResearch
          webResearch={webResearch}
          dataSettings={dataSettings}
          historyBackup={historyBackup}
          archivedSettings={archivedSettings}
        />
        <historyBackup.DataModals controller={dataSettings} />
      </>
    )
  }

  return (
    <>
      <SettingsDialogFrame
        dataSettings={dataSettings}
        historyBackup={historyBackup}
        firecrawlEditor={null}
        archivedSettings={archivedSettings}
      />
      <slices.conversations.ArchivedChatsModals controller={archivedSettings} />
      <historyBackup.DataModals controller={dataSettings} />
    </>
  )
}

const SettingsDialogWithWebResearch = ({
  webResearch,
  dataSettings,
  historyBackup,
  archivedSettings,
}: {
  readonly webResearch: WebResearchSlice
  readonly dataSettings: DataSettingsController | null
  readonly historyBackup: HistoryBackupSlice | null
  readonly archivedSettings: ArchivedChatsSettingsController
}) => {
  const { slices } = useAppRuntime()
  const firecrawlEditor = webResearch.useKeyEditor()

  return (
    <>
      <SettingsDialogFrame
        dataSettings={dataSettings}
        historyBackup={historyBackup}
        firecrawlEditor={firecrawlEditor}
        archivedSettings={archivedSettings}
      />
      <slices.conversations.ArchivedChatsModals controller={archivedSettings} />
    </>
  )
}

const SettingsDialogFrame = ({
  dataSettings,
  historyBackup,
  firecrawlEditor,
  archivedSettings,
}: {
  readonly dataSettings: DataSettingsController | null
  readonly historyBackup: HistoryBackupSlice | null
  readonly firecrawlEditor: FirecrawlKeyEditor | null
  readonly archivedSettings: ArchivedChatsSettingsController
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const runtime = useAppRuntime()
  const { settings, slices } = runtime
  const {
    browser,
    conversations,
    mcp,
    preferences,
    projects,
    providers,
    python,
    subagents,
    webResearch,
  } = slices

  const open = settings.useStore((state) => state.open)
  const initialSection = settings.useStore((state) => state.section)
  const [section, setSection] = useState<AppSettingsSection>(initialSection)
  const busy = (dataSettings?.deletingBusy ?? false) || archivedSettings.busy
  const closeArchivedManage = archivedSettings.manageState.close

  useEffect(() => {
    if (open) {
      setSection(initialSection)
    } else {
      closeArchivedManage()
    }
  }, [open, initialSection, closeArchivedManage])

  useEffect(() => {
    if (section !== 'data') {
      closeArchivedManage()
    }
  }, [section, closeArchivedManage])

  const hasAppearance = Boolean(preferences)
  const hasAssistant = Boolean(preferences)
  const hasGeneral = hasAppearance || hasAssistant
  const hasGeneralTools = Boolean(webResearch || browser || subagents)
  const hasBuiltInTools = hasGeneralTools || Boolean(python)
  const hasTools = hasBuiltInTools || Boolean(mcp)

  const sections: readonly {
    readonly value: AppSettingsSection
    readonly label: TranslationKey
    readonly icon: ReactNode
  }[] = [
    ...(hasGeneral
      ? [
          {
            value: 'general' as const,
            label: 'settingDialogAsideGeneralOptionLabel' as const,
            icon: <IconSettingsOutline16 />,
          },
        ]
      : []),
    ...(projects
      ? [
          {
            value: 'projects' as const,
            label: 'settingDialogAsideProjectsOptionLabel' as const,
            icon: <IconProjectsOutline16 />,
          },
        ]
      : []),
    {
      value: 'apiKey',
      label: 'settingDialogAsideApiKeyOptionLabel',
      icon: <IconKeyOutline16 />,
    },
    ...(hasTools
      ? [
          {
            value: 'tools' as const,
            label: 'settingDialogAsideToolsOptionLabel' as const,
            icon: <IconPlugOutline16 />,
          },
        ]
      : []),
    {
      value: 'data',
      label: 'settingDialogAsideDataOptionLabel',
      icon: <IconDataOutline16 />,
    },
  ]

  const activeSection: AppSettingsSection = sections.some((item) => item.value === section)
    ? section
    : (sections[0]?.value ?? 'apiKey')

  return (
    <Dialog
      open={open}
      title={t('settings')}
      dismissible={!busy}
      sheetOnMobile
      autoFocusSurface
      className={styles.dialog}
      headerClassName={styles.srOnly}
      mainClassName={styles.dialogMain}
      onClose={settings.close}
    >
      <Tabs
        value={activeSection}
        onChange={setSection}
        orientation={isMobile ? 'horizontal' : 'vertical'}
        className={styles.tabs}
      >
        <aside className={styles.sidebar}>
          <TabList ariaLabel={t('settings')} className={styles.navigation}>
            {sections.map((item) => (
              <Tab key={item.value} value={item.value} icon={item.icon} className={styles.navItem}>
                {t(item.label)}
              </Tab>
            ))}
          </TabList>
          <div className={styles.sidebarSpacer} />
          <div className={styles.sidebarFooter}>
            <span className={styles.sidebarBrandMark} aria-hidden="true">
              <SimpleSyrupMark height={16} />
            </span>
            <span>{t('appName')}</span>
          </div>
        </aside>

        {hasGeneral ? (
          <TabPanel value="general" className={styles.content}>
            <div className={styles.contentInner}>
              <SettingsPageHeader
                title={t('settingDialogAsideGeneralOptionLabel')}
                description={t('settingsGeneralDescription')}
              />
              <div className={styles.sectionsStack}>
                {hasAppearance && preferences ? (
                  <SettingSection title={t('settingsSectionAppearance')}>
                    <preferences.ThemeSetting />
                    <preferences.LocaleSetting />
                    <preferences.LocationSetting />
                  </SettingSection>
                ) : null}
                {hasAssistant && preferences ? (
                  <SettingSection title={t('settingsSectionAssistant')}>
                    <preferences.CustomInstructionsSetting />
                  </SettingSection>
                ) : null}
              </div>
            </div>
          </TabPanel>
        ) : null}

        {projects ? (
          <TabPanel value="projects" className={styles.content}>
            <div className={styles.contentInner}>
              <projects.Settings />
            </div>
          </TabPanel>
        ) : null}

        <TabPanel value="apiKey" className={styles.content}>
          <div className={styles.contentInner}>
            <providers.ProvidersSettings
              footer={
                webResearch && firecrawlEditor ? (
                  <webResearch.KeySettings editor={firecrawlEditor} />
                ) : undefined
              }
            />
          </div>
        </TabPanel>

        {hasTools ? (
          <TabPanel value="tools" className={styles.content}>
            <div className={styles.contentInner}>
              {mcp ? (
                <mcp.Settings
                  pageTitle={t('settingDialogAsideToolsOptionLabel')}
                  pageDescription={t('settingsToolsDescription')}
                  beforeServers={
                    hasBuiltInTools ? (
                      <>
                        {hasGeneralTools ? (
                          <SettingSection title={t('settingsSectionBuiltInTools')}>
                            {webResearch ? <webResearch.ToolSetting /> : null}
                            {browser ? <browser.ToolSetting /> : null}
                            {subagents ? <subagents.SubagentsSetting /> : null}
                          </SettingSection>
                        ) : null}
                        {python ? (
                          <SettingSection title={t('settingsSectionPython')}>
                            <python.ToolSetting />
                          </SettingSection>
                        ) : null}
                      </>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <SettingsPageHeader
                    title={t('settingDialogAsideToolsOptionLabel')}
                    description={t('settingsToolsDescription')}
                  />
                  <div className={styles.sectionsStack}>
                    {hasGeneralTools ? (
                      <SettingSection title={t('settingsSectionBuiltInTools')}>
                        {webResearch ? <webResearch.ToolSetting /> : null}
                        {browser ? <browser.ToolSetting /> : null}
                        {subagents ? <subagents.SubagentsSetting /> : null}
                      </SettingSection>
                    ) : null}
                    {python ? (
                      <SettingSection title={t('settingsSectionPython')}>
                        <python.ToolSetting />
                      </SettingSection>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          </TabPanel>
        ) : null}

        <TabPanel value="data" className={styles.content}>
          <div className={styles.contentInner}>
            {archivedSettings.manageState.opened ? (
              <conversations.ArchivedChatsView controller={archivedSettings} />
            ) : (
              <>
                <SettingsPageHeader
                  title={t('settingDialogAsideDataOptionLabel')}
                  description={t('settingsDataDescription')}
                />
                <div className={styles.sectionsStack}>
                  <SettingSection title={t('settingsSectionArchives')}>
                    <conversations.ArchivedChatsSettings controller={archivedSettings} />
                  </SettingSection>
                  {historyBackup && dataSettings ? (
                    <historyBackup.DataSettings controller={dataSettings} />
                  ) : null}
                </div>
              </>
            )}
          </div>
        </TabPanel>
      </Tabs>
      <IconButton
        size="sm"
        tone="primary"
        className={styles.closeButton}
        icon={<IconCloseOutline16 />}
        aria-label={t('close')}
        disabled={busy}
        onClick={settings.close}
      />
    </Dialog>
  )
}
