/**
 * The provider logo rail along the bottom of the first-run screen, and the presented mark.
 *
 * Every provider's mark drifts slowly left. When the key names a provider, the rail takes the
 * shorter way to the nearest copy of that mark and eases to a stop with it in the middle. A
 * quarter of the way in, while the rail is still moving, the other marks drop away and a copy of
 * the chosen mark rises out of the rail to the size of the Simple Syrup mark, and the provider's
 * name rises into place under it as the mark arrives. Mark and name sit together, centred between
 * the line under the form and the bottom of the window. Clear the key and the name sinks away
 * while the drift resumes and the mark flies back down into its moving spot.
 *
 * Imperative by design: one rAF loop moves the track and steers returning marks frame by frame.
 * React renders the rail once; this engine only touches data attributes, inline transforms and
 * the copies it creates in the present layer.
 */

import {
  boxOf,
  prefersReducedMotion as reducedMotion,
  type ElementBox as Box,
} from '@simple-syrup/lib-ui'

const RAIL_SPEED = 24 // px per second
const DRIFT_SETTLE_S = 0.7
const LIFT_AT = 0.25
const FLIGHT_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
const PRESENT_RISE_MS = 620
const PRESENT_GROW_MS = 680
const RETURN_MS = 460
const MIN_PRESENT_SIZE = 32
const PRESENT_CLEARANCE = 32
/** Space between the mark's ink and its name. */
const NAME_GAP = 12
/** The name starts rising while the mark is still on its way, so both arrive together. */
const NAME_DELAY_MS = 260
const NAME_RISE_MS = 480
const NAME_EXIT_MS = 180
const NAME_EASE = 'cubic-bezier(0.23, 1, 0.32, 1)'
/** How far the edit badge's centre sits out from the top-right corner of the mark's ink. */
const BADGE_OUT = 4

/** Smooth start and smooth landing, so the glide has no visible seam at either end. */
const easeInOutCubic = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2)

export type RailSource = {
  readonly box: Box
  /** The rail copy, or null for the presented mark. */
  readonly el: HTMLElement | null
  readonly svg: SVGElement | null
  readonly muted: boolean
}

export type LogoRail = {
  /** The provider the key names, or null to drift. */
  readonly setFocus: (providerId: string | null) => void
  /** Where each mark is on screen now: the presented mark, else the rail copy nearest the middle. */
  readonly sources: () => Readonly<Record<string, RailSource>>
  /** Back to plain drifting: nothing chosen, presented or dropped. */
  readonly release: () => void
  /**
   * Sets up as if the rail had presented `id` itself: the presented mark waits hidden for a copy
   * landing in `landMs`, and the name rises in as it lands.
   */
  readonly adopt: (id: string, svg: SVGElement, landMs: number) => HTMLElement
  /** Holds the rail still for `ms` while marks fly home into it. */
  readonly hold: (ms: number) => void
  readonly dispose: () => void
}

type Glide = { from: number; to: number; t0: number; dur: number }
type Presented = { host: HTMLElement; name: HTMLElement; from: HTMLElement }
type Geometry = { left: number; top: number; size: number; nameTop: number }
type Returning = {
  host: HTMLElement
  from: HTMLElement
  t0: number
  dur: number
  tx: number
  ty: number
  s0: number
  o0: number
}

