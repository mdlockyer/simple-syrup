import { Select, SettingRow, Switch } from '@simple-syrup/lib-ui'
import { useSyncExternalStore } from 'react'
import { browserMessages, type LocalhostPreference } from '../../kernel/index.js'

/** 内置浏览器是否允许模型访问 localhost / 内网地址 */
export const createLocalhostSetting = (preference: LocalhostPreference) => {
  const LocalhostSetting = () => {
    const t = browserMessages.useTranslate()
    const allow = useSyncExternalStore(preference.subscribe, preference.get, preference.get)
    return (
      <SettingRow
        label={t('browserAllowLocalhostLabel')}
        description={t('browserAllowLocalhostDescription')}
        action={
          <Select
            ariaLabel={t('browserAllowLocalhostLabel')}
            value={allow ? 'allow' : 'public'}
            options={[
              { value: 'public', label: t('browserAllowLocalhostOff') },
              { value: 'allow', label: t('browserAllowLocalhostOn') },
            ]}
            onChange={(value) => preference.set(value === 'allow')}
          />
        }
      />
    )
  }
  return LocalhostSetting
}

export type BrowserToolSettingPort = {
  readonly isEnabled: () => boolean
  readonly setEnabled: (next: boolean) => void
  readonly subscribe: (listener: () => void) => () => void
  readonly allowLocalhost: LocalhostPreference
  readonly isSandboxEnabled: () => boolean
  readonly subscribeSandbox: (listener: () => void) => () => void
}

/** Combined Tools-tab row for Built-in browser: master switch + progressive disclosure of localhost access. */
export const createBrowserToolSetting = (port: BrowserToolSettingPort) => {
  const LocalhostSetting = createLocalhostSetting(port.allowLocalhost)

  const ToolSetting = () => {
    const t = browserMessages.useTranslate()
    const enabled = useSyncExternalStore(port.subscribe, port.isEnabled, port.isEnabled)
    const sandboxed = useSyncExternalStore(
      port.subscribeSandbox,
      port.isSandboxEnabled,
      port.isSandboxEnabled
    )

    return (
      <>
        <SettingRow
          label={t('browserToolLabel')}
          description={t('browserToolDescription')}
          action={
            <Switch
              checked={enabled}
              aria-label={t('browserToolLabel')}
              onChange={port.setEnabled}
            />
          }
        />
        {enabled ? (
          sandboxed ? (
            <LocalhostSetting />
          ) : (
            <SettingRow
              label={t('browserAllowLocalhostLabel')}
              description={t('browserLocalhostUnlockedByHost')}
            />
          )
        ) : null}
      </>
    )
  }

  return ToolSetting
}
