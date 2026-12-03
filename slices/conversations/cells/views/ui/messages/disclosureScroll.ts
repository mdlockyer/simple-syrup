import type { ScrollFollow } from './scrollContext.js'

/** Breathing room above the composer fade (matches MessageList's `.column` bottom padding). */
const BOTTOM_CLEARANCE_PX = 24
/** Minimum space kept above the disclosure header so expanding never pushes the toggle off-screen. */
const TOP_CLEARANCE_PX = 16
/** Subpixel tolerance for programmatic scroll steps and undisturbed-scroll checks. */
const SCROLL_EPSILON_PX = 0.5
const UNDISTURBED_TOLERANCE_PX = 2
/** Safety ceiling longer than the 280 ms panel reveal/morph duration. */
const MAX_TRACK_MS = 500

type ExpandAnchor = {
  readonly beforeScrollTop: number
  readonly appliedDelta: number
  readonly expectedScrollTop: number
}

type TrackState =
  | { readonly kind: 'idle'; readonly anchor: ExpandAnchor | null }
  | {
      readonly kind: 'expanding'
      readonly scrollEl: HTMLElement
      readonly area: HTMLElement
      readonly beforeScrollTop: number
      appliedDelta: number
      rafId: number
      readonly deadline: number
      readonly stopListening: () => void
    }
  | {
      readonly kind: 'collapsing'
      readonly scrollEl: HTMLElement
      readonly area: HTMLElement
      readonly startScrollTop: number
      readonly targetScrollTop: number
      readonly startHeight: number
      rafId: number
      readonly deadline: number
      readonly stopListening: () => void
    }

const findScrollContainer = (el: HTMLElement): HTMLElement | null => {
  const marked = el.closest<HTMLElement>('[data-message-scroll]')
  if (marked) {
    return marked
  }
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll') {
      return node
    }
  }
  return null
}

const readScrollPaddingBottom = (scrollEl: HTMLElement): number => {
  const parsed = Number.parseFloat(getComputedStyle(scrollEl).scrollPaddingBottom)
  return Number.isFinite(parsed) ? parsed : 0
}

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || Boolean(target.closest('input, textarea, select')))

const isVerticalScrollKey = (event: KeyboardEvent): boolean =>
  event.key === 'PageUp' ||
  event.key === 'PageDown' ||
  event.key === 'ArrowUp' ||
  event.key === 'ArrowDown' ||
  event.key === 'Home' ||
  event.key === 'End' ||
  event.key === ' '

/** Fires `onManualScroll` on explicit user scroll input without firing on button clicks. */
const listenForManualScroll = (scrollEl: HTMLElement, onManualScroll: () => void): (() => void) => {
  const onWheel = (event: WheelEvent) => {
    if (event.deltaY !== 0 && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
      onManualScroll()
    }
  }
  const onTouchMove = () => {
    onManualScroll()
  }
  const onPointerDown = (event: PointerEvent) => {
    if (event.target !== scrollEl || scrollEl.offsetWidth <= scrollEl.clientWidth) {
      return
    }
    const rect = scrollEl.getBoundingClientRect()
    if (event.clientX >= rect.left + scrollEl.clientWidth) {
      onManualScroll()
    }
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) {
      return
    }
    if (isVerticalScrollKey(event)) {
      onManualScroll()
    }
  }
  scrollEl.addEventListener('wheel', onWheel, { passive: true })
  scrollEl.addEventListener('touchmove', onTouchMove, { passive: true })
  scrollEl.addEventListener('pointerdown', onPointerDown, { passive: true })
  scrollEl.addEventListener('keydown', onKeyDown, { passive: true })
  return () => {
    scrollEl.removeEventListener('wheel', onWheel)
    scrollEl.removeEventListener('touchmove', onTouchMove)
    scrollEl.removeEventListener('pointerdown', onPointerDown)
    scrollEl.removeEventListener('keydown', onKeyDown)
  }
}

export type DisclosureScrollController = {
  /** Tracks an opening disclosure so content that would pass under the composer scrolls up into view. */
  readonly beginExpand: (area: HTMLElement | null) => void
  /** Reverses any expand-driven scroll smoothly in lockstep with a closing disclosure. */
  readonly beginCollapse: (area: HTMLElement | null) => void
  /** Finishes an active expand/collapse tracking run and re-syncs auto-follow. */
  readonly settle: () => void
  /** Cancels any active animation frame and listeners. */
  readonly dispose: () => void
}

/**
 * Coordinates inline activity expand/collapse with the message list scroller:
 * - Expanding near the bottom smoothly scrolls just enough to keep the opened activity above the
 *   composer without pushing its own toggle button off the top of the viewport.
 * - Expanding higher up in the viewport where it already fits leaves `scrollTop` untouched.
 * - Collapsing smoothly returns to the pre-expand scroll position in lockstep with the height
 *   collapse (unless the reader manually scrolled away in the meantime) and re-syncs auto-follow.
 */
