import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { createPreferencesSlice } from '@simple-syrup/slice-preferences'
import { memoryStore } from '@simple-syrup/test-support'
import {
  parseCssColorToRgba,
  setupDocumentTheme,
  type ColorRasterContext,
  type WindowAppearance,
} from '../theme.js'

const savedGlobals = new Map<string, PropertyDescriptor | undefined>()

const setGlobal = (key: string, value: unknown) => {
  if (!savedGlobals.has(key)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
}

const restoreGlobals = () => {
  for (const [key, desc] of savedGlobals) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc)
    } else {
      Reflect.deleteProperty(globalThis, key)
    }
  }
  savedGlobals.clear()
}

const createFakeDom = ({
  initialOsDark = false,
  readyState = 'complete',
  themeColors = { light: 'rgb(255, 255, 255)', dark: 'rgb(19, 20, 22)' },
}: {
  readonly initialOsDark?: boolean
  readonly readyState?: 'interactive' | 'complete'
  readonly themeColors?: { readonly light: string; readonly dark: string }
} = {}) => {
  let osDark = initialOsDark
  let currentReadyState = readyState
  let currentThemeAttr = 'light'
  const mediaListeners = new Set<() => void>()
  const loadListeners = new Set<() => void>()
  const bodyClasses = new Set<string>()
  const metaAttributes = new Map<string, string>()

  const documentElement = {
    style: { backgroundColor: '' },
    dataset: {} as Record<string, string>,
    setAttribute: (name: string, value: string) => {
      if (name === 'data-theme') {
        currentThemeAttr = value
      }
    },
    getAttribute: (name: string) => (name === 'data-theme' ? currentThemeAttr : null),
  }

  const body = {
    classList: {
      add: (name: string) => bodyClasses.add(name),
      remove: (name: string) => bodyClasses.delete(name),
    },
  }

  const metaEl = {
    setAttribute: (name: string, value: string) => metaAttributes.set(name, value),
  }

  const fakeDocument = {
    get readyState() {
      return currentReadyState
    },
    documentElement,
    body,
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? metaEl : null),
  }

  const fakeWindow = {
    matchMedia: () => ({
      get matches() {
        return osDark
      },
      addEventListener: (_event: string, listener: () => void) => {
        mediaListeners.add(listener)
      },
      removeEventListener: (_event: string, listener: () => void) => {
        mediaListeners.delete(listener)
      },
    }),
    addEventListener: (event: string, listener: () => void) => {
      if (event === 'load') {
        loadListeners.add(listener)
      }
    },
    removeEventListener: (event: string, listener: () => void) => {
      if (event === 'load') {
        loadListeners.delete(listener)
      }
    },
  }

  let bodyBgOverride: string | null = null
  const fakeGetComputedStyle = () => ({
    backgroundColor:
      bodyBgOverride ?? (currentThemeAttr === 'dark' ? themeColors.dark : themeColors.light),
  })

  setGlobal('document', fakeDocument)
  setGlobal('window', fakeWindow)
  setGlobal('getComputedStyle', fakeGetComputedStyle)

  return {
    getThemeAttr: () => currentThemeAttr,
    setOsDark: (next: boolean) => {
      osDark = next
      for (const listener of mediaListeners) {
        listener()
      }
    },
    setBodyBackground: (color: string | null) => {
      bodyBgOverride = color
    },
    fireLoad: () => {
      currentReadyState = 'complete'
      for (const listener of [...loadListeners]) {
        loadListeners.delete(listener)
        listener()
      }
    },
  }
}

const createFakeRasterContext = (
  supported: Readonly<Record<string, readonly [number, number, number, number]>>
): ColorRasterContext => {
  let fillStyleValue = '#000000'
  return {
    get fillStyle(): string {
      return fillStyleValue
    },
    set fillStyle(next: string | CanvasGradient | CanvasPattern) {
      if (typeof next !== 'string') {
        return
      }
      if (next.startsWith('#') || next in supported) {
        fillStyleValue = next
      }
    },
    clearRect: () => undefined,
    fillRect: () => undefined,
    getImageData: () => {
      const rgba = supported[fillStyleValue] ?? [0, 0, 0, 0]
      return {
        data: new Uint8ClampedArray(rgba),
        width: 1,
        height: 1,
        colorSpace: 'srgb',
      }
    },
  }
}

afterEach(() => {
  restoreGlobals()
})

