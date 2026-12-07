import clsx from 'clsx'
import {
  Component,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  MORPH_CLOSE,
  MORPH_CLOSE_MS,
  MORPH_FADE_EASE,
  MORPH_GAP,
  MORPH_OPEN,
  MORPH_PAGE,
  MORPH_PAGE_BLUR_PX,
  MORPH_PAGE_IN_FADE_MS,
  MORPH_PAGE_OUT_FADE_MS,
  MORPH_PAGE_OUT_SLIDE_MS,
  MORPH_PAGE_ROW_STAGGER_MS,
  MORPH_PAGE_SHIFT,
  MORPH_PAGE_SPRING,
  MORPH_POP,
  contentClip,
  menuShape,
  rebaseShape,
  sampleMorph,
  sampleSpring,
  seedShape,
  type MorphAlign,
  type MorphMotion,
  type MorphShape,
  type MorphSide,
} from './morph.js'
import { prefersReducedMotion } from './motion.js'
import { Popover, type PopoverProps } from './Popover.js'
import styles from './MorphMenu.module.css'

export type MorphMenuProps = Omit<
  PopoverProps,
  'side' | 'align' | 'alignOffset' | 'offset' | 'exitDurationMs' | 'maxHeight' | 'children'
> & {
  /** The menu sits above (`top`, default) or below (`bottom`) its trigger. */
  side?: MorphSide
  /** The menu's left edge (`start`, default) or right edge (`end`) lines up with the trigger's. */
  align?: MorphAlign
  /** The element holding the menu's rows; arrow-key helpers can read it. */
  contentRef?: RefObject<HTMLDivElement>
  contentClassName?: string
  /**
   * The page the menu shows, for menus that drill into a second page and back. Changing `key`
   * while open re-forms the background around the new page and slides the pages past each
   * other (see MORPH_PAGE); a larger `depth` than the previous page's arrives from the right.
   * Render a page's rows as direct children so they slide in one after another.
   */
  page?: MorphMenuPage
  children: ReactNode
}

export type MorphMenuPage = { readonly key: string; readonly depth: number }

/** Animations and stand-ins on screen for one menu, shared by its open/close and page runs. */
type MorphRun = {
  animations: Animation[]
  /** Copies placed outside React's tree: the outgoing page. */
  stray: HTMLElement[]
}

/** Ends a run: cancels its animations and drops copies. */
const stopRun = (run: MorphRun) => {
  for (const animation of run.animations) {
    animation.cancel()
  }
  for (const element of run.stray) {
    element.remove()
  }
  run.stray = []
}

/** The background's current insets and corner radius, read from its computed style. */
const readShape = (shell: HTMLElement): MorphShape => {
  const style = getComputedStyle(shell)
  return {
    top: Number.parseFloat(style.top),
    right: Number.parseFloat(style.right),
    bottom: Number.parseFloat(style.bottom),
    left: Number.parseFloat(style.left),
    radius: Number.parseFloat(style.borderRadius),
  }
}

/**
 * A menu that grows out of the button that opens it. The menu sits MORPH_GAP px above (or
 * below) its trigger, never over it, with its left or right edge lined up with the trigger's
 * (see `side` and `align`); the trigger stays visible and clickable while the menu is open.
 *
 * - Opening, the background fades in (50ms) as it unfolds from a trigger-sized seed resting on
 *   the trigger's edge into the full menu (see seedShape and MORPH_OPEN), and the rows, revealed
 *   as the background grows over them, slide 8px into place one after another, nearest the
 *   trigger first (8ms apart, 140ms each). Elements marked `data-morph-pop` pop in last on a
 *   bouncier spring.
 * - Closing, the rows fade out (40ms) and the background folds back down toward the seed (see
 *   MORPH_CLOSE), fading out between 24ms and 78ms so it is gone before it shrinks to the
 *   trigger's size.
 *
 * Either run starts from wherever the previous one was, so reopening mid-close does not jump.
 * The trigger should not scale on press: the menu is placed from the trigger's measured box.
 * Size the menu with `className` (width, padding); its background, shadow and corner radius
 * come from this component.
 */
