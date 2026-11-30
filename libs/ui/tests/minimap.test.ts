import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { syncMinimapSurfaceOnResize } from '@deepseek-chat/lib-ui'

const createTrackedCanvas = (initialWidth = 0, initialHeight = 0) => {
  let width = initialWidth
  let height = initialHeight
  const events: string[] = []
  let widthSets = 0
  let heightSets = 0
  return {
    events,
    get widthSets() {
      return widthSets
    },
    get heightSets() {
      return heightSets
    },
    canvas: {
      get width() {
        return width
      },
      set width(next: number) {
        width = next
        widthSets += 1
        events.push(`canvas.width=${next}`)
      },
      get height() {
        return height
      },
      set height(next: number) {
        height = next
        heightSets += 1
        events.push(`canvas.height=${next}`)
      },
    },
  }
}

describe('lib-ui syncMinimapSurfaceOnResize', () => {
  it('updates backing size and repaints synchronously before scheduling animation frames', () => {
    const tracked = createTrackedCanvas(0, 0)
    const { events } = tracked

    syncMinimapSurfaceOnResize({
      width: 64,
      height: 480,
      dpr: 2,
      hidden: false,
      canvas: tracked.canvas,
      readDocument: () => events.push('read'),
      paint: () => events.push('paint'),
      schedule: () => events.push('schedule'),
    })

    assert.equal(tracked.canvas.width, 128)
    assert.equal(tracked.canvas.height, 960)
    assert.deepEqual(
      events,
      ['canvas.width=128', 'canvas.height=960', 'read', 'paint', 'schedule'],
      'canvas must be read and repainted synchronously after resize so frames never flash blank'
    )
  })

  it('skips redundant canvas width/height assignments when pixel dimensions are unchanged', () => {
    const tracked = createTrackedCanvas(128, 960)
    let paints = 0
    let schedules = 0

    syncMinimapSurfaceOnResize({
      width: 64.2,
      height: 480.1,
      dpr: 2,
      hidden: false,
      canvas: tracked.canvas,
      readDocument: () => undefined,
      paint: () => {
        paints += 1
      },
      schedule: () => {
        schedules += 1
      },
    })

    assert.equal(tracked.widthSets, 0, 'unchanged rounded width must not clear the canvas')
    assert.equal(tracked.heightSets, 0, 'unchanged rounded height must not clear the canvas')
    assert.equal(paints, 1)
    assert.equal(schedules, 1)

    // Only height changes during a vertical window resize: width stays untouched.
    syncMinimapSurfaceOnResize({
      width: 64,
      height: 600,
      dpr: 2,
      hidden: false,
      canvas: tracked.canvas,
      readDocument: () => undefined,
      paint: () => {
        paints += 1
      },
      schedule: () => {
        schedules += 1
      },
    })

    assert.equal(tracked.widthSets, 0)
    assert.equal(tracked.heightSets, 1)
    assert.equal(tracked.canvas.height, 1200)
    assert.equal(paints, 2)
  })

  it('skips synchronous read and paint when hidden or zero-sized while still updating backing size', () => {
    const tracked = createTrackedCanvas(128, 960)
    let reads = 0
    let paints = 0
    let schedules = 0

    syncMinimapSurfaceOnResize({
      width: 32,
      height: 480,
      dpr: 2,
      hidden: true,
      canvas: tracked.canvas,
      readDocument: () => {
        reads += 1
      },
      paint: () => {
        paints += 1
      },
      schedule: () => {
        schedules += 1
      },
    })

    assert.equal(tracked.canvas.width, 64)
    assert.equal(reads, 0)
    assert.equal(paints, 0)
    assert.equal(schedules, 1)

    syncMinimapSurfaceOnResize({
      width: 0,
      height: 480,
      dpr: 2,
      hidden: false,
      canvas: tracked.canvas,
      readDocument: () => {
        reads += 1
      },
      paint: () => {
        paints += 1
      },
      schedule: () => {
        schedules += 1
      },
    })

    assert.equal(tracked.canvas.width, 0)
    assert.equal(reads, 0)
    assert.equal(paints, 0)
    assert.equal(schedules, 2)
  })
})
