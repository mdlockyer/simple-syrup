import { SettingRow, Switch } from '@simple-syrup/lib-ui'
import { useSyncExternalStore } from 'react'
import { browserMessages, type LocalhostPreference } from '../../kernel/index.js'

export type BrowserSandboxState = {
  readonly isSandboxEnabled: () => boolean
  readonly subscribeSandbox: (listener: () => void) => () => void
}

const noSubscribe = () => () => {}
const alwaysSandboxed = () => true

/** 内置浏览器是否允许模型访问 localhost / 内网地址 */
export const createLocalhostSetting = (
  preference: LocalhostPreference,
  sandbox?: BrowserSandboxState
) => {
  const subscribeSandbox = sandbox?.subscribeSandbox ?? noSubscribe
  const isSandboxEnabled = sandbox?.isSandboxEnabled ?? alwaysSandboxed

  const LocalhostSetting = () => {
    const t = browserMessages.useTranslate()
    const allow = useSyncExternalStore(preference.subscribe, preference.get, preference.get)
    const sandboxed = useSyncExternalStore(subscribeSandbox, isSandboxEnabled, isSandboxEnabled)
    const effectiveAllow = !sandboxed || allow
    return (
      <SettingRow
        label={t('browserAllowLocalhostLabel')}
        description={t(
          sandboxed ? 'browserAllowLocalhostDescription' : 'browserLocalhostUnlockedByHost'
        )}
        action={
          <Switch
            checked={effectiveAllow}
            disabled={!sandboxed}
            aria-label={t('browserAllowLocalhostLabel')}
            onChange={preference.set}
          />
        }
      />
    )
  }
  return LocalhostSetting
}