const MORPH_MAX_HEIGHT = 640

const resolvedSideOf = (surface: HTMLElement, fallback: MorphSide): MorphSide =>
  surface.dataset.side === 'top' || surface.dataset.side === 'bottom'
    ? surface.dataset.side
    : fallback

export const MorphMenu = ({
  side = 'top',
  align = 'start',
  contentRef,
  contentClassName,
  page,
  measureKey,
  className,
  children,
  ...popover
}: MorphMenuProps) => {
  const ownContentRef = useRef<HTMLDivElement>(null)
  const content = contentRef ?? ownContentRef
  const shellRef = useRef<HTMLDivElement>(null)
  const runRef = useRef<MorphRun>({ animations: [], stray: [] })

  return (
    <Popover
      {...popover}
      side={side}
      align={align}
      offset={MORPH_GAP}
      maxHeight={MORPH_MAX_HEIGHT}
      // A new page re-measures in a layout effect, so the menu is re-placed before it paints.
      measureKey={page ? `${String(measureKey)}|${page.key}` : measureKey}
      exitDurationMs={MORPH_CLOSE_MS}
      className={clsx(styles.surface, className)}
    >
      <div ref={content} className={clsx(styles.content, contentClassName)}>
        {children}
      </div>
      {/* After the content, so the content's ref is attached when the morph's effect runs. */}
      <MorphBackground
        open={popover.open}
        side={side}
        align={align}
        triggerRef={popover.anchorRef}
        contentRef={content}
        shellRef={shellRef}
        runRef={runRef}
      />
      <PageMorph
        open={popover.open}
        page={page}
        side={side}
        align={align}
        contentRef={content}
        shellRef={shellRef}
        runRef={runRef}
      />
    </Popover>
  )
}