export const createLogoRail = ({
  root,
  strip,
  track,
  presentLayer,
  ids,
  presentClass,
  presentInClass,
  nameClass,
  nameOf,
  hit,
  anchorBottom,
  markSize,
}: {
  readonly root: HTMLElement
  readonly strip: HTMLElement
  readonly track: HTMLElement
  readonly presentLayer: HTMLElement
  readonly ids: readonly string[]
  readonly presentClass: string
  readonly presentInClass: string
  readonly nameClass: string
  /** The provider's display name, shown under the presented mark. */
  readonly nameOf: (id: string) => string
  /**
   * The "Change provider" badge. The rail pins it to the top-right corner of the presented
   * mark's ink, marks it `data-active` while something is presented, and sets `--badge-delay` so
   * it appears as the mark lands.
   */
  readonly hit: HTMLElement
  /** Bottom of the line under the form, in px from the root's top; null holds the mark. */
  readonly anchorBottom: () => number | null
  readonly markSize: () => number
}): LogoRail => {
  let x = 0
  let v = RAIL_SPEED
  let focusId: string | null = null
  let glide: Glide | null = null
  let chosen: HTMLElement | null = null
  let presented: Presented | null = null
  let returning: Returning[] = []
  let resumeAt = 0
  let raf = 0
  let last = 0

  const logos = () => track.children as HTMLCollectionOf<HTMLElement>
  const setWidth = () => {
    const all = logos()
    const first = all[0]
    const nextSet = all[ids.length]
    return first && nextSet ? nextSet.offsetLeft - first.offsetLeft : 0
  }
  const centreOf = (el: HTMLElement) => el.offsetLeft + el.offsetWidth / 2

  /** Each mark's transition delay by its distance from a point, nearest first. */
  const stagger = (fromX: number, slot: number) => {
    for (const el of logos()) {
      el.style.transitionDelay = `${Math.min(210, Math.round((Math.abs(centreOf(el) - fromX) / slot) * 30))}ms`
    }
  }

  /**
   * Where the presented mark and its name rest: centred as one group between the bottom of the
   * line's text and the bottom of the root, measured by the mark's own ink rather than its square
   * artboard, since most marks sit a little off-centre in their viewBox. Whole pixels, so nothing
   * snaps when the animation ends.
   */
  const geometry = (host: HTMLElement, name: HTMLElement): Geometry | null => {
    const anchor = anchorBottom()
    if (anchor === null) {
      return null
    }
    const space = root.clientHeight - anchor
    const nameHeight = name.offsetHeight || 20
    const size = Math.max(
      MIN_PRESENT_SIZE,
      Math.min(markSize(), space - PRESENT_CLEARANCE - NAME_GAP - nameHeight)
    )
    const svg = host.querySelector('svg')
    if (svg && host.dataset.inkFx === undefined) {
      const vb = svg.viewBox.baseVal
      let x1 = Infinity
      let y1 = Infinity
      let x2 = -Infinity
      let y2 = -Infinity
      for (const shape of svg.querySelectorAll('path')) {
        const b = shape.getBBox()
        // Paths drawn with their own transform (OpenRouter's is scaled) report untransformed boxes.
        const m = shape.transform.baseVal.consolidate()?.matrix
        const sx = m ? m.a : 1
        const sy = m ? m.d : 1
        const ox = m ? m.e : 0
        const oy = m ? m.f : 0
        x1 = Math.min(x1, b.x * sx + ox)
        y1 = Math.min(y1, b.y * sy + oy)
        x2 = Math.max(x2, (b.x + b.width) * sx + ox)
        y2 = Math.max(y2, (b.y + b.height) * sy + oy)
      }
      const known = Number.isFinite(x1) && vb.width > 0 && vb.height > 0
      host.dataset.inkFx = known ? String(((x1 + x2) / 2 - (vb.x + vb.width / 2)) / vb.width) : '0'
      host.dataset.inkTop = known ? String((y1 - vb.y) / vb.height) : '0'
      host.dataset.inkRight = known ? String((x2 - vb.x) / vb.width) : '1'
      host.dataset.inkBottom = known ? String((y2 - vb.y) / vb.height) : '1'
    }
    const fx = Number(host.dataset.inkFx ?? 0)
    const inkTop = Number(host.dataset.inkTop ?? 0)
    const inkBottom = Number(host.dataset.inkBottom ?? 1)
    const inkHeight = (inkBottom - inkTop) * size
    const groupTop = anchor + (space - (inkHeight + NAME_GAP + nameHeight)) / 2
    return {
      left: Math.round(root.clientWidth / 2 - size / 2 - fx * size),
      top: Math.round(groupTop - inkTop * size),
      size,
      nameTop: Math.round(groupTop + inkHeight + NAME_GAP),
    }
  }

  const fallbackGeometry = (): Geometry => {
    const size = markSize()
    const top = Math.round(root.clientHeight / 2)
    return {
      left: Math.round(root.clientWidth / 2 - size / 2),
      top,
      size,
      nameTop: top + size + NAME_GAP,
    }
  }

  const place = (host: HTMLElement, name: HTMLElement, geo: Geometry) => {
    Object.assign(host.style, {
      left: `${geo.left}px`,
      top: `${geo.top}px`,
      width: `${geo.size}px`,
      height: `${geo.size}px`,
    })
    name.style.top = `${geo.nameTop}px`
    // The badge sits on the top-right corner of the mark's ink, a little outside it.
    const inkTop = Number(host.dataset.inkTop ?? 0)
    const inkRight = Number(host.dataset.inkRight ?? 1)
    const half = hit.offsetWidth / 2 || 12
    Object.assign(hit.style, {
      left: `${Math.round(geo.left + inkRight * geo.size + BADGE_OUT - half)}px`,
      top: `${Math.round(geo.top + inkTop * geo.size - BADGE_OUT - half)}px`,
    })
  }

  /**
   * Shows the badge once the mark has had `delay` ms to arrive. The delay is for this entrance
   * only: afterwards the badge hides and returns at once as checks start and stop.
   */
  let badgeTimer: ReturnType<typeof setTimeout> | null = null
  const showHit = (delay: number) => {
    if (badgeTimer !== null) {
      clearTimeout(badgeTimer)
    }
    hit.style.setProperty('--badge-delay', `${Math.round(delay)}ms`)
    hit.dataset.active = ''
    badgeTimer = setTimeout(() => {
      badgeTimer = null
      hit.style.setProperty('--badge-delay', '0ms')
    }, delay + 50)
  }

  const clearHit = () => {
    delete hit.dataset.active
  }

  /**
   * The name rises into view from just below its own line, as if from behind the mark's shelf.
   * Only transform and opacity move; reduced motion keeps the fade alone.
   */
  const revealName = (name: HTMLElement, delay: number) => {
    const text = name.firstElementChild
    if (!text) {
      return
    }
    if (reducedMotion()) {
      text.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease' })
      return
    }
    text.animate(
      [
        { transform: 'translateY(100%)', opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: NAME_RISE_MS, delay, easing: NAME_EASE, fill: 'backwards' }
    )
  }

  /** Sinks the name back below its line from wherever it is, even mid-rise, then removes it. */
  const hideName = (name: HTMLElement) => {
    const text = name.firstElementChild
    if (!text || !name.isConnected) {
      name.remove()
      return
    }
    const cs = getComputedStyle(text)
    const from = { transform: cs.transform === 'none' ? 'none' : cs.transform, opacity: cs.opacity }
    for (const animation of text.getAnimations()) {
      animation.cancel()
    }
    const to = reducedMotion()
      ? { transform: from.transform, opacity: '0' }
      : { transform: 'translateY(100%)', opacity: '0' }
    const exit = text.animate([from, to], {
      duration: NAME_EXIT_MS,
      easing: NAME_EASE,
      fill: 'forwards',
    })
    exit.onfinish = () => name.remove()
  }

  const makeHost = (svg: SVGElement, id: string) => {
    const host = document.createElement('div')
    host.className = presentClass
    host.setAttribute('aria-hidden', 'true')
    host.append(svg.cloneNode(true))
    const name = document.createElement('div')
    name.className = nameClass
    name.setAttribute('aria-hidden', 'true')
    const text = document.createElement('span')
    text.textContent = nameOf(id)
    name.append(text)
    presentLayer.append(host, name)
    return { host, name }
  }

  /** A copy lifts out of the chosen mark's exact spot and flies to the presented spot. */
  const present = (el: HTMLElement) => {
    const svg = el.querySelector('svg')
    if (!svg) {
      return
    }
    const { host, name } = makeHost(svg, el.dataset.id ?? '')
    const geo = geometry(host, name) ?? fallbackGeometry()
    place(host, name, geo)
    const rootBox = root.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    const dx = er.left + er.width / 2 - rootBox.left - (geo.left + geo.size / 2)
    const dy = er.top + er.height / 2 - rootBox.top - (geo.top + geo.size / 2)
    const k = er.width / geo.size
    el.dataset.handed = ''
    presented = { host, name, from: el }
    revealName(name, NAME_DELAY_MS)
    // The badge follows the name, once the mark has all but settled.
    showHit(reducedMotion() ? 0 : PRESENT_RISE_MS - 100)

    // Travel and growth run as two animations. The flight has no overshoot, so the mark lands
    // exactly where it rests; only the growth uses the soft spring, around the mark's own centre.
    const hostSvg = host.querySelector('svg')
    if (reducedMotion()) {
      host.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease' })
    } else {
      const spring =
        getComputedStyle(document.documentElement).getPropertyValue('--ui-ease-spring').trim() ||
        FLIGHT_EASE
      host.animate(
        [
          { transform: `translate(${dx}px, ${dy}px)`, opacity: 0.6 },
          { transform: 'none', opacity: 1 },
        ],
        { duration: PRESENT_RISE_MS, easing: FLIGHT_EASE, fill: 'backwards' }
      )
      hostSvg?.animate([{ transform: `scale(${k})` }, { transform: 'none' }], {
        duration: PRESENT_GROW_MS,
        easing: spring,
        fill: 'backwards',
      })
    }
    requestAnimationFrame(() => host.classList.add(presentInClass))
  }

  /**
   * Sends the presented mark back into its spot in the rail. The rail is already moving again, so
   * the flight is steered each frame toward wherever that spot is now, starting from wherever the
   * mark is now, even mid-flight.
   */
  const dismiss = () => {
    const pr = presented
    if (!pr) {
      return
    }
    presented = null
    const { host, name, from } = pr
    hideName(name)
    clearHit()
    if (!host.isConnected || !from.isConnected) {
      host.remove()
      delete from.dataset.handed
      return
    }
    const svg = host.querySelector('svg')
    const cs = getComputedStyle(host)
    const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform)
    const ss = svg ? getComputedStyle(svg) : null
    const sm = new DOMMatrix(!ss || ss.transform === 'none' ? undefined : ss.transform)
    const o0 = Number(cs.opacity)
    for (const animation of host.getAnimations({ subtree: true })) {
      animation.cancel()
    }
    host.classList.remove(presentInClass)
    returning.push({
      host,
      from,
      t0: performance.now(),
      dur: reducedMotion() ? 1 : RETURN_MS,
      tx: m.e,
      ty: m.f,
      s0: sm.a,
      o0,
    })
  }

  const stepReturns = (now: number) => {
    const rootBox = root.getBoundingClientRect()
    returning = returning.filter((r) => {
      if (!r.host.isConnected || !r.from.isConnected) {
        r.host.remove()
        return false
      }
      const p = Math.min(1, (now - r.t0) / r.dur)
      const e = easeInOutCubic(p)
      const left = Number.parseFloat(r.host.style.left)
      const top = Number.parseFloat(r.host.style.top)
      const size = Number.parseFloat(r.host.style.width)
      const er = r.from.getBoundingClientRect()
      const dx = er.left + er.width / 2 - (rootBox.left + left + size / 2)
      const dy = er.top + er.height / 2 - (rootBox.top + top + size / 2)
      const k = er.width / size
      const tx = r.tx + (dx - r.tx) * e
      const ty = r.ty + (dy - r.ty) * e
      const sc = r.s0 + (k - r.s0) * e
      r.host.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${sc.toFixed(4)})`
      r.host.style.opacity = String(r.o0 + (0.6 - r.o0) * e)
      if (p >= 1) {
        delete r.from.dataset.handed
        r.host.remove()
        return false
      }
      return true
    })
  }

  /** The copy of `id` nearest the middle once the track sits at `to`. */
  const nearestCopy = (id: string, to: number, mid: number): HTMLElement | null => {
    let best: HTMLElement | null = null
    for (const el of logos()) {
      if (el.dataset.id !== id) {
        continue
      }
      if (!best || Math.abs(centreOf(el) + to - mid) < Math.abs(centreOf(best) + to - mid)) {
        best = el
      }
    }
    return best
  }

  /** Where the track must sit to centre `id`, the shorter way from `x`. */
  const targetFor = (id: string, width: number, mid: number): number | null => {
    const first = logos()[ids.indexOf(id)]
    if (!first || width <= 0) {
      return null
    }
    // Shifting the track by one set width looks the same, so x starts mid-range and the target
    // is never more than half a set away.
    while (x < -1.5 * width) {
      x += width
    }
    while (x >= -0.5 * width) {
      x -= width
    }
    const base = mid - centreOf(first)
    return base - Math.round((base - x) / width) * width
  }

  const tick = (now: number) => {
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
    last = now
    const reduced = reducedMotion()
    const width = setWidth()
    const slot = width / ids.length || 1
    const mid = strip.clientWidth / 2
    const current = chosen?.dataset.id ?? null

    if (focusId && focusId !== current && width > 0) {
      // A new provider: bring back anything that fell, then glide the shorter way to it.
      dismiss()
      if (chosen) {
        delete chosen.dataset.chosen
        delete chosen.dataset.lit
      }
      delete strip.dataset.drop
      const to = targetFor(focusId, width, mid)
      const best = to === null ? null : nearestCopy(focusId, to, mid)
      if (to !== null && best) {
        const dist = Math.abs(to - x)
        glide = {
          from: x,
          to,
          t0: now,
          dur: reduced ? 0 : Math.min(820, Math.max(520, 420 + dist * 1.2)),
        }
        chosen = best
        best.dataset.chosen = ''
        v = 0
      }
    } else if (!focusId && current && chosen) {
      // Key cleared: the mark flies home, the others rise in nearest first, the drift resumes.
      dismiss()
      stagger(centreOf(chosen), slot)
      chosen.style.transitionDelay = '0ms'
      delete chosen.dataset.chosen
      delete chosen.dataset.lit
      delete strip.dataset.drop
      chosen = null
      glide = null
      resumeAt = now
    }

    if (glide && chosen) {
      const p = glide.dur ? Math.min(1, (now - glide.t0) / glide.dur) : 1
      x = glide.from + (glide.to - glide.from) * easeInOutCubic(p)
      // One continuous sequence: the mark lifts out a quarter of the way into the glide and the
      // others start to fall at the same time, so nothing waits for the rail to stop.
      if (p >= LIFT_AT && strip.dataset.drop === undefined) {
        stagger(centreOf(chosen), slot)
        strip.dataset.drop = ''
      }
      if (p >= LIFT_AT && chosen.dataset.lit === undefined) {
        chosen.dataset.lit = ''
        present(chosen)
      }
      if (p >= 1) {
        glide = null
      }
    } else if (!chosen) {
      if (!reduced && now >= resumeAt) {
        v += (RAIL_SPEED - v) * (1 - Math.exp(-dt / DRIFT_SETTLE_S))
        x -= v * dt
      }
      // Keep the track within its copies while drifting, but not while a mark is flying back:
      // shifting the track would move the spot it is heading for.
      if (!returning.length && width > 0) {
        while (x < -2 * width) {
          x += width
        }
        while (x > 0) {
          x -= width
        }
      }
    }

    // Keep the presented mark centred in its space if the content above grows or shrinks.
    if (presented) {
      const geo = geometry(presented.host, presented.name)
      if (geo && Math.abs(Number.parseFloat(presented.host.style.top) - geo.top) > 0.5) {
        place(presented.host, presented.name, geo)
      }
    }

    track.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`
    if (returning.length) {
      stepReturns(now)
    }
    raf = requestAnimationFrame(tick)
  }

  raf = requestAnimationFrame(tick)

  return {
    setFocus: (providerId) => {
      focusId = providerId && ids.includes(providerId) ? providerId : null
    },

    sources: () => {
      const out: Record<string, RailSource> = {}
      const sr = strip.getBoundingClientRect()
      const middle = sr.left + sr.width / 2
      const showing = strip.dataset.drop === undefined
      for (const id of ids) {
        if (presented?.host.isConnected && presented.from.dataset.id === id) {
          const svg = presented.host.querySelector('svg')
          if (svg) {
            out[id] = { box: boxOf(svg, root), el: null, svg, muted: false }
            continue
          }
        }
        if (!showing) {
          continue
        }
        let best: HTMLElement | null = null
        let bestD = Infinity
        for (const el of strip.querySelectorAll<HTMLElement>(`[data-id="${id}"]`)) {
          const r = el.getBoundingClientRect()
          const c = r.left + r.width / 2
          // Only copies in the rail's clear middle, not the faded ends.
          if (c < sr.left + sr.width * 0.22 || c > sr.right - sr.width * 0.22) {
            continue
          }
          const d = Math.abs(c - middle)
          if (d < bestD) {
            best = el
            bestD = d
          }
        }
        if (best) {
          out[id] = {
            box: boxOf(best, root),
            el: best,
            svg: best.querySelector('svg'),
            muted: true,
          }
        }
      }
      return out
    },

    release: () => {
      if (presented) {
        presented.host.remove()
        hideName(presented.name)
      }
      clearHit()
      presented = null
      for (const r of returning) {
        r.host.remove()
      }
      returning = []
      glide = null
      chosen = null
      focusId = null
      delete strip.dataset.drop
      for (const el of logos()) {
        delete el.dataset.chosen
        delete el.dataset.lit
        delete el.dataset.handed
        el.style.transitionDelay = '0ms'
      }
    },

    adopt: (id, svg, landMs) => {
      const width = setWidth()
      const mid = strip.clientWidth / 2
      const to = targetFor(id, width, mid) ?? x
      const best = nearestCopy(id, to, mid)
      glide = { from: x, to, t0: performance.now(), dur: reducedMotion() ? 0 : 700 }
      chosen = best
      focusId = id
      v = 0
      if (best) {
        best.dataset.chosen = ''
        best.dataset.lit = ''
        best.dataset.handed = ''
      }
      for (const el of logos()) {
        el.style.transitionDelay = '0ms'
      }
      strip.dataset.drop = ''
      const { host, name } = makeHost(svg, id)
      host.classList.add(presentInClass)
      host.style.visibility = 'hidden'
      place(host, name, geometry(host, name) ?? fallbackGeometry())
      if (best) {
        presented = { host, name, from: best }
      }
      revealName(name, Math.round(landMs * 0.5))
      showHit(landMs)
      return host
    },

    hold: (ms) => {
      v = 0
      resumeAt = performance.now() + ms
    },

    dispose: () => {
      cancelAnimationFrame(raf)
      presented?.host.remove()
      presented?.name.remove()
      presented = null
      clearHit()
      if (badgeTimer !== null) {
        clearTimeout(badgeTimer)
      }
      for (const r of returning) {
        r.host.remove()
      }
      returning = []
    },
  }
}
