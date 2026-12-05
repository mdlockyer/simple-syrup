/**
 * Flights between the first-run screen and the provider grid. Every flight is a temporary copy
 * in the flight layer moving from where something is to where it will be; the real elements wait
 * hidden in their new places and take over when the copies land, so the layout never animates.
 */

export const FLIGHT_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const FADE_EASE = 'cubic-bezier(0.2, 0, 0, 1)'
export const FLIGHT_MS = 720
export const FLIGHT_STAGGER_MS = 24

export type Box = { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

export const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** An element's box relative to `root`. */
export const boxOf = (el: Element, root: HTMLElement): Box => {
  const r = el.getBoundingClientRect()
  const s = root.getBoundingClientRect()
  return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height }
}

const placeBox = (b: Box) => ({
  left: `${b.x}px`,
  top: `${b.y}px`,
  width: `${b.w}px`,
  height: `${b.h}px`,
})

/**
 * A provider mark flying from one box to another. With no start box it rises a little into
 * place instead; with `fadeOut` it fades as it goes. Muted marks use the rail's grey.
 */
export const flyLogo = (
  layer: HTMLElement,
  svg: SVGElement,
  from: Box | null,
  to: Box,
  {
    delay = 0,
    duration = FLIGHT_MS,
    mutedFrom = true,
    mutedTo = false,
    fadeOut = false,
    className,
    mutedClassName,
  }: {
    readonly delay?: number
    readonly duration?: number
    readonly mutedFrom?: boolean
    readonly mutedTo?: boolean
    readonly fadeOut?: boolean
    readonly className: string
    readonly mutedClassName: string
  }
): HTMLElement => {
  const el = document.createElement('div')
  el.className = className
  if (mutedFrom) {
    el.classList.add(mutedClassName)
  }
  el.append(svg.cloneNode(true))
  Object.assign(el.style, placeBox(to))
  layer.append(el)
  const start = from ?? { x: to.x + to.w * 0.1, y: to.y + 14, w: to.w * 0.8, h: to.h * 0.8 }
  const dx = start.x + start.w / 2 - (to.x + to.w / 2)
  const dy = start.y + start.h / 2 - (to.y + to.h / 2)
  const k = to.w > 0 ? start.w / to.w : 1
  el.animate(
    [
      {
        transform: `translate(${dx}px, ${dy}px) scale(${k})`,
        opacity: from ? (mutedFrom ? 0.6 : 1) : 0,
      },
      { transform: 'none', opacity: fadeOut ? 0 : mutedTo ? 0.6 : 1 },
    ],
    { duration, delay, easing: FLIGHT_EASE, fill: 'both' }
  )
  if (mutedFrom !== mutedTo) {
    window.setTimeout(() => el.classList.toggle(mutedClassName, mutedTo), delay + duration * 0.15)
  }
  return el
}

/**
 * The key flying between the field and the chip. Drawn like both (same surface, glow and
 * password dots), it grows or folds away the chip's back arrow on the way.
 */
export const flyKey = (
  layer: HTMLElement,
  key: string,
  backIcon: Element | null,
  from: Box,
  to: Box,
  {
    toChip,
    duration,
    className,
    backClassName,
    cursorClassName,
    fieldInset,
    chipInset,
  }: {
    readonly toChip: boolean
    readonly duration: number
    readonly className: string
    readonly backClassName: string
    /** An empty key flies as the mark's cursor alone. */
    readonly cursorClassName: string
    readonly fieldInset: string
    readonly chipInset: string
  }
): HTMLElement => {
  const el = document.createElement('div')
  el.className = className
  const back = document.createElement('span')
  back.className = backClassName
  if (backIcon) {
    back.append(backIcon.cloneNode(true))
  }
  const input = document.createElement('input')
  input.type = 'password'
  input.tabIndex = -1
  input.readOnly = true
  input.value = key
  if (key) {
    el.append(back, input)
  } else {
    const cursor = document.createElement('span')
    cursor.className = cursorClassName
    el.append(back, cursor)
  }
  layer.append(el)
  const timing = { duration, easing: FLIGHT_EASE, fill: 'both' as const }
  el.animate([placeBox(from), placeBox(to)], timing)
  const field = { paddingInlineStart: fieldInset }
  const chip = { paddingInlineStart: chipInset }
  el.animate(toChip ? [field, chip] : [chip, field], timing)
  const shown = { width: '16px', marginInlineEnd: '8px', opacity: 1 }
  const folded = { width: '0px', marginInlineEnd: '0px', opacity: 0 }
  back.animate(toChip ? [folded, shown] : [shown, folded], timing)
  return el
}

export const fadeIn = (el: HTMLElement, delay: number, duration = 360, rise = 8) => {
  for (const animation of el.getAnimations()) {
    animation.cancel()
  }
  el.animate(
    [
      { opacity: 0, transform: `translateY(${rise}px)` },
      { opacity: 1, transform: 'none' },
    ],
    { duration, delay, easing: FADE_EASE, fill: 'both' }
  )
}

export const fadeOut = (el: HTMLElement, duration = 180) => {
  for (const animation of el.getAnimations()) {
    animation.cancel()
  }
  el.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: FADE_EASE, fill: 'both' })
}