const MorphBackground = ({
  open,
  side,
  align,
  triggerRef,
  contentRef,
  shellRef,
  runRef,
}: {
  open: boolean
  side: MorphSide
  align: MorphAlign
  triggerRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  shellRef: RefObject<HTMLDivElement>
  runRef: MutableRefObject<MorphRun>
}) => {
  useLayoutEffect(() => {
    const shell = shellRef.current
    const content = contentRef.current
    const trigger = triggerRef.current
    const surface = shell?.parentElement
    if (!shell || !content || !trigger || !surface || typeof shell.animate !== 'function') {
      return
    }
    const reduce = prefersReducedMotion()
    const run = runRef.current
    const midFlight = run.animations.some((animation) => animation.playState === 'running')
    const current = midFlight
      ? {
          shape: readShape(shell),
          opacity: getComputedStyle(shell).opacity,
          contentOpacity: getComputedStyle(content).opacity,
        }
      : null
    stopRun(run)

    const effectiveSide = resolvedSideOf(surface, side)
    const full = menuShape(Number.parseFloat(getComputedStyle(shell).borderRadius))
    const seed = seedShape(
      { width: surface.offsetWidth, height: surface.offsetHeight },
      {
        width: trigger.offsetWidth,
        height: trigger.offsetHeight,
        radius: Number.parseFloat(getComputedStyle(trigger).borderTopLeftRadius) || 0,
      },
      effectiveSide,
      align
    )
    const contentBox = {
      top: content.offsetTop,
      left: content.offsetLeft,
      width: content.offsetWidth,
      height: content.offsetHeight,
    }
    const paddingBox = { width: surface.clientWidth, height: surface.clientHeight }
    const shellFrame = (shape: MorphShape): Keyframe => ({
      top: `${shape.top}px`,
      right: `${shape.right}px`,
      bottom: `${shape.bottom}px`,
      left: `${shape.left}px`,
      borderRadius: `${shape.radius}px`,
    })
    const clipFrame = (shape: MorphShape): Keyframe => ({
      clipPath: contentClip(shape, contentBox, paddingBox),
    })
    const morph = (from: MorphShape, to: MorphShape, motion: MorphMotion) => {
      const { total, shapes } = reduce
        ? { total: 1, shapes: [to, to] }
        : sampleMorph(from, to, motion)
      return [
        shell.animate(shapes.map(shellFrame), { duration: total, fill: 'both' }),
        content.animate(shapes.map(clipFrame), { duration: total, fill: 'both' }),
      ]
    }
    // Rows slide in from the trigger's side: up when the menu is above it, down when below.
    // These animate the individual `translate` and `scale` properties, so they combine with any
    // transform the elements already have.
    const away = effectiveSide === 'top' ? 1 : -1

    if (open) {
      const animations = [
        ...morph(current?.shape ?? seed, full, MORPH_OPEN),
        shell.animate([{ opacity: current?.opacity ?? 0 }, { opacity: 1 }], {
          duration: 50,
          easing: MORPH_FADE_EASE,
          fill: 'both',
        }),
      ]
      if (current === null && !reduce) {
        const rows = Array.from(content.children)
        rows.forEach((row, index) => {
          const fromTrigger = effectiveSide === 'top' ? rows.length - 1 - index : index
          animations.push(
            row.animate(
              [
                { opacity: 0, translate: `0 ${8 * away}px` },
                { opacity: 1, translate: '0 0' },
              ],
              {
                duration: 140,
                delay: 8 + fromTrigger * 8,
                easing: MORPH_FADE_EASE,
                fill: 'backwards',
              }
            )
          )
        })
        const pop = Array.from({ length: 21 }, (_, index) => {
          const amount = MORPH_POP(index / 20)
          return { opacity: Math.min(1, amount * 1.6), scale: `${0.4 + 0.6 * amount}` }
        })
        for (const element of content.querySelectorAll('[data-morph-pop]')) {
          animations.push(element.animate(pop, { duration: 220, delay: 65, fill: 'backwards' }))
        }
      } else {
        animations.push(
          content.animate([{ opacity: current?.contentOpacity ?? 0 }, { opacity: 1 }], {
            duration: 90,
            easing: MORPH_FADE_EASE,
            fill: 'both',
          })
        )
      }
      run.animations = animations
      return
    }

    run.animations = [
      ...morph(current?.shape ?? full, seed, MORPH_CLOSE),
      // Gone before the fold reaches the seed: a trigger-sized box lingering above the trigger
      // would read as a second button.
      shell.animate(
        [
          { opacity: current?.opacity ?? 1 },
          { opacity: current?.opacity ?? 1, offset: 0.2 },
          { opacity: 0, offset: 0.65 },
          { opacity: 0 },
        ],
        { duration: MORPH_CLOSE.xMs, easing: 'linear', fill: 'both' }
      ),
      content.animate([{ opacity: current?.contentOpacity ?? 1 }, { opacity: 0 }], {
        duration: 40,
        easing: 'linear',
        fill: 'both',
      }),
    ]
  }, [open, side, align, contentRef, triggerRef, shellRef, runRef])

  return <div ref={shellRef} className={styles.background} aria-hidden="true" />
}

type PageMorphProps = {
  open: boolean
  page: MorphMenuPage | undefined
  side: MorphSide
  align: MorphAlign
  contentRef: RefObject<HTMLElement | null>
  shellRef: RefObject<HTMLDivElement>
  runRef: MutableRefObject<MorphRun>
}

/** The outgoing page as it looked just before React replaced it. */
type PageSnapshot = {
  /** The menu's border-box size on the old page. */
  size: { width: number; height: number }
  /** The background's shape mid-run, or `null` when it was at rest (the full old menu). */
  shape: MorphShape | null
  /** The old content's box in the menu's padding box. */
  box: { top: number; left: number; width: number; height: number }
  /** A static copy of the old content, to fade out over the new page. */
  copy: HTMLElement
  /** `1` when the new page is deeper (arrives from the right), `-1` when shallower. */
  direction: 1 | -1
}

