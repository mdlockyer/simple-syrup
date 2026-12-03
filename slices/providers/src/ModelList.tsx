import { MenuRow, TextField } from '@deepseek-chat/lib-ui'
import { useState, useSyncExternalStore } from 'react'
import { providersMessages } from './messages.js'
import type { ProvidersController } from './providers.js'
import type { EnabledModelOption } from './types.js'
import styles from './ModelList.module.css'

/** Above this many models the list gets a filter field. */
const FILTER_THRESHOLD = 6

/**
 * The composer's model choice: whether there is one (`hasModelChoice`) and the list that makes it
 * (`ModelList`), shown on the run menu's model page. DeepSeek is listed while it is configured
 * or still the active model; BYOK models follow, grouped by provider in enabled order.
 */
export const createModelListView = (
  controller: ProvidersController,
  isDeepSeekConfigured: () => boolean
) => {
  const showsDeepSeek = () => isDeepSeekConfigured() || controller.getState().activeModel === null

  const hasModelChoice = () =>
    controller.getState().enabled &&
    controller.listEnabledModelOptions().length + (showsDeepSeek() ? 1 : 0) >= 2

  const ModelList = ({ onPicked }: { readonly onPicked: () => void }) => {
    const t = providersMessages.useTranslate()
    const state = useSyncExternalStore(
      controller.subscribe,
      controller.getState,
      controller.getState
    )
    const [search, setSearch] = useState('')
    const options = controller.listEnabledModelOptions()
    const deepSeek = showsDeepSeek()

    const pick = (qualifiedId: string | null) => {
      controller.setActiveModel(qualifiedId)
      onPicked()
    }

    const query = search.trim().toLowerCase()
    const matches = (option: EnabledModelOption) =>
      option.label.toLowerCase().includes(query) ||
      option.modelId.toLowerCase().includes(query) ||
      option.providerName.toLowerCase().includes(query)
    const groups = new Map<string, EnabledModelOption[]>()
    for (const option of query ? options.filter(matches) : options) {
      const group = groups.get(option.providerName)
      if (group) {
        group.push(option)
      } else {
        groups.set(option.providerName, [option])
      }
    }
    const deepSeekLabel = t('deepseekDefaultLabel')
    const deepSeekMatches =
      deepSeek &&
      (!query || 'deepseek flash'.includes(query) || deepSeekLabel.toLowerCase().includes(query))
    const empty = !deepSeekMatches && groups.size === 0

    return (
      <>
        {options.length + (deepSeek ? 1 : 0) > FILTER_THRESHOLD ? (
          <TextField
            compact
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('modelPickerSearch')}
            aria-label={t('modelPickerSearch')}
            containerClassName={styles.filter}
          />
        ) : null}
        <div className={styles.list} role="group" aria-label={t('modelPickerLabel')}>
          {deepSeekMatches ? (
            <>
              <div className={styles.groupLabel}>{t('deepseekGroupLabel')}</div>
              <MenuRow
                label={deepSeekLabel}
                selected={state.activeModel === null}
                onClick={() => pick(null)}
              />
            </>
          ) : null}
          {[...groups.entries()].map(([providerName, items]) => (
            <div key={providerName} className={styles.group}>
              <div className={styles.groupLabel}>{providerName}</div>
              {items.map((item) => (
                <MenuRow
                  key={item.qualifiedId}
                  label={item.label}
                  selected={state.activeModel === item.qualifiedId}
                  onClick={() => pick(item.qualifiedId)}
                />
              ))}
            </div>
          ))}
          {empty ? (
            <p className={styles.empty} role="status">
              {t('modelPickerNoMatch', { query: search.trim() })}
            </p>
          ) : null}
        </div>
      </>
    )
  }

  return { hasModelChoice, ModelList }
}
