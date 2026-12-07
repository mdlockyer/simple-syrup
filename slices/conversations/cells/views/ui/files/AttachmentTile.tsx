import {
  FileGlyph,
  IconCloseFill14,
  IconPhotoErrorFill20,
  IconRefreshOutline16,
  Spinner,
  Tooltip,
  fileGlyphKindFromExt,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import { useEffect, useState, type MouseEventHandler, type ReactNode } from 'react'
import { formatSize, getExtension, useTranslate } from '../../../../kernel/index.js'
import styles from './AttachmentTile.module.css'

/** Delay before showing an upload spinner so fast local or cached uploads never flash. */
const SPINNER_DELAY_MS = 300

const useDelayedTrue = (active: boolean, delayMs: number): boolean => {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const timer = setTimeout(() => setVisible(true), delayMs)
    return () => clearTimeout(timer)
  }, [active, delayMs])
  return active && visible
}

export type AttachmentTileVariant = 'square' | 'wide'

export type AttachmentTileProps = {
  readonly name: string
  readonly size: number
  readonly variant: AttachmentTileVariant
  readonly thumbnailUrl?: string | null
  readonly thumbnailPending?: boolean
  /** True for photos (center crop); false for documents/slides (top-aligned page crop). */
  readonly isPhoto?: boolean
  readonly status?: 'uploading' | 'done' | 'error'
  readonly error?: string
  readonly active?: boolean
  readonly animateEnter?: boolean
  /** Allows sent pure-image rows to scale via `--message-file-image-size`. */
  readonly squareSizeVar?: boolean
  readonly onRetry?: () => void
  readonly onRemove?: () => void
  readonly onOpen?: () => void
  readonly onContextMenu?: MouseEventHandler<HTMLElement>
  /** Receives the tile's root element, so the attachment preview can grow out of it. */
  readonly tileRef?: (element: HTMLElement | null) => void
  /** Leaves an empty slot while the tile's file is out in the attachment preview. */
  readonly contentHidden?: boolean
}

/**
 * Unified 64px attachment tile shared across draft composer items and sent messages.
 * Square tiles hold visual thumbnails (photos and macOS Quick Look previews); wide tiles hold
 * everything else with filename and one line of detail (`EXT SIZE` or upload status/error).
 */
