export type ScrollMetrics = {
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

export type AutoFollowScrollState = {
  readonly following: boolean
  readonly lastScrollTop: number
  readonly upwardIntentUntil: number
}

/** Distance from the bottom within which downward scrolling re-engages auto-follow. */
export const AUTO_FOLLOW_REATTACH_PX = 16
/** Cooldown after explicit upward input (wheel/touch/key) during which re-attach is suppressed. */
export const AUTO_FOLLOW_UPWARD_COOLDOWN_MS = 350

const UPWARD_DELTA_PX = 1
const UPWARD_MIN_DISTANCE_PX = 2
const BOTTOM_SNAP_EPSILON_PX = 0.5
const TOUCH_DIRECTION_THRESHOLD_PX = 2

export const createAutoFollowScrollState = (initialFollowing = true): AutoFollowScrollState => ({
  following: initialFollowing,
  lastScrollTop: 0,
  upwardIntentUntil: 0,
})

/** User initiated an explicit upward scroll (trackpad/mouse wheel up, upward touch drag, key). */
export const onAutoFollowUpwardIntent = (
  state: AutoFollowScrollState,
  nowMs: number
): AutoFollowScrollState => ({
  ...state,
  following: false,
  upwardIntentUntil: Math.max(state.upwardIntentUntil, nowMs + AUTO_FOLLOW_UPWARD_COOLDOWN_MS),
})

/** User initiated an explicit downward scroll, clearing any lingering upward-intent cooldown. */
export const onAutoFollowDownwardIntent = (
  state: AutoFollowScrollState
): AutoFollowScrollState => ({
  ...state,
  upwardIntentUntil: 0,
})

/** Explicit pause (e.g., jumping to an earlier turn or expanding an in-place disclosure). */
export const pauseAutoFollow = (
  state: AutoFollowScrollState,
  currentScrollTop: number
): AutoFollowScrollState => ({
  ...state,
  following: false,
  lastScrollTop: currentScrollTop,
  upwardIntentUntil: 0,
})

/** Explicit reset (e.g., switching conversations or appending a brand-new message). */
export const resetAutoFollow = (
  following: boolean,
  currentScrollTop: number
): AutoFollowScrollState => ({
  following,
  lastScrollTop: currentScrollTop,
  upwardIntentUntil: 0,
})

/**
 * Re-derives following from the current scroll metrics (e.g. after gliding to the bottom or
 * completing a height transition), without overriding active upward user input.
 */
export const syncAutoFollow = (
  state: AutoFollowScrollState,
  metrics: ScrollMetrics,
  nowMs: number,
  reattachPx = AUTO_FOLLOW_REATTACH_PX
): AutoFollowScrollState => {
  const maxScroll = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  const distance = maxScroll - metrics.scrollTop
  const blocked = nowMs < state.upwardIntentUntil
  return {
    following: !blocked && distance <= reattachPx,
    lastScrollTop: metrics.scrollTop,
    upwardIntentUntil: blocked ? state.upwardIntentUntil : 0,
  }
}

/** Records a programmatic scroll-to-bottom write so the ensuing scroll event is not misread. */
export const recordProgrammaticFollow = (
  state: AutoFollowScrollState,
  appliedScrollTop: number
): AutoFollowScrollState => ({
  ...state,
  lastScrollTop: appliedScrollTop,
})

/**
 * Pure transition for a native `scroll` event on a bottom-following container:
 * - Any upward scroll strictly above the bottom disengages IMMEDIATELY, even inside `reattachPx`.
 * - Bottom rubber-band bounce-back (`distance < 2`) and Retina subpixel clamps never disengage.
 * - Re-engaging requires intentional downward motion (`delta > 0`) landing inside `reattachPx`
 *   outside any active upward-intent cooldown.
 */
export const onAutoFollowScrollEvent = (
  state: AutoFollowScrollState,
  metrics: ScrollMetrics,
  nowMs: number,
  reattachPx = AUTO_FOLLOW_REATTACH_PX
): AutoFollowScrollState => {
  const maxScroll = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  const distance = maxScroll - metrics.scrollTop
  const delta = metrics.scrollTop - state.lastScrollTop

  if (delta <= -UPWARD_DELTA_PX && distance >= UPWARD_MIN_DISTANCE_PX) {
    return {
      following: false,
      lastScrollTop: metrics.scrollTop,
      upwardIntentUntil: state.upwardIntentUntil,
    }
  }

  if (!state.following) {
    const canReattach = nowMs >= state.upwardIntentUntil && delta > 0 && distance <= reattachPx
    return {
      following: canReattach,
      lastScrollTop: metrics.scrollTop,
      upwardIntentUntil: state.upwardIntentUntil,
    }
  }

  return {
    following: true,
    lastScrollTop: metrics.scrollTop,
    upwardIntentUntil: state.upwardIntentUntil,
  }
}

export type AutoFollowScrollOptions = {
  readonly initialFollowing?: boolean
  readonly reattachPx?: number
  readonly onFollowingChange?: (following: boolean) => void
}

export type AutoFollowScroll = {
  readonly isFollowing: () => boolean
  /** Pins `el` to the bottom only when currently following; returns whether it was following. */
  readonly followToBottom: () => boolean
  readonly pause: () => void
  readonly sync: () => void
  readonly reset: (following: boolean) => void
  readonly restoreScrollTop: () => void
  readonly dispose: () => void
}

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || Boolean(target.closest('input, textarea, select')))

