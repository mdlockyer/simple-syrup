import {
  IconRefreshOutline16,
  IconTrashOutline16,
  useContextMenu,
  type MenuOption,
} from '@simple-syrup/lib-ui'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  draftPreviewKind,
  useTranslate,
  useTranslate as useConversationsTranslate,
  type DraftAttachment,
  type UploadTask,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { AttachmentPreview, type PreviewItem } from '../files/AttachmentPreview.js'
import { AttachmentTile } from '../files/AttachmentTile.js'
import styles from './ChatInput.module.css'

const UPLOADING: UploadTask = { status: 'uploading' }

/**
 * Horizontally scrolling 64px attachment tray inside the composer, with dynamic soft edge fades
 * whenever the row overflows. Image and PDF tiles open the attachment preview, which owns nothing
 * but its motion: which attachment is open lives here.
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
  const tilesRef = useRef(new Map<string, HTMLElement>())
  const [fadeLeft, setFadeLeft] = useState(false)
  const [fadeRight, setFadeRight] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)

  const previewItems = useMemo(
    () =>
      items.flatMap((item): PreviewItem[] => {
        const kind = draftPreviewKind(item)
        return kind
          ? [{ id: item.id, name: item.file.name, kind, file: item.file, url: item.previewUrl }]
          : []
      }),
    [items]
  )
  // An attachment removed while open (say the draft was cleared) simply has no preview.
  const previewId =
    openId !== null && previewItems.some((item) => item.id === openId) ? openId : null
  const tileOf = useCallback((id: string) => tilesRef.current.get(id) ?? null, [])
  const closePreview = useCallback(() => setOpenId(null), [])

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
    <>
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
            previewing={previewId === item.id}
            tileRef={(element) => {
              if (element) {
                tilesRef.current.set(item.id, element)
              } else {
                tilesRef.current.delete(item.id)
              }
            }}
            onOpen={draftPreviewKind(item) ? () => setOpenId(item.id) : undefined}
            onRetry={() => onRetry(item.id)}
            onRemove={() => onRemove(item.id)}
          />
        ))}
      </div>
      {previewId !== null ? (
        <AttachmentPreview
          items={previewItems}
          openId={previewId}
          tileOf={tileOf}
          onShow={setOpenId}
          onClosed={closePreview}
        />
      ) : null}
    </>
  )
})

const AttachmentItem = ({
  item,
  previewing,
  tileRef,
  onOpen,
  onRetry,
  onRemove,
}: {
  item: DraftAttachment
  previewing: boolean
  tileRef: (element: HTMLElement | null) => void
  onOpen: (() => void) | undefined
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
      contentHidden={previewing}
      tileRef={tileRef}
      onOpen={onOpen}
      onRetry={retry}
      onRemove={onRemove}
      onContextMenu={openAttachmentMenu}
    />
  )
}