export const AttachmentTile = ({
  name,
  size,
  variant,
  thumbnailUrl = null,
  thumbnailPending = false,
  isPhoto = false,
  status = 'done',
  error,
  active = false,
  animateEnter = false,
  squareSizeVar = false,
  onRetry,
  onRemove,
  onOpen,
  onContextMenu,
  tileRef,
  contentHidden = false,
}: AttachmentTileProps) => {
  const t = useTranslate()
  const showSpinner = useDelayedTrue(status === 'uploading', SPINNER_DELAY_MS)
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)

  const ext = getExtension(name)
  const failed = status === 'error'
  const showReason = failed && error !== undefined && error !== t('uploadFileStatusFailed')
  const retryLabel = failed
    ? t('uploadRetry', { message: error ?? t('uploadFileStatusFailed') })
    : undefined
  const imgValid = thumbnailUrl !== null && brokenUrl !== thumbnailUrl
  const imgLoaded = imgValid && loadedUrl === thumbnailUrl

  if (variant === 'square') {
    // A tile opens while it uploads: the preview shows the local file, not the uploaded copy.
    const canOpen = status !== 'error' && onOpen !== undefined
    const squareTitle = error ?? name

    const innerContent = (
      <>
        <div
          className={clsx(styles.thumbPlaceholder, thumbnailPending && styles.thumbPending)}
          aria-hidden={imgLoaded ? 'true' : undefined}
        >
          {brokenUrl === thumbnailUrl && isPhoto ? (
            <IconPhotoErrorFill20 />
          ) : (
            <FileGlyph kind={fileGlyphKindFromExt(ext)} />
          )}
        </div>
        {imgValid ? (
          <img
            src={thumbnailUrl}
            alt={name}
            className={clsx(
              styles.thumbImg,
              !isPhoto && styles.thumbImgDoc,
              imgLoaded && styles.thumbImgLoaded
            )}
            onLoad={() => setLoadedUrl(thumbnailUrl)}
            onError={() => setBrokenUrl(thumbnailUrl)}
          />
        ) : null}
        {showSpinner ? (
          <div className={styles.uploadingOverlay} aria-label={t('uploadFileStatusUploading')}>
            <span className={styles.spinner} />
          </div>
        ) : null}
        {failed && onRetry ? (
          <Tooltip content={retryLabel ?? ''}>
            <button
              type="button"
              className={styles.failedOverlay}
              aria-label={retryLabel}
              onClick={onRetry}
            >
              <IconRefreshOutline16 />
              {showReason ? <span className={styles.failedReason}>{error}</span> : null}
            </button>
          </Tooltip>
        ) : null}
        {failed && !onRetry ? (
          <div
            className={clsx(styles.failedOverlay, styles.failedOverlayStatic)}
            aria-label={error}
          >
            {showReason ? <span className={styles.failedReason}>{error}</span> : null}
          </div>
        ) : null}
        {onRemove ? (
          <button
            type="button"
            className={clsx(
              styles.remove,
              styles.removeOnMedia,
              failed && !onRetry && styles.removeInvalid
            )}
            aria-label={t('removeAttachment')}
            onClick={(event) => {
              event.stopPropagation()
              onRemove()
            }}
          >
            <IconCloseFill14 />
          </button>
        ) : null}
      </>
    )

    if (canOpen && !onRemove) {
      return (
        <button
          ref={tileRef}
          type="button"
          className={clsx(
            styles.tile,
            styles.square,
            squareSizeVar && styles.squareScaled,
            styles.clickable,
            active && styles.active,
            animateEnter && styles.animateEnter,
            contentHidden && styles.contentHidden
          )}
          title={squareTitle}
          aria-label={`${t('previewActionView')}: ${name}`}
          onClick={onOpen}
          onContextMenu={onContextMenu}
        >
          {innerContent}
        </button>
      )
    }

    return (
      <div
        ref={tileRef}
        role={canOpen ? 'button' : undefined}
        tabIndex={canOpen ? 0 : undefined}
        className={clsx(
          styles.tile,
          styles.square,
          squareSizeVar && styles.squareScaled,
          canOpen && styles.clickable,
          active && styles.active,
          failed && styles.failed,
          animateEnter && styles.animateEnter,
          contentHidden && styles.contentHidden
        )}
        title={squareTitle}
        aria-label={canOpen ? `${t('previewActionView')}: ${name}` : (error ?? name)}
        onClick={canOpen ? onOpen : undefined}
        onContextMenu={onContextMenu}
        onKeyDown={
          canOpen
            ? (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onOpen()
                }
              }
            : undefined
        }
      >
        {innerContent}
      </div>
    )
  }

  // Wide tile: icon well + filename + one detail line (EXT SIZE, uploading, or specific error).
  const sizeLabel = size > 0 ? formatSize(size) : ''
  let icon: ReactNode = <FileGlyph kind={fileGlyphKindFromExt(ext)} />
  let detail = [ext, sizeLabel].filter(Boolean).join(' ')
  if (showSpinner) {
    icon = <Spinner size="sm" />
    detail = t('uploadFileStatusUploading')
  } else if (failed) {
    if (onRetry) {
      icon = <IconRefreshOutline16 />
    }
    detail = error ?? t('uploadFileStatusFailed')
  }

  const onClick = failed ? onRetry : onOpen

  return (
    <div
      ref={tileRef}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      className={clsx(
        styles.tile,
        styles.wide,
        onRemove && styles.wideEditable,
        onClick && styles.clickable,
        active && styles.active,
        failed && (onRemove || onRetry) && styles.failed,
        animateEnter && styles.animateEnter,
        contentHidden && styles.contentHidden
      )}
      title={failed ? (onRetry ? retryLabel : detail) : error ? `${name}: ${error}` : name}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={
        onClick
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onClick()
              }
            }
          : undefined
      }
    >
      <div className={clsx(styles.iconWell, failed && onRetry && styles.retryIcon)}>{icon}</div>
      <div className={styles.meta}>
        <div className={styles.name}>{name}</div>
        {detail ? <div className={styles.detail}>{detail}</div> : null}
      </div>
      {onRemove ? (
        <button
          type="button"
          className={clsx(styles.remove, failed && !onRetry && styles.removeInvalid)}
          aria-label={t('removeAttachment')}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <IconCloseFill14 />
        </button>
      ) : null}
    </div>
  )
}
