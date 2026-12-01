import {
  Dialog,
  IconDataOutline16,
  IconKeyOutline16,
  IconPlugOutline16,
  IconSettingsOutline16,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  useIsMobile,
} from '@deepseek-chat/lib-ui'
import type { ArchivedChatsSettingsController } from '@deepseek-chat/slice-conversations'
import type {
  DataSettingsController,
  HistoryBackupSlice,
} from '@deepseek-chat/slice-history-backup'
import type { WebResearchSlice } from '@deepseek-chat/slice-web-research'
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslate, type TranslationKey } from '../i18n/index.js'
import type { AppSettingsSection } from '../runtime.js'
import { useAppRuntime } from '../RuntimeContext.js'
import styles from './Settings.module.css'

/**
 * 设置弹窗壳层：分「通用设置」、「API 密钥」与「数据管理」，每个分组的行与弹窗完全由各自 slice 拥有。
 * 未挂载的切片自动省略其行或分组。
 */
export const SettingsDialog = () => {
  const { settingsDialog, slices } = useAppRuntime()
  const { conversations, historyBackup } = slices
  const archivedSettings = conversations.useArchivedChatsSettings({
    onOpenChat: (id) => {
      conversations.commands.selectSession(id)
      settingsDialog.close()
    },
  })
  if (historyBackup) {
    return (
      <>
        <SettingsDialogWithBackup
          historyBackup={historyBackup}
          archivedSettings={archivedSettings}
        />
        <conversations.ArchivedChatsModals controller={archivedSettings} />
      </>
    )
  }
  return (
    <>
      <SettingsDialogFrame
        dataSettings={null}
        historyBackup={null}
        archivedSettings={archivedSettings}
      />
      <conversations.ArchivedChatsModals controller={archivedSettings} />
    </>
  )
}

const SettingsDialogWithBackup = ({
  historyBackup,
  archivedSettings,
}: {
  historyBackup: HistoryBackupSlice
  archivedSettings: ArchivedChatsSettingsController
}) => {
  const dataSettings = historyBackup.useDataSettings()
  return (
    <>
      <SettingsDialogFrame
        dataSettings={dataSettings}
        historyBackup={historyBackup}
        archivedSettings={archivedSettings}
      />
      <historyBackup.DataModals controller={dataSettings} />
    </>
  )
}

const SettingsDialogFrame = ({
  dataSettings,
  historyBackup,
  archivedSettings,
}: {
  dataSettings: DataSettingsController | null
  historyBackup: HistoryBackupSlice | null
  archivedSettings: ArchivedChatsSettingsController
}) => {
  const t = useTranslate()
  const { settingsDialog } = useAppRuntime()
  const open = settingsDialog.useStore((state) => state.open)
  const initialSection = settingsDialog.useStore((state) => state.section)
  const busy = (dataSettings?.deletingBusy ?? false) || archivedSettings.busy
  const closeArchivedManage = archivedSettings.manageState.close

  useEffect(() => {
    if (!open) {
      closeArchivedManage()
    }
  }, [open, closeArchivedManage])

  return (
    <Dialog
      open={open}
      title={t('settings')}
      closable
      dismissible={!busy}
      sheetOnMobile
      size="lg"
      className={styles.dialog}
      mainClassName={styles.dialogMain}
      onClose={() => {
        if (!busy) {
          settingsDialog.close()
        }
      }}
    >
      <SettingsContent
        initialSection={initialSection}
        dataSettings={dataSettings}
        historyBackup={historyBackup}
        archivedSettings={archivedSettings}
      />
    </Dialog>
  )
}

const WebResearchKeyPanel = ({ webResearch }: { webResearch: WebResearchSlice }) => {
  const editor = webResearch.useKeyEditor()
  return <webResearch.KeySettings editor={editor} />
}

