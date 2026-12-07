import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import {
  VIEWPORT_PADDING,
  computeAnchoredPosition,
  createNoticeBus,
  createOverlayCoordinator,
} from '@simple-syrup/lib-ui'

const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('lib-ui OverlayCoordinator', () => {
  it('announces only 0->1 and 1->0 transitions and ignores duplicate releases', () => {
    const coord = createOverlayCoordinator()
    const seen: boolean[] = []
    const unsub = coord.subscribe((open) => seen.push(open))

    const releaseA = coord.acquire()
    const releaseB = coord.acquire()
    assert.equal(coord.isOpen(), true)
    releaseA()
    releaseA()
    assert.equal(coord.isOpen(), true)
    releaseB()
    assert.equal(coord.isOpen(), false)
    unsub()

    assert.deepEqual(seen, [true, false])
  })

  it('matches a reference active-lock set across randomized acquire/release sequences', () => {
    const rand = mulberry32(42)
    const coord = createOverlayCoordinator()
    const active: Array<() => void> = []
    const transitions: boolean[] = []
    coord.subscribe((open) => transitions.push(open))

    for (let step = 0; step < 120; step += 1) {
      const wasOpen = active.length > 0
      if (active.length === 0 || rand() < 0.55) {
        active.push(coord.acquire())
      } else {
        const idx = Math.floor(rand() * active.length)
        const [release] = active.splice(idx, 1)
        release?.()
        // Duplicate release must be an idempotent no-op.
        release?.()
      }
      const isNowOpen = active.length > 0
      assert.equal(coord.isOpen(), isNowOpen)
      if (wasOpen !== isNowOpen) {
        assert.equal(transitions.at(-1), isNowOpen)
      }
    }
    while (active.length > 0) {
      active.pop()?.()
    }
    assert.equal(coord.isOpen(), false)
  })
})

describe('lib-ui NoticeBus', () => {
  beforeEach(() => {
    mock.timers.enable(['setTimeout'])
  })
  afterEach(() => {
    mock.timers.reset()
  })

  it('replaces the active notice, cancels stale timers, and keeps linked notices longer', () => {
    const bus = createNoticeBus()
    bus.show({ text: () => 'first' })
    mock.timers.tick(2000)
    bus.show({ text: () => 'second' })
    mock.timers.tick(1500)
    assert.equal(bus.getSnapshot().content?.text(), 'second')
    mock.timers.tick(1500)
    assert.equal(bus.getSnapshot().content, null)

    bus.show({ text: () => 'quota', link: { text: () => 'details', href: 'https://example.test' } })
    mock.timers.tick(4999)
    assert.notEqual(bus.getSnapshot().content, null)
    mock.timers.tick(1)
    assert.equal(bus.getSnapshot().content, null)

    let undone = 0
    bus.show({
      text: () => 'archived',
      action: {
        label: () => 'Undo',
        onAction: () => {
          undone += 1
        },
      },
    })
    mock.timers.tick(4999)
    const snap = bus.getSnapshot()
    assert.equal(snap.content?.action?.label(), 'Undo')
    snap.content?.action?.onAction()
    assert.equal(undone, 1)
    mock.timers.tick(1)
    assert.equal(bus.getSnapshot().content, null)
  })

  it('pauses and resumes auto-dismiss across overlapping holds without losing remaining time', () => {
    let clock = 1000
    const advance = (ms: number) => {
      clock += ms
      mock.timers.tick(ms)
    }
    const bus = createNoticeBus({ defaultDurationMs: 3000, now: () => clock })
    bus.show({ text: () => 'undoable' })

    advance(1200)
    const releaseHover = bus.pause()
    const releaseHidden = bus.pause()

    // While paused, elapsed time does not dismiss the toast.
    advance(10000)
    assert.equal(bus.getSnapshot().content?.text(), 'undoable')

    // Releasing one hold while another is active keeps it paused (and double-release is idempotent).
    releaseHover()
    releaseHover()
    advance(5000)
    assert.equal(bus.getSnapshot().content?.text(), 'undoable')

    // Releasing the final hold resumes with the remaining 1800ms.
    releaseHidden()
    advance(1799)
    assert.equal(bus.getSnapshot().content?.text(), 'undoable')
    advance(1)
    assert.equal(bus.getSnapshot().content, null)
  })
})

