import {
  IconCheckOutline16,
  IconChevronDownOutline14,
  Popover,
  TextField,
} from '@deepseek-chat/lib-ui'
import { useRef, useState, useSyncExternalStore } from 'react'
import { providersMessages } from './messages.js'
import type { ProvidersController } from './providers.js'
import type { EnabledModelOption } from './types.js'
import styles from './ModelPicker.module.css'

export const createModelPickerView = (
  controller: ProvidersController,
  isDeepSeekConfigured: () => boolean
) => {
  const ModelPicker = () => {
    const t = providersMessages.useTranslate()
    const state = useSyncExternalStore(
      controller.subscribe,
      controller.getState,
      controller.getState
    )
    const [open, setOpen] = useState(false)
    const [search, setSearch] = useState('')
    const triggerRef = useRef<HTMLButtonElement>(null)

    const byokOptions = controller.listEnabledModelOptions()

    if (!state.enabled) {
      return null
    }

    const showDeepSeek = isDeepSeekConfigured() || state.activeModel === null
    const totalCount = byokOptions.length + (showDeepSeek ? 1 : 0)
    if (totalCount < 2) {
      return null
    }

    const activeOption = state.activeModel
      ? (byokOptions.find((o) => o.qualifiedId === state.activeModel) ?? null)
      : null
    const triggerText = activeOption ? activeOption.label : t('deepseekDefaultLabel')

    const q = search.trim().toLowerCase()
    const filteredByok = q
      ? byokOptions.filter(
          (o) =>
            o.label.toLowerCase().includes(q) ||
            o.modelId.toLowerCase().includes(q) ||
            o.providerName.toLowerCase().includes(q)
        )
      : byokOptions

    const grouped = new Map<string, EnabledModelOption[]>()
    for (const option of filteredByok) {
      const list = grouped.get(option.providerName)
      if (list) {
        list.push(option)
      } else {
        grouped.set(option.providerName, [option])
      }
    }

    const deepSeekMatches =
      showDeepSeek &&
      (!q || 'deepseek flash'.includes(q) || t('deepseekDefaultLabel').toLowerCase().includes(q))

    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={styles.trigger}
          aria-label={t('modelPickerLabel')}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={styles.triggerLabel}>{triggerText}</span>
          <IconChevronDownOutline14 />
        </button>
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (!next) {
              setSearch('')
            }
          }}
          anchorRef={triggerRef}
          side="top"
          align="start"
          className={styles.popover}
        >
          {totalCount > 6 ? (
            <TextField
              compact
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('modelPickerSearch')}
            />
          ) : null}
          <div className={styles.list}>
            {deepSeekMatches ? (
              <>
                <div className={styles.groupLabel}>{t('deepseekGroupLabel')}</div>
                <button
                  type="button"
                  className={styles.item}
                  onClick={() => {
                    controller.setActiveModel(null)
                    setOpen(false)
                  }}
                >
                  <span className={styles.itemLabel}>{t('deepseekDefaultLabel')}</span>
                  {activeOption === null ? (
                    <span className={styles.check}>
                      <IconCheckOutline16 />
                    </span>
                  ) : null}
                </button>
              </>
            ) : null}
            {[...grouped.entries()].map(([groupName, items]) => (
              <div key={groupName}>
                <div className={styles.groupLabel}>{groupName}</div>
                {items.map((item) => {
                  const selected = state.activeModel === item.qualifiedId
                  return (
                    <button
                      key={item.qualifiedId}
                      type="button"
                      className={styles.item}
                      onClick={() => {
                        controller.setActiveModel(item.qualifiedId)
                        setOpen(false)
                      }}
                    >
                      <span className={styles.itemLabel}>{item.label}</span>
                      {selected ? (
                        <span className={styles.check}>
                          <IconCheckOutline16 />
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </Popover>
      </>
    )
  }

  return ModelPicker
}
