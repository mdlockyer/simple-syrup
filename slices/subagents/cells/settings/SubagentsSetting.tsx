import { SettingRow, Switch } from '@simple-syrup/lib-ui'
import { useSyncExternalStore } from 'react'
import { subagentsMessages } from '../../kernel/index.js'

export type SubagentsPreference = {
  readonly get: () => boolean
  readonly set: (enabled: boolean) => void
  readonly subscribe: (listener: () => void) => () => void
}

/** Slice-owned Settings > General toggle controlling whether the lead may spawn parallel subagents. */
export const createSubagentsSetting = (preference: SubagentsPreference) => {
  const SubagentsSetting = () => {
    const t = subagentsMessages.useTranslate()
    const enabled = useSyncExternalStore(preference.subscribe, preference.get, preference.get)
    return (
      <SettingRow
        label={t('settingLabel')}
        description={t('settingDescription')}
        action={
          <Switch checked={enabled} onChange={preference.set} aria-label={t('settingLabel')} />
        }
      />
    )
  }
  return SubagentsSetting
}
