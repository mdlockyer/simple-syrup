import { Markdown } from '@simple-syrup/lib-markdown'
import { readDurationMs, readMotionToken, useOverlayLock } from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import type { DraftPreviewKind } from '../../../../kernel/index.js'
import styles from './AttachmentPreview.module.css'
import {
  fitPreview,
  isTileVisible,
  morphKeyframes,
  tileCrop,
  type Box,
  type PreviewContent,
  type Size,
} from './previewGeometry.js'

export type PreviewItem = {
  readonly id: string
  readonly name: string
  readonly kind: DraftPreviewKind
  readonly file: File
  /** The image itself for an image; page one's Quick Look thumbnail, if any, for a PDF; null for Markdown. */
  readonly url: string | null
}

export type AttachmentPreviewProps = {
  /** Every attachment the preview can show, in tray order; Left and Right step through them. */
  readonly items: readonly PreviewItem[]
  readonly openId: string
  /** The tile an item grows out of and shrinks back into. */
  readonly tileOf: (id: string) => HTMLElement | null
  /** Asks the owner to show another item. */
  readonly onShow: (id: string) => void
  /** Called once the preview has shrunk back (or faded out); the owner then unmounts it. */
  readonly onClosed: () => void
}

type Shown = { readonly item: PreviewItem; readonly content: PreviewContent; readonly key: number }

type Frames = { readonly current: Shown | null; readonly leaving: Shown | null }

type Phase = 'opening' | 'open' | 'closing'

/**
 * How the preview was closed, which decides where focus goes: back to the tile after a key, so
 * keyboard users carry on from it; nowhere after a click, so no focus ring appears on the tile.
 */
type CloseVia = 'keyboard' | 'pointer'

const boxOf = (element: Element): Box => {
  const rect = element.getBoundingClientRect()
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

const viewportOf = (): Size => ({ width: window.innerWidth, height: window.innerHeight })

const pxToken = (element: Element, name: string): number =>
  Number.parseFloat(getComputedStyle(element).getPropertyValue(name))

const radiiOf = (element: Element) => ({
  tile: pxToken(element, '--ui-radius-md'),
  preview: pxToken(element, '--ui-radius-lg'),
})

/** Resolves when every animation finishes; false when any was cancelled first. */
const settled = (motion: readonly Animation[]): Promise<boolean> =>
  Promise.all(motion.map((animation) => animation.finished)).then(
    () => true,
    () => false
  )

/** The image's own size, read from its tile when the tile has already decoded it. */
const naturalSizeOf = async (url: string, tile: HTMLElement | null): Promise<Size> => {
  const shown = tile?.querySelector('img')
  if (shown && shown.complete && shown.naturalWidth > 0 && shown.src === url) {
    return { width: shown.naturalWidth, height: shown.naturalHeight }
  }
  const probe = new Image()
  probe.src = url
  await probe.decode()
  return { width: probe.naturalWidth, height: probe.naturalHeight }
}

/**
 * The crop a tile shows. A tile with a picture (`url`) is square and shows part of the file; one
 * without is wide and shows the name instead, so it has no crop.
 */
const cropFor = (item: PreviewItem, box: Box): Box | null =>
  item.url !== null ? tileCrop(item.kind, box) : null

/** An object URL for the PDF, typed so the frame always renders it as a PDF; revoked on unmount. */
const usePdfUrl = (file: File): string | null => {
  const [entry, setEntry] = useState<{ file: File; url: string } | null>(null)
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([file], { type: 'application/pdf' }))
    setEntry({ file, url })
    return () => URL.revokeObjectURL(url)
  }, [file])
  return entry?.file === file ? entry.url : null
}

const PdfSheet = ({
  item,
  box,
  covered,
  contentRef,
  dialogRef,
}: {
  item: PreviewItem
  box: Box
  covered: boolean
  contentRef: ((element: HTMLElement | null) => void) | undefined
  dialogRef: RefObject<HTMLDialogElement>
}) => {
  const url = usePdfUrl(item.file)
  return (
    <div
      ref={contentRef}
      className={styles.sheet}
      data-sheet=""
      style={{ width: box.width, height: box.height }}
    >
      {url ? (
        <iframe
          className={styles.pdf}
          src={url}
          title={item.name}
          onLoad={(event) => {
            // Keys typed inside the PDF go to its own document; let Escape still close.
            event.currentTarget.contentWindow?.addEventListener('keydown', (keyEvent) => {
              if (keyEvent.key === 'Escape') {
                dialogRef.current?.dispatchEvent(new Event('cancel'))
              }
            })
          }}
        />
      ) : null}
      {item.url ? (
        <img
          className={clsx(styles.cover, !covered && styles.coverHidden)}
          src={item.url}
          alt=""
          draggable={false}
        />
      ) : null}
    </div>
  )
}

/**
 * A Markdown file rendered the way replies are (GFM, math, code, diagrams) on a scrolling sheet.
 * Links render as plain text: following one from inside a modal preview would lose the draft's
 * place, and the preview is for reading, not navigating.
 */
