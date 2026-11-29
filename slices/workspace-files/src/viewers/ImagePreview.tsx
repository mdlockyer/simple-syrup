import {
  Chip,
  IconCopyOutline16,
  IconDownloadOutline16,
  copyImageFromSrc,
  useContextMenu,
  type MenuOption,
} from '@deepseek-chat/lib-ui'
import { useState } from 'react'
import { useWorkspace } from '../context.js'
import { workspaceMessages } from '../messages.js'
import { formatSize } from '../format.js'
import styles from '../PreviewPanel.module.css'

/** 位图与 SVG 安全预览：统一经 <img> 渲染，避免在主应用 DOM 中执行未消毒的 SVG 脚本 */
export const ImagePreview = ({
  blobUrl,
  name,
  size,
  actualSize,
  onToggleActualSize,
  onSave,
}: {
  blobUrl: string
  name: string
  size: number
  actualSize: boolean
  onToggleActualSize: () => void
  onSave?: () => void
}) => {
  const t = workspaceMessages.useTranslate()
  const env = useWorkspace()
  const contextMenu = useContextMenu()
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null)

  return (
    <div
      className={styles.imageStage}
      onContextMenu={(event) => {
        if (event.target instanceof Element && event.target.closest('button')) {
          return
        }
        const options: MenuOption[] = [
          {
            key: 'image-zoom',
            label: t(actualSize ? 'previewZoomFit' : 'previewZoomActual'),
            onSelect: onToggleActualSize,
          },
          { type: 'separator', key: 'image-sep' },
          {
            key: 'copy-image',
            label: t('copyImage'),
            icon: <IconCopyOutline16 />,
            onSelect: () => {
              void copyImageFromSrc(blobUrl).then((ok) => {
                env.notify.show({
                  text: workspaceMessages.lazy(ok ? 'imageCopied' : 'copyImageFailed'),
                })
              })
            },
          },
          ...(onSave
            ? [
                {
                  key: 'save-image',
                  label: t('saveImage'),
                  icon: <IconDownloadOutline16 />,
                  onSelect: onSave,
                },
              ]
            : []),
        ]
        contextMenu.open(event, options, { ariaLabel: name })
      }}
    >
      <div className={styles.imageScroll}>
        <img
          src={blobUrl}
          alt={name}
          className={actualSize ? styles.imageActual : styles.imageFit}
          onLoad={(event) => {
            const img = event.currentTarget
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setDimensions({ width: img.naturalWidth, height: img.naturalHeight })
            }
          }}
        />
      </div>
      <div className={styles.imageFooter}>
        <span>
          {dimensions ? `${dimensions.width} × ${dimensions.height} · ` : ''}
          {formatSize(size)}
        </span>
        <Chip onClick={onToggleActualSize}>
          {t(actualSize ? 'previewZoomFit' : 'previewZoomActual')}
        </Chip>
      </div>
    </div>
  )
}
