import type { PreferencesSlice, ThemePreference } from '@deepseek-chat/slice-preferences'
import { applyDocumentTheme, type ThemeMode } from '@deepseek-chat/spine/design'
import { useSyncExternalStore } from 'react'

export type Theme = ThemeMode
export type RgbaColor = readonly [number, number, number, number]

export type ColorRasterContext = Pick<
  CanvasRenderingContext2D,
  'fillStyle' | 'clearRect' | 'fillRect' | 'getImageData'
>

export type WindowAppearance = {
  readonly preference: ThemePreference
  readonly theme: Theme
  readonly backgroundColor: RgbaColor | null
}

export type SetupDocumentThemeOptions = {
  readonly onAppearanceChange?: (appearance: WindowAppearance) => void
}

const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)))

const parseRgbChannel = (raw: string): number | null => {
  const isPercent = raw.endsWith('%')
  const parsed = Number.parseFloat(isPercent ? raw.slice(0, -1) : raw)
  if (!Number.isFinite(parsed)) {
    return null
  }
  return clampByte(isPercent ? (parsed / 100) * 255 : parsed)
}

const parseAlphaChannel = (raw: string | undefined): number | null => {
  if (raw === undefined) {
    return 255
  }
  const isPercent = raw.endsWith('%')
  const parsed = Number.parseFloat(isPercent ? raw.slice(0, -1) : raw)
  if (!Number.isFinite(parsed)) {
    return null
  }
  return clampByte((isPercent ? parsed / 100 : parsed) * 255)
}

const RGB_PATTERN =
  /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i

let colorCanvasContext: CanvasRenderingContext2D | null | undefined

const getColorCanvasContext = (): CanvasRenderingContext2D | null => {
  if (colorCanvasContext !== undefined) {
    return colorCanvasContext
  }
  if (typeof document === 'undefined') {
    colorCanvasContext = null
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  colorCanvasContext = canvas.getContext('2d', { willReadFrequently: true })
  return colorCanvasContext
}

/**
 * Parses any computed CSS colour string (including CSS Color 4 formats like `oklch(...)` returned
 * by WebKit) into sRGB `[r, g, b, a]` bytes (`0..255`), or `null` when unrecognized.
 */
export const parseCssColorToRgba = (
  color: string,
  rasterContext?: ColorRasterContext | null
): RgbaColor | null => {
  const trimmed = color.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.toLowerCase() === 'transparent') {
    return [0, 0, 0, 0]
  }
  const rgbMatch = RGB_PATTERN.exec(trimmed)
  if (rgbMatch) {
    const r = parseRgbChannel(rgbMatch[1] ?? '')
    const g = parseRgbChannel(rgbMatch[2] ?? '')
    const b = parseRgbChannel(rgbMatch[3] ?? '')
    const a = parseAlphaChannel(rgbMatch[4])
    if (r === null || g === null || b === null || a === null) {
      return null
    }
    return [r, g, b, a]
  }
  const ctx = rasterContext === undefined ? getColorCanvasContext() : rasterContext
  if (!ctx) {
    return null
  }
  ctx.fillStyle = '#010203'
  ctx.fillStyle = trimmed
  const first = ctx.fillStyle
  ctx.fillStyle = '#fefdfc'
  ctx.fillStyle = trimmed
  if (ctx.fillStyle !== first) {
    return null
  }
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0, a = 255] = ctx.getImageData(0, 0, 1, 1).data
  return [r, g, b, a]
}

const getMediaQuery = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null

const subscribeOsTheme = (listener: () => void) => {
  const query = getMediaQuery()
  if (!query) {
    return () => {}
  }
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

const getOsTheme = (): Theme => (getMediaQuery()?.matches ? 'dark' : 'light')

const resolveTheme = (preference: ThemePreference, osTheme: Theme): Theme =>
  preference === 'system' ? osTheme : preference

const useSystemPreference = (): ThemePreference => 'system'

/** Current effective theme for a given runtime (`preferences` may be null when omitted). */
export const useRuntimeTheme = (preferences: PreferencesSlice | null): Theme => {
  const usePref = preferences ? preferences.useThemePreference : useSystemPreference
  const preference = usePref()
  const osTheme = useSyncExternalStore<Theme>(subscribeOsTheme, getOsTheme, () => 'light')
  return resolveTheme(preference, osTheme)
}

const syncPageBackground = (): string => {
  const backgroundColor = getComputedStyle(document.body).backgroundColor
  document.documentElement.style.backgroundColor = backgroundColor
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', backgroundColor)
  return backgroundColor
}

const readOpaqueBackgroundRgba = (computedColor: string): RgbaColor | null => {
  const parsed = parseCssColorToRgba(computedColor)
  return parsed && parsed[3] > 0 ? parsed : null
}

const applyTheme = (theme: Theme): string => {
  const body = document.body
  body.classList.add('change-theme')
  applyDocumentTheme(document.documentElement, theme)
  const backgroundColor =
    document.readyState === 'complete'
      ? syncPageBackground()
      : getComputedStyle(document.body).backgroundColor
  setTimeout(() => {
    body.classList.remove('change-theme')
  }, 0)
  return backgroundColor
}

/** Syncs the document root theme once and whenever preference or OS dark mode changes. */
export const setupDocumentTheme = (
  preferences: PreferencesSlice | null,
  options?: SetupDocumentThemeOptions
): (() => void) => {
  let appliedPreference: ThemePreference | null = null
  let appliedTheme: Theme | null = null
  let lastEmittedKey: string | null = null

  const emitAppearance = (
    preference: ThemePreference,
    theme: Theme,
    backgroundColor: RgbaColor | null
  ) => {
    if (!options?.onAppearanceChange) {
      return
    }
    const key = `${preference}|${theme}|${backgroundColor ? backgroundColor.join(',') : 'null'}`
    if (key === lastEmittedKey) {
      return
    }
    lastEmittedKey = key
    options.onAppearanceChange({ preference, theme, backgroundColor })
  }

  const sync = () => {
    const preference = preferences?.getThemePreference() ?? 'system'
    const theme = resolveTheme(preference, getOsTheme())
    const computedColor =
      theme !== appliedTheme ? applyTheme(theme) : getComputedStyle(document.body).backgroundColor
    appliedPreference = preference
    appliedTheme = theme
    emitAppearance(preference, theme, readOpaqueBackgroundRgba(computedColor))
  }
  sync()
  const onLoad = () => {
    const computedColor = syncPageBackground()
    if (appliedPreference !== null && appliedTheme !== null) {
      emitAppearance(appliedPreference, appliedTheme, readOpaqueBackgroundRgba(computedColor))
    }
  }
  if (document.readyState !== 'complete') {
    window.addEventListener('load', onLoad, { once: true })
  }
  const unsubOs = subscribeOsTheme(sync)
  const unsubPref = preferences ? preferences.subscribe(sync) : () => {}
  return () => {
    window.removeEventListener('load', onLoad)
    unsubOs()
    unsubPref()
  }
}