/**
 * Copies the hover and pressed fills of `original`'s elements onto the matching elements of its
 * `copy`, which no pointer is over: without this the row that was just clicked loses its
 * highlight the instant the page changes, a one-frame flash before the copy fades.
 */
const freezePointerStates = (original: HTMLElement, copy: HTMLElement) => {
  const sources = original.querySelectorAll<HTMLElement>(':hover, :active')
  if (sources.length === 0) {
    return
  }
  const all = Array.from(original.querySelectorAll('*'))
  const copies = copy.querySelectorAll<HTMLElement>('*')
  for (const source of sources) {
    const target = copies[all.indexOf(source)]
    if (target) {
      const style = getComputedStyle(source)
      target.style.backgroundColor = style.backgroundColor
      target.style.color = style.color
    }
  }
}

/**
 * Runs MorphMenu's page change. React replaces the old page's DOM before any effect runs, so the
 * old page is copied in `getSnapshotBeforeUpdate`, which React calls after rendering the new
 * page and before writing it to the DOM. Renders nothing.
 */
class PageMorph extends Component<PageMorphProps, Record<string, never>, PageSnapshot | null> {
  override getSnapshotBeforeUpdate(previous: PageMorphProps): PageSnapshot | null {
    const { open, page, contentRef, shellRef, runRef } = this.props
    const content = contentRef.current
    const shell = shellRef.current
    const surface = shell?.parentElement
    if (!open || !previous.open || !page || !previous.page || page.key === previous.page.key) {
      return null
    }
    if (!content || !shell || !surface || typeof shell.animate !== 'function') {
      return null
    }
    const midFlight = runRef.current.animations.some(
      (animation) => animation.playState === 'running'
    )
    const copy = content.cloneNode(true)
    if (!(copy instanceof HTMLElement)) {
      return null
    }
    freezePointerStates(content, copy)
    return {
      size: { width: surface.offsetWidth, height: surface.offsetHeight },
      shape: midFlight ? readShape(shell) : null,
      box: {
        top: content.offsetTop,
        left: content.offsetLeft,
        width: content.offsetWidth,
        height: content.offsetHeight,
      },
      copy,
      direction: page.depth >= previous.page.depth ? 1 : -1,
    }
  }

  override componentDidUpdate(
    _previous: PageMorphProps,
    _state: Record<string, never>,
    snapshot: PageSnapshot | null
  ) {
    const content = this.props.contentRef.current
    const shell = this.props.shellRef.current
    const surface = shell?.parentElement
    if (snapshot && content && shell && surface) {
      runPageMorph({ ...this.props, snapshot, content, shell, surface })
    }
  }

  override render() {
    return null
  }
}

