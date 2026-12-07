import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeMinimapMediaDrawRects,
  layoutMinimapMap,
  paintMinimap,
  shapeMinimapSection,
  syncMinimapSurfaceOnResize,
  type MinimapCanvasContext,
  type MinimapMedia,
  type MinimapPalette,
} from '@simple-syrup/lib-ui'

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

const createStubPalette = (): MinimapPalette => ({
  window: [255, 255, 255, 0.08],
  windowActive: [255, 255, 255, 0.14],
  windowBorder: [180, 180, 180, 0.4],
  windowBorderStrong: [220, 220, 220, 0.8],
  veil: [20, 20, 20, 1],
  focusRing: [100, 160, 255, 1],
  divider: [120, 120, 120, 0.6],
  marker: [120, 160, 255, 1],
})

const createRecordingContext = () => {
  const drawImages: Array<{
    readonly sx: number
    readonly sy: number
    readonly sw: number
    readonly sh: number
    readonly dx: number
    readonly dy: number
    readonly dw: number
    readonly dh: number
    readonly alpha: number
  }> = []
  const roundRects: Array<{
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }> = []
  const fillRects: Array<{
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }> = []

  const ctx: MinimapCanvasContext = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    clearRect: () => undefined,
    fillRect: (x, y, w, h) => {
      fillRects.push({ x, y, w, h })
    },
    beginPath: () => undefined,
    roundRect: (x, y, w, h) => {
      roundRects.push({ x, y, w, h })
    },
    fill: () => undefined,
    stroke: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    setLineDash: () => undefined,
    save: () => undefined,
    restore: () => {
      ctx.globalAlpha = 1
    },
    clip: () => undefined,
    drawImage: (...args: readonly unknown[]) => {
      if (args.length === 9) {
        drawImages.push({
          sx: Number(args[1]),
          sy: Number(args[2]),
          sw: Number(args[3]),
          sh: Number(args[4]),
          dx: Number(args[5]),
          dy: Number(args[6]),
          dw: Number(args[7]),
          dh: Number(args[8]),
          alpha: ctx.globalAlpha,
        })
      }
    },
  }

  return { ctx, drawImages, roundRects, fillRects }
}

const baseMedia = (overrides: Partial<MinimapMedia> = {}): MinimapMedia => ({
  x: 0,
  w: 1,
  y: 80,
  h: 300,
  elementWidth: 600,
  elementHeight: 300,
  srcTop: 0,
  srcBottom: 1,
  objectFit: 'fill',
  objectPositionY: 0.5,
  radius: 8,
  color: 'rgb(200, 200, 200)',
  sourceWidth: 1200,
  sourceHeight: 600,
  ...overrides,
})