const isUpwardScrollKey = (event: KeyboardEvent): boolean =>
  event.key === 'PageUp' ||
  event.key === 'ArrowUp' ||
  event.key === 'Home' ||
  (event.key === ' ' && event.shiftKey)

const isDownwardScrollKey = (event: KeyboardEvent): boolean =>
  event.key === 'PageDown' ||
  event.key === 'ArrowDown' ||
  event.key === 'End' ||
  (event.key === ' ' && !event.shiftKey)

/**
 * Binds direction-aware bottom auto-follow to a scroll container so streaming/live growth never
 * fights upward trackpad, touch, scrollbar, or keyboard scrolling.
 */
export const createAutoFollowScroll = (
  el: HTMLElement,
  options: AutoFollowScrollOptions = {}
): AutoFollowScroll => {
  const reattachPx = options.reattachPx ?? AUTO_FOLLOW_REATTACH_PX
  let state = createAutoFollowScrollState(options.initialFollowing ?? true)
  let scrollbarDragActive = false
  let lastTouchY: number | null = null

  const metricsOf = (): ScrollMetrics => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  })

  const commit = (next: AutoFollowScrollState) => {
    const changed = next.following !== state.following
    state = next
    if (changed) {
      options.onFollowingChange?.(state.following)
    }
  }

  const onWheel = (event: WheelEvent) => {
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX) || event.deltaY === 0) {
      return
    }
    if (event.deltaY < 0) {
      commit(onAutoFollowUpwardIntent(state, performance.now()))
    } else {
      commit(onAutoFollowDownwardIntent(state))
    }
  }

  const onTouchStart = (event: TouchEvent) => {
    lastTouchY = event.touches[0]?.clientY ?? null
  }

  const onTouchMove = (event: TouchEvent) => {
    const nextY = event.touches[0]?.clientY
    if (nextY === undefined) {
      return
    }
    if (lastTouchY !== null) {
      const dy = nextY - lastTouchY
      if (dy > TOUCH_DIRECTION_THRESHOLD_PX) {
        commit(onAutoFollowUpwardIntent(state, performance.now()))
      } else if (dy < -TOUCH_DIRECTION_THRESHOLD_PX) {
        commit(onAutoFollowDownwardIntent(state))
      }
    }
    lastTouchY = nextY
  }

  const onTouchEnd = () => {
    lastTouchY = null
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.target !== el || el.offsetWidth <= el.clientWidth) {
      return
    }
    const rect = el.getBoundingClientRect()
    if (event.clientX >= rect.left + el.clientWidth) {
      scrollbarDragActive = true
    }
  }

  const onPointerEnd = () => {
    scrollbarDragActive = false
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) {
      return
    }
    if (isUpwardScrollKey(event)) {
      commit(onAutoFollowUpwardIntent(state, performance.now()))
    } else if (isDownwardScrollKey(event)) {
      commit(onAutoFollowDownwardIntent(state))
    }
  }

  const onScroll = () => {
    commit(onAutoFollowScrollEvent(state, metricsOf(), performance.now(), reattachPx))
  }

  el.addEventListener('wheel', onWheel, { passive: true })
  el.addEventListener('touchstart', onTouchStart, { passive: true })
  el.addEventListener('touchmove', onTouchMove, { passive: true })
  el.addEventListener('touchend', onTouchEnd, { passive: true })
  el.addEventListener('touchcancel', onTouchEnd, { passive: true })
  el.addEventListener('pointerdown', onPointerDown, { passive: true })
  el.addEventListener('keydown', onKeyDown, { passive: true })
  el.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('pointerup', onPointerEnd, { passive: true })
  window.addEventListener('pointercancel', onPointerEnd, { passive: true })

  return {
    isFollowing: () => state.following,
    followToBottom: () => {
      if (!state.following || scrollbarDragActive) {
        return false
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      if (Math.abs(el.scrollTop - maxScroll) > BOTTOM_SNAP_EPSILON_PX) {
        el.scrollTop = maxScroll
      }
      state = recordProgrammaticFollow(state, el.scrollTop)
      return true
    },
    pause: () => {
      commit(pauseAutoFollow(state, el.scrollTop))
    },
    sync: () => {
      commit(syncAutoFollow(state, metricsOf(), performance.now(), reattachPx))
    },
    reset: (following: boolean) => {
      commit(resetAutoFollow(following, el.scrollTop))
    },
    restoreScrollTop: () => {
      el.scrollTop = state.lastScrollTop
    },
    dispose: () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchEnd)
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('keydown', onKeyDown)
      el.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
    },
  }
}