const runPageMorph = ({
  side,
  align,
  runRef,
  snapshot,
  content,
  shell,
  surface,
}: PageMorphProps & {
  snapshot: PageSnapshot
  content: HTMLElement
  shell: HTMLElement
  surface: HTMLElement
}) => {
  const run = runRef.current
  stopRun(run)
  const rows = Array.from(content.children)
  if (prefersReducedMotion()) {
    run.animations = [
      content.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 90,
        easing: MORPH_FADE_EASE,
        fill: 'backwards',
      }),
    ]
    return
  }

  // Shell animations were just cancelled, so this is the stylesheet's corner radius.
  const effectiveSide = resolvedSideOf(surface, side)
  const radius = Number.parseFloat(getComputedStyle(shell).borderRadius)
  const size = { width: surface.offsetWidth, height: surface.offsetHeight }
  const rebase = (shape: MorphShape) =>
    rebaseShape(shape, snapshot.size, size, effectiveSide, align)
  const from = rebase(snapshot.shape ?? menuShape(radius))
  const { total, shapes } = sampleMorph(from, menuShape(radius), MORPH_PAGE)
  const paddingBox = { width: surface.clientWidth, height: surface.clientHeight }
  const contentBox = {
    top: content.offsetTop,
    left: content.offsetLeft,
    width: content.offsetWidth,
    height: content.offsetHeight,
  }
  // The old content's box, moved with the menu's far edges so it stays put on screen.
  const shifted = rebase({
    top: snapshot.box.top,
    left: snapshot.box.left,
    bottom: 0,
    right: 0,
    radius: 0,
  })
  const ghostBox = { ...snapshot.box, top: shifted.top, left: shifted.left }

  // The outgoing page: a static copy, clipped to the re-forming background like the content.
  const ghost = document.createElement('div')
  ghost.className = styles.ghost
  ghost.setAttribute('aria-hidden', 'true')
  ghost.inert = true
  for (const element of snapshot.copy.querySelectorAll('[id]')) {
    element.removeAttribute('id')
  }
  snapshot.copy.removeAttribute('id')
  Object.assign(ghost.style, {
    top: `${ghostBox.top}px`,
    left: `${ghostBox.left}px`,
    width: `${ghostBox.width}px`,
    height: `${ghostBox.height}px`,
  })
  ghost.append(snapshot.copy)
  surface.append(ghost)
  run.stray = [ghost]

  const away = snapshot.direction
  const slide = sampleSpring(MORPH_PAGE_SPRING)
  const ghostClip = ghost.animate(
    shapes.map((shape) => ({ clipPath: contentClip(shape, ghostBox, paddingBox) })),
    { duration: total, fill: 'both' }
  )
  const animations: Animation[] = [
    shell.animate(
      shapes.map((shape) => ({
        top: `${shape.top}px`,
        right: `${shape.right}px`,
        bottom: `${shape.bottom}px`,
        left: `${shape.left}px`,
        borderRadius: `${shape.radius}px`,
      })),
      { duration: total, fill: 'both' }
    ),
    content.animate(
      shapes.map((shape) => ({ clipPath: contentClip(shape, contentBox, paddingBox) })),
      { duration: total, fill: 'both' }
    ),
    ghostClip,
    snapshot.copy.animate(
      [
        { opacity: 1, filter: 'blur(0px)' },
        { opacity: 0, filter: `blur(${MORPH_PAGE_BLUR_PX}px)` },
      ],
      { duration: MORPH_PAGE_OUT_FADE_MS, easing: MORPH_FADE_EASE, fill: 'forwards' }
    ),
    // The incoming page sharpens as it arrives; on the content, so the rows' clip is unaffected.
    content.animate([{ filter: `blur(${MORPH_PAGE_BLUR_PX}px)` }, { filter: 'blur(0px)' }], {
      duration: MORPH_PAGE_IN_FADE_MS,
      easing: MORPH_FADE_EASE,
      fill: 'backwards',
    }),
    snapshot.copy.animate(
      [{ translate: '0 0' }, { translate: `${-away * MORPH_PAGE_SHIFT}px 0` }],
      { duration: MORPH_PAGE_OUT_SLIDE_MS, easing: MORPH_FADE_EASE, fill: 'forwards' }
    ),
  ]
  rows.forEach((row, index) => {
    const delay = index * MORPH_PAGE_ROW_STAGGER_MS
    animations.push(
      row.animate(
        slide.map((amount) => ({ translate: `${away * MORPH_PAGE_SHIFT * (1 - amount)}px 0` })),
        { duration: MORPH_PAGE.xMs, delay, fill: 'backwards' }
      ),
      row.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: MORPH_PAGE_IN_FADE_MS,
        delay,
        easing: MORPH_FADE_EASE,
        fill: 'backwards',
      })
    )
  })
  const removeGhost = () => {
    ghost.remove()
    run.stray = run.stray.filter((element) => element !== ghost)
  }
  // Settles either way: a finished clip, or one cancelled because another run took over.
  ghostClip.finished.then(removeGhost, removeGhost)
  run.animations = animations
}
