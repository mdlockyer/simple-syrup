import { createLocaleStore, type Locale, type LocaleStore } from '@simple-syrup/spine/i18n'
import type { KeyValueStore } from '@simple-syrup/spine/ports'
import { normalizeLocation, type UserLocation } from './location.js'

/** Storage keys kept from the original app so saved choices survive the upgrade. */
const KEYS = {
  locale: 'simple-syrup:locale',
  theme: 'simple-syrup:theme-preference',
  location: 'simple-syrup:location',
  customInstructions: 'simple-syrup:custom-instructions',
  customInstructionsEnabled: 'simple-syrup:custom-instructions-enabled',
  sandboxEnabled: 'simple-syrup:sandbox',
} as const

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 2_000

const parseCustomInstructionsEnabled = (raw: string | null | undefined): boolean => raw !== 'false'
const parseSandboxEnabled = (raw: string | null | undefined): boolean => raw !== 'false'

const normalizeCustomInstructions = (raw: string | null | undefined): string => {
  if (!raw) {
    return ''
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  return normalized.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
    ? normalized.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS).trimEnd()
    : normalized
}

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

export type PreferencesDeps = {
  readonly store: KeyValueStore
  /** The browser's language tag (`navigator.language`). */
  readonly browserLanguage: string
  /** Instance-scoped live UI locale store (defaults to an isolated local store). */
  readonly locale?: LocaleStore
}

export const createPreferences = ({ store, browserLanguage, locale }: PreferencesDeps) => {
  // 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。
  const chineseBrowser = browserLanguage.toLowerCase().startsWith('zh')

  const savedLocale = store.get(KEYS.locale)
  const initialLocale: Locale =
    savedLocale === 'zh-CN' || savedLocale === 'en-US'
      ? savedLocale
      : chineseBrowser
        ? 'zh-CN'
        : 'en-US'

  const localeStore = locale ?? createLocaleStore(initialLocale)

  const savedTheme = store.get(KEYS.theme)
  let theme: ThemePreference =
    savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : 'system'

  const loadLocation = (): UserLocation | null => {
    try {
      const location = normalizeLocation(JSON.parse(store.get(KEYS.location) ?? 'null'))
      if (!location) {
        return null
      }
      return chineseBrowser
        ? location.region === 'CN' && location.province
          ? location
          : null
        : { region: location.region }
    } catch {
      return null
    }
  }
  let location = loadLocation()
  let customInstructions = normalizeCustomInstructions(store.get(KEYS.customInstructions))
  let customInstructionsEnabled = parseCustomInstructionsEnabled(
    store.get(KEYS.customInstructionsEnabled)
  )
  let sandboxEnabled = parseSandboxEnabled(store.get(KEYS.sandboxEnabled))

  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  // 界面语言的运行时状态由实例级 LocaleStore 持有；这里负责持久化用户的选择并同步该实例。
  localeStore.set(initialLocale)

  const unsubscribeStore =
    store.subscribe?.((key) => {
      if (key === KEYS.locale) {
        const raw = store.get(KEYS.locale)
        const next: Locale =
          raw === 'zh-CN' || raw === 'en-US' ? raw : chineseBrowser ? 'zh-CN' : 'en-US'
        if (next !== localeStore.get()) {
          localeStore.set(next)
        }
        return
      }
      if (key === KEYS.theme) {
        const raw = store.get(KEYS.theme)
        const next: ThemePreference = raw === 'light' || raw === 'dark' ? raw : 'system'
        if (next !== theme) {
          theme = next
          notify()
        }
        return
      }
      if (key === KEYS.location) {
        const next = loadLocation()
        if (JSON.stringify(next) !== JSON.stringify(location)) {
          location = next
          notify()
        }
        return
      }
      if (key === KEYS.customInstructions) {
        const next = normalizeCustomInstructions(store.get(KEYS.customInstructions))
        if (next !== customInstructions) {
          customInstructions = next
          notify()
        }
        return
      }
      if (key === KEYS.customInstructionsEnabled) {
        const next = parseCustomInstructionsEnabled(store.get(KEYS.customInstructionsEnabled))
        if (next !== customInstructionsEnabled) {
          customInstructionsEnabled = next
          notify()
        }
        return
      }
      if (key === KEYS.sandboxEnabled) {
        const next = parseSandboxEnabled(store.get(KEYS.sandboxEnabled))
        if (next !== sandboxEnabled) {
          sandboxEnabled = next
          notify()
        }
      }
    }) ?? (() => {})

  return {
    usesProvinceLocation: chineseBrowser,
    getLocale: () => localeStore.get(),
    setLocale: (next: Locale) => {
      store.set(KEYS.locale, next)
      localeStore.set(next)
    },
    getThemePreference: () => theme,
    setThemePreference: (next: ThemePreference) => {
      store.set(KEYS.theme, next)
      theme = next
      notify()
    },
    getLocation: () => location,
    setLocation: (value: UserLocation | null) => {
      location = normalizeLocation(value)
      store.set(KEYS.location, location ? JSON.stringify(location) : null)
      notify()
    },
    getCustomInstructions: () => customInstructions,
    setCustomInstructions: (value: string) => {
      const next = normalizeCustomInstructions(value)
      store.set(KEYS.customInstructions, next || null)
      if (next !== customInstructions) {
        customInstructions = next
        notify()
      }
    },
    getCustomInstructionsEnabled: () => customInstructionsEnabled,
    setCustomInstructionsEnabled: (enabled: boolean) => {
      store.set(KEYS.customInstructionsEnabled, enabled ? null : 'false')
      if (enabled !== customInstructionsEnabled) {
        customInstructionsEnabled = enabled
        notify()
      }
    },
    getEffectiveCustomInstructions: () => (customInstructionsEnabled ? customInstructions : ''),
    getSandboxEnabled: () => sandboxEnabled,
    setSandboxEnabled: (enabled: boolean) => {
      store.set(KEYS.sandboxEnabled, enabled ? null : 'false')
      if (enabled !== sandboxEnabled) {
        sandboxEnabled = enabled
        notify()
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: () => {
      unsubscribeStore()
      listeners.clear()
    },
  }
}

export type Preferences = ReturnType<typeof createPreferences>
