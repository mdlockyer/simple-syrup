import {
  IconRefreshOutline16,
  IconTrashOutline16,
  useContextMenu,
  type MenuOption,
} from '@simple-syrup/lib-ui'
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import {
  useTranslate,
  useTranslate as useConversationsTranslate,
  type DraftAttachment,
  type UploadTask,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { AttachmentTile } from '../files/AttachmentTile.js'
import styles from './ChatInput.module.css'

const UPLOADING: UploadTask = { status: 'uploading' }

/**
 * Horizontally scrolling 64px attachment tray inside the composer, with dynamic soft edge fades
 * whenever the row overflows.
 */
export const DraftAttachments = memo(function DraftAttachments({
  items,
  onRetry,
  onRemove,
}: {
  items: DraftAttachment[]
  onRetry: (id: string) => void
  onRemove: (id: string) => void
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [fadeLeft, setFadeLeft] = useState(false)
  const [fadeRight, setFadeRight] = useState(false)

  const syncEdgeFades = useCallback(() => {
    const el = scrollerRef.current
    if (!el) {
      return
    }
    const maxScroll = el.scrollWidth - el.clientWidth
    setFadeLeft(el.scrollLeft > 2)
    setFadeRight(maxScroll - el.scrollLeft > 2)
  }, [])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) {
      return
    }
    syncEdgeFades()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => syncEdgeFades())
    observer?.observe(el)
    return () => {
      observer?.disconnect()
    }
  }, [syncEdgeFades, items.length])

  if (items.length === 0) {
    return null
  }

  return (
    <div
      ref={scrollerRef}
      className={styles.attachments}
      data-fade-left={fadeLeft ? 'true' : undefined}
      data-fade-right={fadeRight ? 'true' : undefined}
      onScroll={syncEdgeFades}
    >
      {items.map((item) => (
        <AttachmentItem
          key={item.id}
          item={item}
          onRetry={() => onRetry(item.id)}
          onRemove={() => onRemove(item.id)}
        />
      ))}
    </div>
  )
})

const AttachmentItem = ({
  item,
  onRetry,
  onRemove,
}: {
  item: DraftAttachment
  onRetry: () => void
  onRemove: () => void
}) => {
  const t = useTranslate()
  const tc = useConversationsTranslate()
  const contextMenu = useContextMenu()
  const { uploads } = useConversations()
  const task = uploads.useUploads((state) => state.tasks[item.id] ?? UPLOADING)
  const status = task.status
  const error = task.status === 'error' ? tc(task.error.key, task.error.params) : undefined
  const retry = task.status === 'error' && task.retryable ? onRetry : undefined
  const failed = status === 'error'

  const openAttachmentMenu = (event: MouseEvent) => {
    const options: MenuOption[] = [
      ...(failed && retry
        ? [
            {
              key: 'retry-upload',
              label: t('retryUpload'),
              icon: <IconRefreshOutline16 />,
              onSelect: retry,
            },
          ]
        : []),
      {
        key: 'remove-attachment',
        label: t('removeAttachment'),
        icon: <IconTrashOutline16 />,
        danger: true,
        onSelect: onRemove,
      },
    ]
    contextMenu.open(event, options, { ariaLabel: item.file.name })
  }

  const variant = item.previewUrl ? 'square' : 'wide'

  return (
    <AttachmentTile
      name={item.file.name}
      size={item.file.size}
      variant={variant}
      thumbnailUrl={item.previewUrl}
      isPhoto={item.isImage}
      status={status}
      error={error}
      animateEnter={item.animateEnter !== false}
      onRetry={retry}
      onRemove={onRemove}
      onContextMenu={openAttachmentMenu}
    />
  )
}