describe('lib-ui computeAnchoredPosition invariants', () => {
  it('keeps floating boxes inside viewport bounds across randomized geometries', () => {
    const rand = mulberry32(1337)
    const sides = ['top', 'bottom'] as const
    const aligns = ['start', 'center', 'end'] as const

    for (let i = 0; i < 200; i += 1) {
      const vw = 360 + Math.floor(rand() * 1200)
      const vh = 480 + Math.floor(rand() * 800)
      const aw = 24 + Math.floor(rand() * 160)
      const ah = 24 + Math.floor(rand() * 48)
      const al = Math.floor(rand() * Math.max(1, vw - aw))
      const at = Math.floor(rand() * Math.max(1, vh - ah))
      const fw = 80 + Math.floor(rand() * 200)
      const fh = 40 + Math.floor(rand() * 180)
      const side = sides[Math.floor(rand() * sides.length)]
      const align = aligns[Math.floor(rand() * aligns.length)]

      const pos = computeAnchoredPosition({
        anchor: { left: al, right: al + aw, top: at, bottom: at + ah, width: aw, height: ah },
        floating: { width: fw, height: fh, scrollHeight: fh },
        viewport: { width: vw, height: vh },
        options: { side, align, offset: 4 },
      })

      assert.ok(pos.left !== undefined)
      assert.ok(
        pos.left >= VIEWPORT_PADDING,
        `left ${pos.left} violated VIEWPORT_PADDING (${VIEWPORT_PADDING})`
      )
      if (fw + VIEWPORT_PADDING * 2 <= vw) {
        assert.ok(
          pos.left + fw <= vw - VIEWPORT_PADDING + 0.01,
          `right edge ${pos.left + fw} overflowed viewport ${vw}`
        )
      }
      if (fh + VIEWPORT_PADDING * 2 <= vh) {
        assert.ok(pos.top >= VIEWPORT_PADDING - 0.01, `top ${pos.top} overflowed viewport`)
        assert.ok(
          pos.top + fh <= vh - VIEWPORT_PADDING + 0.01,
          `bottom edge ${pos.top + fh} overflowed viewport ${vh}`
        )
      }
    }
  })

  it('keeps maxHeight-constrained top menus above the trigger without flipping or shrinking the cap to the previous page', () => {
    const anchor = { left: 720, right: 860, top: 430, bottom: 466, width: 140, height: 36 }
    const viewport = { width: 1200, height: 920 }
    // spaceAbove = 430 - 6 - 8 = 416; spaceBelow = 920 - 466 - 6 - 8 = 440.
    // Page 1 (short, 230px): sits above the anchor with maxHeight equal to available space above.
    const page1 = computeAnchoredPosition({
      anchor,
      floating: { width: 296, height: 230, scrollHeight: 228 },
      viewport,
      options: { side: 'top', align: 'end', offset: 6, maxHeight: 640 },
    })
    assert.equal(page1.resolvedSide, 'top')
    assert.equal(page1.maxHeight, 416)
    assert.equal(page1.top, anchor.top - 6 - 230)

    // Page 2 (tall, 454px > spaceAbove): stays on 'top', caps to 416px, and never overlaps the anchor.
    const page2 = computeAnchoredPosition({
      anchor,
      floating: { width: 296, height: 416, scrollHeight: 454 },
      viewport,
      options: { side: 'top', align: 'end', offset: 6, maxHeight: 640 },
    })
    assert.equal(page2.resolvedSide, 'top')
    assert.equal(page2.maxHeight, 416)
    assert.equal(page2.top, VIEWPORT_PADDING)
    assert.equal(page2.top + page2.maxHeight, anchor.top - 6)
  })
})