describe('lib-ui Minimap media geometry and painting', () => {
  it('computes source and destination rects for fill, cover, contain, and vertical clipping', () => {
    // Natural-aspect chart clipped to its top half inside an animating disclosure.
    const clipped = computeMinimapMediaDrawRects(baseMedia({ srcTop: 0, srcBottom: 0.5 }), {
      x: 10,
      y: 20,
      w: 44,
      h: 15,
    })
    assert.deepEqual(clipped, {
      sx: 0,
      sy: 0,
      sw: 1200,
      sh: 300,
      dx: 10,
      dy: 20,
      dw: 44,
      dh: 15,
    })

    // Square cover thumbnail of a taller portrait document pinned to top (`object-position: top`).
    const coverTop = computeMinimapMediaDrawRects(
      baseMedia({
        elementWidth: 64,
        elementHeight: 64,
        sourceWidth: 400,
        sourceHeight: 800,
        objectFit: 'cover',
        objectPositionY: 0,
      }),
      { x: 0, y: 0, w: 12, h: 12 }
    )
    assert.deepEqual(coverTop, {
      sx: 0,
      sy: 0,
      sw: 400,
      sh: 400,
      dx: 0,
      dy: 0,
      dw: 12,
      dh: 12,
    })

    // Landscape image inside a square cover box center-crops horizontally.
    const coverWide = computeMinimapMediaDrawRects(
      baseMedia({
        elementWidth: 64,
        elementHeight: 64,
        sourceWidth: 1000,
        sourceHeight: 500,
        objectFit: 'cover',
        objectPositionY: 0.5,
      }),
      { x: 0, y: 0, w: 12, h: 12 }
    )
    assert.deepEqual(coverWide, {
      sx: 250,
      sy: 0,
      sw: 500,
      sh: 500,
      dx: 0,
      dy: 0,
      dw: 12,
      dh: 12,
    })

    // Landscape image inside a square contain box letterboxes vertically.
    const contain = computeMinimapMediaDrawRects(
      baseMedia({
        elementWidth: 100,
        elementHeight: 100,
        sourceWidth: 1000,
        sourceHeight: 500,
        objectFit: 'contain',
        objectPositionY: 0.5,
      }),
      { x: 4, y: 10, w: 20, h: 20 }
    )
    assert.deepEqual(contain, {
      sx: 0,
      sy: 0,
      sw: 1000,
      sh: 500,
      dx: 4,
      dy: 15,
      dw: 20,
      dh: 10,
    })

    // Missing intrinsic dimensions return null so painting falls back cleanly.
    assert.equal(
      computeMinimapMediaDrawRects(baseMedia({ sourceWidth: 0 }), { x: 0, y: 0, w: 20, h: 10 }),
      null
    )
  })

  it('paints loaded media thumbnails in media-only sections and collapses cleanly when zoomed out', () => {
    const fakeSource = {} as CanvasImageSource
    const media = baseMedia({ source: fakeSource })
    const shape = shapeMinimapSection(
      {
        height: 420,
        runs: [],
        blocks: [],
        decorations: [],
        media: [media],
        marker: undefined,
      },
      () => [180, 190, 200, 1]
    )

    assert.equal(shape.media.length, 1)
    assert.deepEqual(shape.color, [180, 190, 200, 1])

    // Full-detail scale: image thumbnail is drawn via ctx.drawImage at its mapped rail position.
    const detailed = createRecordingContext()
    const detailMap = layoutMinimapMap({
      height: 420,
      viewport: 600,
      focus: 210,
      railTop: 24,
      railHeight: 400,
    })
    paintMinimap({
      ctx: detailed.ctx,
      width: 64,
      height: 448,
      map: detailMap,
      doc: { height: 420, tops: [0], shapes: [shape] },
      x: 10,
      w: 44,
      emphasis: new Float32Array([1]),
      scrollTop: 0,
      viewport: 420,
      dragging: false,
      attention: 0,
      focused: null,
      dividers: new Set(),
      palette: createStubPalette(),
      toRgba: () => [180, 190, 200, 1],
    })
    assert.equal(detailed.drawImages.length, 1, 'loaded image must be drawn on the minimap canvas')
    assert.equal(detailed.drawImages[0]?.dx, 10)
    assert.equal(detailed.drawImages[0]?.dw, 44)
    assert.ok(
      (detailed.drawImages[0]?.dh ?? 0) > 25,
      'image height should reflect 300px at 0.1 scale'
    )

    // Unloaded media (no source yet): falls back to a rounded placeholder rect without calling drawImage.
    const loadingShape = shapeMinimapSection(
      {
        height: 420,
        runs: [],
        blocks: [],
        decorations: [],
        media: [baseMedia({ source: undefined, sourceWidth: undefined, sourceHeight: undefined })],
        marker: undefined,
      },
      () => [180, 190, 200, 1]
    )
    const loading = createRecordingContext()
    paintMinimap({
      ctx: loading.ctx,
      width: 64,
      height: 448,
      map: detailMap,
      doc: { height: 420, tops: [0], shapes: [loadingShape] },
      x: 10,
      w: 44,
      emphasis: new Float32Array([1]),
      scrollTop: 0,
      viewport: 420,
      dragging: false,
      attention: 0,
      focused: null,
      dividers: new Set(),
      palette: createStubPalette(),
      toRgba: () => [180, 190, 200, 1],
    })
    assert.equal(loading.drawImages.length, 0)
    assert.ok(
      loading.roundRects.some((r) => r.x === 10 && r.w === 44 && r.h > 25),
      'unloaded image should render a rounded placeholder box until load fires'
    )

    // Compressed below block detail threshold: section merges into a slab without calling drawImage.
    const zoomedOut = createRecordingContext()
    const farMap = layoutMinimapMap({
      height: 100000,
      viewport: 600,
      focus: null,
      railTop: 24,
      railHeight: 400,
    })
    paintMinimap({
      ctx: zoomedOut.ctx,
      width: 64,
      height: 448,
      map: farMap,
      doc: { height: 100000, tops: [0], shapes: [shape] },
      x: 10,
      w: 44,
      emphasis: new Float32Array([0]),
      scrollTop: 0,
      viewport: 600,
      dragging: false,
      attention: 0,
      focused: null,
      dividers: new Set(),
      palette: createStubPalette(),
      toRgba: () => [180, 190, 200, 1],
    })
    assert.equal(zoomedOut.drawImages.length, 0)
  })
})
