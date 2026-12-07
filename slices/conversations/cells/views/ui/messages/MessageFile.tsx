import {
  IconBrowseOutline16,
  IconCopyOutline16,
  IconDownloadOutline16,
  IconRefreshOutline16,
  copyImageFromSrc,
  copyText,
  useContextMenu,
  type MenuOption,
} from '@simple-syrup/lib-ui'
import { useEffect, useState, type MouseEvent } from 'react'
import {
  isVisualAttachmentName,
  thumbnailBlobId,
  useTranslate,
  useTranslate as useConversationsTranslate,
  type FileAttachment,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { AttachmentTile } from '../files/AttachmentTile.js'

const useNotShown = () => false

/** Reads a blob from BlobStore and returns a managed object URL; undefined while loading, null when absent. */
const useBlobUrl = (id: string | null) => {
  const { blobs } = useConversations()
  const [entry, setEntry] = useState<{ id: string; url: string | null } | null>(null)
  useEffect(() => {
    if (!id) {
      return
    }
    let objectUrl: string | null = null
    let cancelled = false
    void blobs.get(id).then((blob) => {
      if (!cancelled) {
        objectUrl = blob ? URL.createObjectURL(blob) : null
        setEntry({ id, url: objectUrl })
      }
    })
    return () => {
      cancelled = true
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [blobs, id])
  if (!id) {
    return null
  }
  return entry?.id === id ? entry.url : undefined
}

/** Tracks upload/re-upload state for historical or expired attachments until `serverId` is populated. */
const useUploadState = (file: FileAttachment) => {
  const { uploads } = useConversations()
  return uploads.useUploads((state) => {
    if (file.serverId) {
      return null
    }
    const task = state.tasks[file.id]
    return task?.status === 'uploading' || task?.status === 'error' ? task : null
  })
}

/**
 * Sent message attachment rendered with the shared `AttachmentTile` component.
 * Pure image rows scale up via `--message-file-image-size`; visual documents with persisted
 * Quick Look thumbnails render as 64x64 square tiles; all other files render as 64px wide tiles.
 */
export const MessageFile = ({
  sessionId,
  file,
  onRetry,
}: {
  sessionId: string
  file: FileAttachment
  /** Provided when the message's attachment re-upload failed and can be retried. */
  onRetry: (() => void) | null
}) => {
  const t = useTranslate()
  const tc = useConversationsTranslate()
  const contextMenu = useContextMenu()
  const { blobs, deps, showNotice } = useConversations()
  const url = useBlobUrl(file.id)
  const docThumbUrl = useBlobUrl(
    !file.isImage && isVisualAttachmentName(file.name) ? thumbnailBlobId(file.id) : null
  )
  const upload = useUploadState(file)
  const uploading = upload?.status === 'uploading'
  const failed = upload?.status === 'error'
  const retryable = failed && upload.retryable
  const errorText = failed ? tc(upload.error.key, upload.error.params) : undefined
  const shownFile = { kind: 'upload', fileId: file.id } as const
  const useIsFileShown = deps.ui.useIsFileShown ?? useNotShown
  const isPreviewOpen = useIsFileShown(sessionId, shownFile)

  const saveStoredFile = () => {
    void blobs.get(file.id).then((blob) => {
      if (blob) {
        void deps.ui.saveFile(file.name, blob)
      } else {
        showNotice({ key: 'fileUnavailable', type: 'error' })
      }
    })
  }

  const retry = retryable ? (onRetry ?? undefined) : undefined
  const openInPreview =
    url && !upload
      ? deps.ui.openFile
        ? () => deps.ui.openFile?.(sessionId, shownFile)
        : saveStoredFile
      : undefined
  const status = uploading ? 'uploading' : failed ? 'error' : 'done'

  const openImageMenu = (event: MouseEvent) => {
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
      ...(url && !upload && deps.ui.openFile
        ? [
            {
              key: 'open-preview',
              label: t('openPreview'),
              icon: <IconBrowseOutline16 />,
              onSelect: () => deps.ui.openFile?.(sessionId, shownFile),
            },
          ]
        : []),
      ...(url && !upload
        ? [
            {
              key: 'copy-image',
              label: t('copyImage'),
              icon: <IconCopyOutline16 />,
              onSelect: () => {
                void copyImageFromSrc(url).then((ok) => {
                  showNotice({ key: ok ? 'imageCopied' : 'copyImageFailed' })
                })
              },
            },
            {
              key: 'save-image',
              label: t('saveImage'),
              icon: <IconDownloadOutline16 />,
              onSelect: saveStoredFile,
            },
          ]
        : []),
    ]
    if (options.length > 0) {
      contextMenu.open(event, options, { ariaLabel: file.name })
    }
  }

  const openFileMenu = (event: MouseEvent) => {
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
      ...(url && !upload && deps.ui.openFile
        ? [
            {
              key: 'open-preview',
              label: t('openPreview'),
              icon: <IconBrowseOutline16 />,
              onSelect: () => deps.ui.openFile?.(sessionId, shownFile),
            },
          ]
        : []),
      ...(url && !upload
        ? [
            {
              key: 'save-file',
              label: t('previewSaveFile'),
              icon: <IconDownloadOutline16 />,
              onSelect: saveStoredFile,
            },
          ]
        : []),
      {
        key: 'copy-file-name',
        label: t('copyFileName'),
        icon: <IconCopyOutline16 />,
        onSelect: () => {
          void copyText(file.name).then((ok) => {
            if (!ok) {
              showNotice({ key: 'copyFailed' })
            }
          })
        },
      },
    ]
    contextMenu.open(event, options, { ariaLabel: file.name })
  }

  if (file.isImage && url !== null) {
    return (
      <AttachmentTile
        name={file.name}
        size={file.size}
        variant="square"
        isPhoto
        squareSizeVar
        thumbnailUrl={url ?? null}
        thumbnailPending={url === undefined}
        status={status}
        error={errorText}
        active={isPreviewOpen}
        onRetry={retry}
        onOpen={openInPreview}
        onContextMenu={openImageMenu}
      />
    )
  }

  if (docThumbUrl) {
    return (
      <AttachmentTile
        name={file.name}
        size={file.size}
        variant="square"
        isPhoto={false}
        thumbnailUrl={docThumbUrl}
        status={status}
        error={errorText}
        active={isPreviewOpen}
        onRetry={retry}
        onOpen={openInPreview}
        onContextMenu={openFileMenu}
      />
    )
  }

  return (
    <AttachmentTile
      name={file.name}
      size={file.size}
      variant="wide"
      status={status}
      error={errorText}
      active={isPreviewOpen}
      onRetry={retry}
      onOpen={openInPreview}
      onContextMenu={openFileMenu}
    />
  )
}