export const createDisclosureScroll = (
  getFollow: () => ScrollFollow
): DisclosureScrollController => {
  let state: TrackState = { kind: 'idle', anchor: null }

  const stopActive = () => {
    if (state.kind === 'idle') {
      return
    }
    cancelAnimationFrame(state.rafId)
    state.stopListening()
  }

  const abortToIdle = () => {
    stopActive()
    state = { kind: 'idle', anchor: null }
  }

  const applyExpandStep = (active: Extract<TrackState, { kind: 'expanding' }>) => {
    const scrollRect = active.scrollEl.getBoundingClientRect()
    const areaRect = active.area.getBoundingClientRect()
    const visibleTop = scrollRect.top + TOP_CLEARANCE_PX
    const visibleBottom =
      scrollRect.bottom - readScrollPaddingBottom(active.scrollEl) - BOTTOM_CLEARANCE_PX
    const overflow = areaRect.bottom - visibleBottom
    if (overflow <= SCROLL_EPSILON_PX) {
      return
    }
    const headroom = Math.max(0, areaRect.top - visibleTop)
    const delta = Math.min(overflow, headroom)
    if (delta <= SCROLL_EPSILON_PX) {
      return
    }
    const before = active.scrollEl.scrollTop
    active.scrollEl.scrollTop = before + delta
    const applied = active.scrollEl.scrollTop - before
    if (applied > 0) {
      active.appliedDelta += applied
      getFollow().stop()
    }
  }

  const applyCollapseStep = (active: Extract<TrackState, { kind: 'collapsing' }>) => {
    const currentHeight = active.area.getBoundingClientRect().height
    const totalShrunk = Math.max(0, active.startHeight - currentHeight)
    const desired = Math.max(active.targetScrollTop, active.startScrollTop - totalShrunk)
    if (active.scrollEl.scrollTop > desired + SCROLL_EPSILON_PX) {
      active.scrollEl.scrollTop = desired
      getFollow().stop()
    }
  }

  const settle = () => {
    if (state.kind === 'expanding') {
      const active = state
      applyExpandStep(active)
      stopActive()
      const anchor: ExpandAnchor | null =
        active.appliedDelta > SCROLL_EPSILON_PX
          ? {
              beforeScrollTop: active.beforeScrollTop,
              appliedDelta: active.appliedDelta,
              expectedScrollTop: active.scrollEl.scrollTop,
            }
          : null
      state = { kind: 'idle', anchor }
      getFollow().sync()
      return
    }
    if (state.kind === 'collapsing') {
      const active = state
      applyCollapseStep(active)
      stopActive()
      state = { kind: 'idle', anchor: null }
      getFollow().sync()
      return
    }
    getFollow().sync()
  }

  const beginExpand = (area: HTMLElement | null) => {
    const scrollEl = area ? findScrollContainer(area) : null
    if (!area || !scrollEl) {
      abortToIdle()
      getFollow().stop()
      return
    }

    const beforeScrollTop = state.kind === 'collapsing' ? state.targetScrollTop : scrollEl.scrollTop
    const appliedDelta =
      state.kind === 'collapsing' ? Math.max(0, scrollEl.scrollTop - state.targetScrollTop) : 0
    stopActive()
    getFollow().stop()

    const stopListening = listenForManualScroll(scrollEl, abortToIdle)
    const active: Extract<TrackState, { kind: 'expanding' }> = {
      kind: 'expanding',
      scrollEl,
      area,
      beforeScrollTop,
      appliedDelta,
      rafId: 0,
      deadline: performance.now() + MAX_TRACK_MS,
      stopListening,
    }
    state = active

    const tick = (now: number) => {
      if (state !== active) {
        return
      }
      applyExpandStep(active)
      if (now >= active.deadline) {
        settle()
        return
      }
      active.rafId = requestAnimationFrame(tick)
    }
    active.rafId = requestAnimationFrame(tick)
  }

  const beginCollapse = (area: HTMLElement | null) => {
    const scrollEl = area ? findScrollContainer(area) : null
    if (!area || !scrollEl) {
      abortToIdle()
      return
    }

    let targetScrollTop: number | null = null
    if (state.kind === 'expanding') {
      if (scrollEl.scrollTop - state.beforeScrollTop > SCROLL_EPSILON_PX) {
        targetScrollTop = state.beforeScrollTop
      }
    } else if (state.kind === 'idle' && state.anchor) {
      const undisturbed =
        Math.abs(scrollEl.scrollTop - state.anchor.expectedScrollTop) <= UNDISTURBED_TOLERANCE_PX
      if (undisturbed && scrollEl.scrollTop - state.anchor.beforeScrollTop > SCROLL_EPSILON_PX) {
        targetScrollTop = state.anchor.beforeScrollTop
      }
    }
    stopActive()

    if (targetScrollTop === null) {
      state = { kind: 'idle', anchor: null }
      return
    }

    const startScrollTop = scrollEl.scrollTop
    const startHeight = area.getBoundingClientRect().height
    getFollow().stop()
    const stopListening = listenForManualScroll(scrollEl, abortToIdle)
    const active: Extract<TrackState, { kind: 'collapsing' }> = {
      kind: 'collapsing',
      scrollEl,
      area,
      startScrollTop,
      targetScrollTop,
      startHeight,
      rafId: 0,
      deadline: performance.now() + MAX_TRACK_MS,
      stopListening,
    }
    state = active

    const tick = (now: number) => {
      if (state !== active) {
        return
      }
      applyCollapseStep(active)
      if (now >= active.deadline) {
        settle()
        return
      }
      active.rafId = requestAnimationFrame(tick)
    }
    active.rafId = requestAnimationFrame(tick)
  }

  return {
    beginExpand,
    beginCollapse,
    settle,
    dispose: abortToIdle,
  }
}