const MarkdownSheet = ({
  item,
  text,
  box,
  contentRef,
}: {
  item: PreviewItem
  text: string
  box: Box
  contentRef: ((element: HTMLElement | null) => void) | undefined
}) => (
  <div
    ref={contentRef}
    className={styles.document}
    data-sheet=""
    style={{ width: box.width, height: box.height }}
  >
    <div className={styles.documentBody}>
      <Markdown
        content={text}
        loading={false}
        cacheKey={`attachment-preview-${item.id}`}
        disableLink
      />
    </div>
  </div>
)

const PreviewFrame = ({
  shown,
  box,
  phase,
  frameRef,
  contentRef,
  dialogRef,
}: {
  shown: Shown
  box: Box
  phase: Phase
  frameRef: RefObject<HTMLDivElement>
  contentRef?: (element: HTMLElement | null) => void
  dialogRef: RefObject<HTMLDialogElement>
}) => (
  <div
    ref={frameRef}
    className={styles.frame}
    style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
  >
    {shown.item.kind === 'image' && shown.item.url ? (
      <img
        ref={contentRef}
        className={styles.image}
        src={shown.item.url}
        alt=""
        draggable={false}
        style={{ width: box.width, height: box.height }}
      />
    ) : shown.content.kind === 'markdown' ? (
      <MarkdownSheet
        item={shown.item}
        text={shown.content.text}
        box={box}
        contentRef={contentRef}
      />
    ) : (
      <PdfSheet
        item={shown.item}
        box={box}
        covered={phase !== 'open'}
        contentRef={contentRef}
        dialogRef={dialogRef}
      />
    )}
  </div>
)

/**
 * The attachment preview: a chrome-free modal dialog in which a draft tile grows into its whole
 * image, PDF or Markdown and shrinks back on Escape, Space or a click. Left and Right step through the other
 * previewable attachments. All motion reads the app's motion tokens, so reduced motion applies.
 */