const SettingsContent = ({
  initialSection,
  dataSettings,
  historyBackup,
  archivedSettings,
}: {
  initialSection: AppSettingsSection
  dataSettings: DataSettingsController | null
  historyBackup: HistoryBackupSlice | null
  archivedSettings: ArchivedChatsSettingsController
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const { platform, slices } = useAppRuntime()
  const {
    account,
    browser,
    conversations,
    mcp,
    preferences,
    providers,
    python,
    subagents,
    voice,
    webResearch,
  } = slices

  const hasGeneral = Boolean(
    preferences || voice || subagents || (platform === 'desktop' && (browser || python))
  )
  const hasMcp = Boolean(mcp)
  const availableSections: { value: AppSettingsSection; label: TranslationKey; icon: ReactNode }[] =
    [
      ...(hasGeneral
        ? [
            {
              value: 'general' as const,
              label: 'settingDialogAsideGeneralOptionLabel' as const,
              icon: <IconSettingsOutline16 />,
            },
          ]
        : []),
      {
        value: 'apiKey',
        label: 'settingDialogAsideApiKeyOptionLabel',
        icon: <IconKeyOutline16 />,
      },
      ...(hasMcp
        ? [
            {
              value: 'mcp' as const,
              label: 'settingDialogAsideMcpOptionLabel' as const,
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

  const resolveSection = (wanted: AppSettingsSection): AppSettingsSection => {
    if (wanted === 'general' && hasGeneral) {
      return 'general'
    }
    if (wanted === 'mcp' && hasMcp) {
      return 'mcp'
    }
    if (wanted === 'data') {
      return 'data'
    }
    if (wanted === 'apiKey') {
      return 'apiKey'
    }
    return hasGeneral ? 'general' : 'apiKey'
  }

  const [section, setSection] = useState<AppSettingsSection>(() => resolveSection(initialSection))
  const closeArchivedManage = archivedSettings.manageState.close

  useEffect(() => {
    if (section !== 'data') {
      closeArchivedManage()
    }
  }, [section, closeArchivedManage])

  useEffect(() => {
    setSection(
      initialSection === 'general' && hasGeneral
        ? 'general'
        : initialSection === 'mcp' && hasMcp
          ? 'mcp'
          : initialSection === 'data'
            ? 'data'
            : initialSection === 'apiKey'
              ? 'apiKey'
              : hasGeneral
                ? 'general'
                : 'apiKey'
    )
  }, [hasGeneral, hasMcp, initialSection])

  const accountEditor = account.useKeyEditor()

  return (
    <Tabs
      value={section}
      onChange={setSection}
      orientation={isMobile ? 'horizontal' : 'vertical'}
      className={styles.tabs}
    >
      <TabList ariaLabel={t('settings')} className={styles.navigation}>
        {availableSections.map((item) => (
          <Tab key={item.value} value={item.value} icon={item.icon} className={styles.navItem}>
            {t(item.label)}
          </Tab>
        ))}
      </TabList>
      {hasGeneral ? (
        <TabPanel value="general" className={styles.content}>
          {preferences ? (
            <>
              <preferences.ThemeSetting />
              <preferences.LocaleSetting />
            </>
          ) : null}
          {voice ? <voice.VoiceSetting /> : null}
          {preferences ? (
            <>
              <preferences.LocationSetting />
              <preferences.CustomInstructionsSetting />
            </>
          ) : null}
          <conversations.ReasoningEffortSetting />
          {subagents ? <subagents.SubagentsSetting /> : null}
          {platform === 'desktop' ? (
            <>
              {browser ? <browser.LocalhostSetting /> : null}
              {python ? <python.RuntimeSetting /> : null}
            </>
          ) : null}
        </TabPanel>
      ) : null}
      <TabPanel value="apiKey" className={styles.content}>
        <account.KeySettings editor={accountEditor} />
        {webResearch ? <WebResearchKeyPanel webResearch={webResearch} /> : null}
        {providers ? <providers.ProvidersSettings /> : null}
      </TabPanel>
      {mcp ? (
        <TabPanel value="mcp" className={styles.content}>
          <mcp.Settings />
        </TabPanel>
      ) : null}
      <TabPanel value="data" className={styles.content}>
        {archivedSettings.manageState.opened ? (
          <conversations.ArchivedChatsView controller={archivedSettings} />
        ) : (
          <>
            <conversations.ArchivedChatsSettings controller={archivedSettings} />
            {historyBackup && dataSettings ? (
              <historyBackup.DataSettings controller={dataSettings} />
            ) : null}
          </>
        )}
      </TabPanel>
    </Tabs>
  )
}
