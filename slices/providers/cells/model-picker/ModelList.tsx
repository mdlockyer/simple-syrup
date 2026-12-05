import { MenuRow, TextField } from '@simple-syrup/lib-ui'
import { useState, useSyncExternalStore } from 'react'
import {
  providersMessages,
  type EnabledModelOption,
  type ModelListPort,
} from '../../kernel/index.js'
import styles from './ModelList.module.css'

/** Above this many models the list gets a filter field. */
const FILTER_THRESHOLD = 6

/**
 * The composer's model choice: whether there is one (`hasModelChoice`) and the list that makes it
 * (`ModelList`), shown on the run menu's model page. Lists all enabled models across connected
 * providers, grouped by provider in featured order.
 */
export const createModelListView = (port: ModelListPort) => {
  const hasModelChoice = () => port.listEnabledModelOptions().length >= 2

  const ModelList = ({ onPicked }: { readonly onPicked: () => void }) => {
    const t = providersMessages.useTranslate()
    const state = useSyncExternalStore(port.subscribe, port.getState, port.getState)
    const [search, setSearch] = useState('')
    const options = port.listEnabledModelOptions()

    const pick = (qualifiedId: string) => {
      port.setActiveModel(qualifiedId)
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
    const empty = groups.size === 0

    return (
      <>
        {options.length > FILTER_THRESHOLD ? (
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
