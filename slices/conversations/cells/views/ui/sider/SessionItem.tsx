import {
  IconArchiveOutline16,
  IconButton,
  IconDownloadOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPinOutline16,
  IconTrashOutline16,
  Menu,
  hoverGlideItem,
  useContextMenu,
  type MenuOption,
} from '@deepseek-chat/lib-ui'
import { useLocale } from '@deepseek-chat/spine/i18n'
import clsx from 'clsx'
import { memo, useState } from 'react'
import {
  formatClock,
  sessionTitle,
  useTranslate,
  type SessionSummary,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import styles from './SessionItem.module.css'

export const SessionItem = memo(function SessionItem({
  session,
  active,
  enterDelay = 0,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  enterDelay?: number
  onDelete: () => void
}) {
  const t = useTranslate()
  const locale = useLocale()
  const contextMenu = useContextMenu()
  const {
    renameSession,
    pinSession,
    archiveSession,
    exportSessionMarkdown,
    selectSession,
    closeMobileSider,
  } = useConversations()
  const [editing, setEditing] = useState(false)
  const untitled = !session.title
  const pinned = Boolean(session.pinned)
  const displayTitle = sessionTitle(session, t('untitledChat'))
  const clock = untitled ? formatClock(session.updatedAt, locale) : null

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <li className={styles.item}>
        <input
          className={styles.renameInput}
          aria-label={t('sessionItemMenuRenameOption')}
          defaultValue={session.title || displayTitle}
          autoFocus
          onFocus={(event) => event.target.select()}
          onBlur={(event) => finish(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              finish(event.currentTarget.value)
            } else if (event.key === 'Escape') {
              setEditing(false)
            }
          }}
        />
      </li>
    )
  }

  const menuOptions: MenuOption[] = [
    {
      key: 'pin',
      label: t(pinned ? 'sessionItemMenuUnpinOption' : 'sessionItemMenuPinOption'),
      icon: <IconPinOutline16 />,
      onSelect: () => pinSession(session.id, !pinned),
    },
    {
      key: 'rename',
      label: t('sessionItemMenuRenameOption'),
      icon: <IconEditOutline16 />,
      onSelect: () => setEditing(true),
    },
    {
      key: 'export-markdown',
      label: t('sessionItemMenuExportMarkdownOption'),
      icon: <IconDownloadOutline16 />,
      onSelect: () => void exportSessionMarkdown(session.id),
    },
    {
      key: 'archive',
      label: t('sessionItemMenuArchiveOption'),
      icon: <IconArchiveOutline16 />,
      onSelect: () => void archiveSession(session.id, true),
    },
    { type: 'separator', key: 'session-sep' },
    {
      key: 'delete',
      label: t('delete'),
      icon: <IconTrashOutline16 />,
      danger: true,
      onSelect: onDelete,
    },
  ]

  return (
    <li
      className={clsx(styles.item, active && styles.active, pinned && styles.pinned)}
      data-flip-key={session.id}
      style={enterDelay ? { animationDelay: `${enterDelay}ms` } : undefined}
      {...hoverGlideItem(active)}
      onContextMenu={(event) => {
        contextMenu.open(event, menuOptions, { ariaLabel: displayTitle })
      }}
    >
      <button
        type="button"
        className={styles.row}
        aria-current={active ? 'true' : undefined}
        onClick={() => {
          selectSession(session.id)
          closeMobileSider()
        }}
      >
        <span className={clsx(styles.title, untitled && styles.untitled)}>{displayTitle}</span>
      </button>
      {pinned ? (
        <span className={styles.pinBadge} aria-hidden="true">
          <IconPinOutline16 />
        </span>
      ) : clock ? (
        <span className={styles.time} aria-hidden="true">
          {clock}
        </span>
      ) : null}
      <div className={styles.action} onClick={(event) => event.stopPropagation()}>
        <Menu options={menuOptions}>
          {({ triggerProps }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} {...triggerProps} />
          )}
        </Menu>
      </div>
    </li>
  )
})
