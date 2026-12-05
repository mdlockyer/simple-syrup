import { useLayoutEffect, useRef, type RefObject } from 'react'

export const MOTION_FLIGHT_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const MOTION_FADE_EASE = 'cubic-bezier(0.2, 0, 0, 1)'

export type ElementBox = {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Returns true when the user or OS requests reduced motion. */
export const prefersReducedMotion = (
  win: Window | undefined = typeof window === 'undefined' ? undefined : window
): boolean => Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

/**
 * Reads a motion token (`--ui-duration-*`, `--ui-ease-*`) as resolved on an element, so script
 * animations follow the same scale, and the reduced-motion overrides, as CSS transitions.
 */
export const readMotionToken = (el: Element, name: string): string =>
  getComputedStyle(el).getPropertyValue(name).trim()

export const readDurationMs = (el: Element, name: string): number => {
  const value = readMotionToken(el, name)
  const amount = Number.parseFloat(value)
  if (Number.isNaN(amount)) {
    throw new Error(`Motion token ${name} is not a duration: "${value}"`)
  }
  return value.endsWith('ms') ? amount : amount * 1000
}

const CUBIC_BEZIER_RE =
  /^cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)$/

/**
 * For a `cubic-bezier()` easing, returns the fraction of the duration at which the eased
 * progress first reaches `progress` (0–1). Assumes y1 and y2 lie in [0, 1], so the curve is
 * monotonic.
 */
export const timeAtProgress = (easing: string, progress: number): number => {
  const match = CUBIC_BEZIER_RE.exec(easing)
  if (!match) {
    throw new Error(`Expected a cubic-bezier() easing, got "${easing}"`)
  }
  const [x1, y1, x2, y2] = match.slice(1).map(Number)
  const bezier = (t: number, p1: number, p2: number) =>
    3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3
  const target = Math.min(1, Math.max(0, progress))
  let low = 0
  let high = 1
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2
    if (bezier(mid, y1, y2) < target) {
      low = mid
    } else {
      high = mid
    }
  }
  return bezier((low + high) / 2, x1, x2)
}

/** An element's bounding box in the coordinate space of `root`. */
export const boxOf = (el: Element, root: HTMLElement): ElementBox => {
  const r = el.getBoundingClientRect()
  const s = root.getBoundingClientRect()
  return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height }
}

/** Fades an element in with a short upward settle. */
export const fadeIn = (el: HTMLElement, delay: number, duration = 360, rise = 8) => {
  for (const animation of el.getAnimations()) {
    animation.cancel()
  }
  el.animate(
    [
      { opacity: 0, transform: `translateY(${rise}px)` },
      { opacity: 1, transform: 'none' },
    ],
    { duration, delay, easing: MOTION_FADE_EASE, fill: 'both' }
  )
}

/** Fades an element out in place. */
export const fadeOut = (el: HTMLElement, duration = 180) => {
  for (const animation of el.getAnimations()) {
    animation.cancel()
  }
  el.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration,
    easing: MOTION_FADE_EASE,
    fill: 'both',
  })
}

/** Plays a short 4px entrance on `ref`'s first child whenever `key` changes after first paint. */
export const useEnterOnChange = (ref: RefObject<HTMLElement>, key: string) => {
  const previous = useRef<string | null>(null)
  useLayoutEffect(() => {
    const before = previous.current
    previous.current = key
    const content = ref.current?.firstElementChild
    if (before === null || before === key || !content || prefersReducedMotion()) {
      return
    }
    content.animate(
      [
        { opacity: 0, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 180, easing: MOTION_FADE_EASE }
    )
  }, [ref, key])
}