export const AttachmentPreview = ({
  items,
  openId,
  tileOf,
  onShow,
  onClosed,
}: AttachmentPreviewProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const scrimRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const leavingRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLElement | null>(null)
  const motionRef = useRef<readonly Animation[]>([])
  /** Where focus goes once the dialog has closed; read only by the unmount cleanup. */
  const returnRef = useRef<{ readonly tileId: string; readonly via: CloseVia } | null>(null)
  const [frames, setFrames] = useState<Frames>({ current: null, leaving: null })
  const [phase, setPhase] = useState<Phase>('opening')
  const [viewport, setViewport] = useState<Size>(viewportOf)
  useOverlayLock(true)

  const setContent = useCallback((element: HTMLElement | null) => {
    contentRef.current = element
  }, [])

  const item = items.find((candidate) => candidate.id === openId) ?? null

  // The dialog opens with the preview and closes when the owner unmounts it.
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) {
      return
    }
    if (!dialog.open) {
      dialog.showModal()
    }
    dialog.focus({ preventScroll: true })
    return () => {
      motionRef.current.forEach((animation) => animation.cancel())
      motionRef.current = []
      if (dialog.open) {
        // Closing restores focus to whatever had it before the preview opened.
        dialog.close()
      }
      const target = returnRef.current
      if (target?.via === 'keyboard') {
        tileOf(target.tileId)?.focus({ preventScroll: true })
      } else if (target?.via === 'pointer' && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
    }
  }, [tileOf])

  useEffect(() => {
    const onResize = () => setViewport(viewportOf())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Measure the item to show, then show it; a step keeps the previous file to fade out.
  useEffect(() => {
    if (!item) {
      return
    }
    let live = true
    const measured: Promise<PreviewContent> =
      item.kind === 'image' && item.url
        ? naturalSizeOf(item.url, tileOf(item.id)).then((natural) => ({ kind: 'image', natural }))
        : item.kind === 'markdown'
          ? item.file.text().then((text) => ({ kind: 'markdown', text }))
          : Promise.resolve({ kind: 'pdf' })
    void measured.then(
      (content) => {
        if (!live) {
          return
        }
        setFrames((previous) => {
          // Already showing it (a later thumbnail or re-render): keep the open file as it is.
          if (previous.current?.item.id === item.id) {
            return previous
          }
          const key = previous.current ? previous.current.key + 1 : 0
          return { current: { item, content, key }, leaving: previous.current }
        })
      },
      // An image that cannot be decoded, or a file that cannot be read, has nothing to show.
      () => {
        if (live) {
          onClosed()
        }
      }
    )
    return () => {
      live = false
    }
  }, [item, tileOf, onClosed])

  const current = frames.current

  // Grow the first file out of its tile; fade later files in over the one they replace.
  useLayoutEffect(() => {
    const frame = frameRef.current
    const content = contentRef.current
    const scrim = scrimRef.current
    if (!current || !frame || !content || !scrim) {
      return
    }
    const fade = readMotionToken(frame, '--ui-ease-fade')
    if (current.key > 0) {
      frame.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: readDurationMs(frame, '--ui-duration-normal'),
        easing: fade,
      })
      const leaving = leavingRef.current
      if (leaving) {
        const out = leaving.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: readDurationMs(frame, '--ui-duration-fast'),
          easing: fade,
          fill: 'forwards',
        })
        void settled([out]).then((finished) => {
          if (finished) {
            setFrames((previous) => ({ ...previous, leaving: null }))
          }
        })
      }
      return
    }
    const tile = tileOf(current.item.id)
    if (!tile) {
      setPhase('open')
      return
    }
    const box = fitPreview(viewportOf(), current.content)
    const keys = morphKeyframes(boxOf(tile), box, cropFor(current.item, box), radiiOf(frame))
    const duration = readDurationMs(frame, '--ui-duration-panel')
    const options = {
      duration,
      easing: readMotionToken(frame, '--ui-ease-panel'),
      fill: 'both' as const,
    }
    const motion = [
      frame.animate([...keys.frame], options),
      content.animate([...keys.content], options),
      scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: fade, fill: 'both' }),
    ]
    motionRef.current = motion
    void settled(motion).then((finished) => {
      if (finished) {
        // The rendered styles already hold the open layout.
        motion.forEach((animation) => animation.cancel())
        setPhase((previous) => (previous === 'opening' ? 'open' : previous))
      }
    })
  }, [current, tileOf])

  const requestClose = useCallback(
    (via: CloseVia) => {
      const frame = frameRef.current
      const content = contentRef.current
      const scrim = scrimRef.current
      if (phase === 'closing') {
        return
      }
      if (!current || !frame || !content || !scrim) {
        onClosed()
        return
      }
      setPhase('closing')
      returnRef.current = { tileId: current.item.id, via }
      if (phase === 'opening') {
        // Closed mid-flight: run the same motion backwards from wherever it has reached.
        const motion = motionRef.current
        motion.forEach((animation) => animation.reverse())
        void settled(motion).then(() => onClosed())
        return
      }
      const fade = readMotionToken(frame, '--ui-ease-fade')
      const duration = readDurationMs(frame, '--ui-duration-panel-close')
      const box = fitPreview(viewportOf(), current.content)
      const tile = tileOf(current.item.id)
      const tray = tile?.parentElement
      let motion: Animation[]
      if (tile && tray && isTileVisible(boxOf(tile), boxOf(tray))) {
        const keys = morphKeyframes(boxOf(tile), box, cropFor(current.item, box), radiiOf(frame))
        const options = {
          duration,
          easing: readMotionToken(frame, '--ui-ease-panel'),
          fill: 'both' as const,
        }
        motion = [
          frame.animate([keys.frame[1], keys.frame[0]], options),
          content.animate([keys.content[1], keys.content[0]], options),
        ]
      } else {
        // The tile has scrolled out of the tray: fade in place rather than fly to a hidden spot.
        const inset = `translate(${box.width * 0.01}px, ${box.height * 0.01}px) scale(0.98)`
        motion = [
          frame.animate([{ opacity: 1 }, { opacity: 0, transform: inset }], {
            duration: readDurationMs(frame, '--ui-duration-normal'),
            easing: fade,
            fill: 'both',
          }),
        ]
      }
      motion.push(
        scrim.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: fade, fill: 'both' })
      )
      motionRef.current = motion
      void settled(motion).then(() => onClosed())
    },
    [phase, current, tileOf, onClosed]
  )

  const step = (direction: 1 | -1) => {
    if (phase !== 'open' || !current) {
      return
    }
    const next = items[items.findIndex((candidate) => candidate.id === current.item.id) + direction]
    if (!next) {
      return
    }
    // Keep the next tile in view so closing lands on it.
    tileOf(next.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    onShow(next.id)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (event.key === ' ') {
      event.preventDefault()
      if (!event.repeat) {
        requestClose('keyboard')
      }
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      step(event.key === 'ArrowRight' ? 1 : -1)
    }
  }

  const box = current ? fitPreview(viewport, current.content) : null
  const leaving = frames.leaving
  const leavingBox = leaving ? fitPreview(viewport, leaving.content) : null

  return (
    <dialog
      ref={dialogRef}
      className={styles.viewer}
      aria-label={(current?.item ?? item)?.name}
      tabIndex={-1}
      data-shown={current ? '' : undefined}
      onCancel={(event) => {
        event.preventDefault()
        requestClose('keyboard')
      }}
      onClick={(event) => {
        event.stopPropagation()
        // Clicks on a document sheet select text and scroll; only clicks outside it close.
        if (event.target instanceof Element && event.target.closest('[data-sheet]')) {
          return
        }
        requestClose('pointer')
      }}
      onKeyDown={onKeyDown}
    >
      <div ref={scrimRef} className={styles.scrim} />
      {leaving && leavingBox ? (
        <PreviewFrame
          key={leaving.key}
          shown={leaving}
          box={leavingBox}
          phase="open"
          frameRef={leavingRef}
          dialogRef={dialogRef}
        />
      ) : null}
      {current && box ? (
        <PreviewFrame
          key={current.key}
          shown={current}
          box={box}
          phase={phase}
          frameRef={frameRef}
          contentRef={setContent}
          dialogRef={dialogRef}
        />
      ) : null}
    </dialog>
  )
}