describe('app/theme parseCssColorToRgba', () => {
  it('parses rgb, rgba, modern space-separated syntax, transparent, and rejects invalid input', () => {
    assert.deepEqual(parseCssColorToRgba('rgb(255, 255, 255)', null), [255, 255, 255, 255])
    assert.deepEqual(parseCssColorToRgba('rgb(19, 20, 22)', null), [19, 20, 22, 255])
    assert.deepEqual(parseCssColorToRgba('rgba(19, 20, 22, 0.5)', null), [19, 20, 22, 128])
    assert.deepEqual(parseCssColorToRgba('rgb(19 20 22 / 50%)', null), [19, 20, 22, 128])
    assert.deepEqual(parseCssColorToRgba('transparent', null), [0, 0, 0, 0])
    assert.equal(parseCssColorToRgba('', null), null)
    assert.equal(parseCssColorToRgba('not-a-color', null), null)
  })

  it('rasterizes CSS Color 4 values like oklch() via the 1x1 canvas fallback and rejects invalid strings', () => {
    const ctx = createFakeRasterContext({
      'oklch(0.189 0.005 264)': [19, 20, 22, 255],
    })
    assert.deepEqual(parseCssColorToRgba('oklch(0.189 0.005 264)', ctx), [19, 20, 22, 255])
    assert.equal(parseCssColorToRgba('oklch(invalid)', ctx), null)
  })
})

describe('app/theme setupDocumentTheme appearance sync', () => {
  it('emits initial appearance, tracks light/dark transitions, and dedupes unchanged syncs', () => {
    const dom = createFakeDom({ initialOsDark: false })
    const prefs = createPreferencesSlice({
      store: memoryStore(),
      browserLanguage: 'en-US',
    })
    const seen: WindowAppearance[] = []

    const dispose = setupDocumentTheme(prefs, {
      onAppearanceChange: (appearance) => seen.push(appearance),
    })

    assert.deepEqual(seen, [
      { preference: 'system', theme: 'light', backgroundColor: [255, 255, 255, 255] },
    ])
    assert.equal(dom.getThemeAttr(), 'light')

    prefs.setThemePreference('dark')
    assert.equal(dom.getThemeAttr(), 'dark')
    assert.deepEqual(seen.at(-1), {
      preference: 'dark',
      theme: 'dark',
      backgroundColor: [19, 20, 22, 255],
    })

    // Re-applying the same preference must not emit duplicate IPC work.
    prefs.setThemePreference('dark')
    assert.equal(seen.length, 2)

    dispose()
    prefs.dispose()
  })

  it('notifies native appearance on Dark -> System even while matchMedia still reports dark', () => {
    // Simulates macOS NSApp.appearance pinned to DarkAqua while OS System Settings is Light:
    // matchMedia stays dark until Rust receives preference='system' and clears NSApp.appearance.
    const dom = createFakeDom({ initialOsDark: true })
    const prefs = createPreferencesSlice({
      store: memoryStore({ 'simple-syrup:theme-preference': 'dark' }),
      browserLanguage: 'en-US',
    })
    const seen: WindowAppearance[] = []

    const dispose = setupDocumentTheme(prefs, {
      onAppearanceChange: (appearance) => seen.push(appearance),
    })

    assert.deepEqual(seen, [
      { preference: 'dark', theme: 'dark', backgroundColor: [19, 20, 22, 255] },
    ])

    prefs.setThemePreference('system')
    assert.equal(
      seen.length,
      2,
      'Dark -> System must immediately notify native appearance even before matchMedia flips'
    )
    assert.deepEqual(seen[1], {
      preference: 'system',
      theme: 'dark',
      backgroundColor: [19, 20, 22, 255],
    })

    // Native resets NSApp.appearance = nil, causing matchMedia to flip to light.
    dom.setOsDark(false)
    assert.equal(dom.getThemeAttr(), 'light')
    assert.deepEqual(seen[2], {
      preference: 'system',
      theme: 'light',
      backgroundColor: [255, 255, 255, 255],
    })

    dispose()
    prefs.dispose()
  })

  it('omits transparent pre-load background and syncs opaque RGB once stylesheets finish loading', () => {
    const dom = createFakeDom({ initialOsDark: true, readyState: 'interactive' })
    dom.setBodyBackground('rgba(0, 0, 0, 0)')
    const prefs = createPreferencesSlice({
      store: memoryStore(),
      browserLanguage: 'en-US',
    })
    const seen: WindowAppearance[] = []

    const dispose = setupDocumentTheme(prefs, {
      onAppearanceChange: (appearance) => seen.push(appearance),
    })

    assert.deepEqual(seen, [{ preference: 'system', theme: 'dark', backgroundColor: null }])

    dom.setBodyBackground(null)
    dom.fireLoad()
    assert.deepEqual(seen[1], {
      preference: 'system',
      theme: 'dark',
      backgroundColor: [19, 20, 22, 255],
    })

    dispose()
    prefs.dispose()
  })
})
