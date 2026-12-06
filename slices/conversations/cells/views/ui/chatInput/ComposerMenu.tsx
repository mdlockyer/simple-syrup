import {
  IconPanelContractOutline14,
  IconPaperclipOutline16,
  IconPlusOutline14,
  MenuRow,
  MorphMenu,
  Tooltip,
  focusMenuRow,
  handleMenuRowKey,
  type MenuRowDirection,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslate } from '../../../../kernel/index.js'
import type { ComposerPillIndicator } from '../../views.js'
import styles from './ComposerMenu.module.css'

export type ComposerToolSwitch = {
  key: string
  label: string
  pillIndicator?: ComposerPillIndicator | null
  icon?: ReactNode
  checked: boolean
  onToggle: () => void
}

export type ComposerMenuExtraAction = {
  readonly id: string
  readonly icon: ReactNode
  readonly label: string
  readonly onSelect: () => void
}

const isMacPlatform =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

export const isUploadShortcut = (
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key'>
) =>
  (isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
  !event.altKey &&
  !event.shiftKey &&
  event.key.toLowerCase() === 'u'

/** `+` under the composer: add files, optional slice actions, and compact the conversation. */
export const ComposerMenu = ({
  disabled = false,
  canCompact = false,
  extraActions = [],
  onUploadFiles,
  onCompact,
}: {
  disabled?: boolean
  canCompact?: boolean
  extraActions?: readonly ComposerMenuExtraAction[]
  onUploadFiles: () => void
  onCompact?: () => void
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const focusLastOnOpenRef = useRef(false)

  const focusRow = useCallback(
    (direction: MenuRowDirection) => focusMenuRow(listRef.current, direction),
    []
  )

  useEffect(() => {
    if (!open || !focusLastOnOpenRef.current) {
      return
    }
    focusLastOnOpenRef.current = false
    const frame = requestAnimationFrame(() => focusRow('last'))
    return () => cancelAnimationFrame(frame)
  }, [open, focusRow])

  const tooltipText = t('composerMenuTooltip')

  return (
    <>
      <Tooltip content={tooltipText} disabled={open}>
        <button
          ref={anchorRef}
          type="button"
          className={clsx(styles.trigger, open && styles.triggerOpen)}
          aria-label={tooltipText}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowUp' && !open) {
              event.preventDefault()
              focusLastOnOpenRef.current = true
              setOpen(true)
            }
          }}
        >
          <span className={styles.plusIcon}>
            <IconPlusOutline14 />
          </span>
        </button>
      </Tooltip>
      <MorphMenu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        side="top"
        align="start"
        measureKey={`${onCompact ? 'compact' : 'files'}:${extraActions.length}`}
        autoFocusSurface
        role="dialog"
        ariaLabel={t('composerMenuTooltip')}
        className={styles.menu}
        contentRef={listRef}
        onKeyDown={(event) => {
          if (isUploadShortcut(event.nativeEvent)) {
            event.preventDefault()
            setOpen(false)
            onUploadFiles()
            return
          }
          if (handleMenuRowKey(listRef.current, event)) {
            event.preventDefault()
          }
        }}
      >
        <MenuRow
          icon={<IconPaperclipOutline16 />}
          label={t('uploadFile')}
          trailing={<kbd className={styles.shortcut}>{isMacPlatform ? '⌘U' : 'Ctrl+U'}</kbd>}
          disabled={disabled}
          onClick={() => {
            setOpen(false)
            onUploadFiles()
          }}
        />
        {extraActions.map((action) => (
          <MenuRow
            key={action.id}
            icon={action.icon}
            label={action.label}
            disabled={disabled}
            onClick={() => {
              setOpen(false)
              action.onSelect()
            }}
          />
        ))}
        {onCompact ? (
          <MenuRow
            icon={<IconPanelContractOutline14 />}
            label={t('compactConversation')}
            disabled={disabled || !canCompact}
            onClick={() => {
              setOpen(false)
              onCompact()
            }}
          />
        ) : null}
      </MorphMenu>
    </>
  )
}
