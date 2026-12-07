import type { Locale } from '@simple-syrup/spine/i18n'
import { locationLabel } from './location.js'
import { createPreferences, type PreferencesDeps } from './preferences.js'
import { createViews } from './views.js'

export type { UserLocation } from './location.js'
export type { PreferencesDeps, ThemePreference } from './preferences.js'

export const createPreferencesSlice = (deps: PreferencesDeps) => {
  const preferences = createPreferences(deps)
  const views = createViews(preferences)
  return {
    getLocale: preferences.getLocale,
    setLocale: preferences.setLocale,
    getThemePreference: preferences.getThemePreference,
    setThemePreference: preferences.setThemePreference,
    useThemePreference: views.useThemePreference,
    getLocation: preferences.getLocation,
    setLocation: preferences.setLocation,
    useLocation: views.useLocation,
    getCustomInstructions: preferences.getCustomInstructions,
    setCustomInstructions: preferences.setCustomInstructions,
    useCustomInstructions: views.useCustomInstructions,
    getCustomInstructionsEnabled: preferences.getCustomInstructionsEnabled,
    setCustomInstructionsEnabled: preferences.setCustomInstructionsEnabled,
    useCustomInstructionsEnabled: views.useCustomInstructionsEnabled,
    getEffectiveCustomInstructions: preferences.getEffectiveCustomInstructions,
    getSandboxEnabled: preferences.getSandboxEnabled,
    setSandboxEnabled: preferences.setSandboxEnabled,
    useSandboxEnabled: views.useSandboxEnabled,
    customInstructionsSwitch: views.customInstructionsSwitch,
    sandboxSwitch: views.sandboxSwitch,
    /** Notified when theme, location, or custom instructions change. */
    subscribe: preferences.subscribe,
    /** The location in words for the model; `''` when unset. */
    getLocationLabel: (locale: Locale) => locationLabel(preferences.getLocation(), locale),
    /** Location is picked as a Chinese province/city (Chinese browser) or a country. */
    usesProvinceLocation: preferences.usesProvinceLocation,
    ThemeSetting: views.ThemeSetting,
    LocaleSetting: views.LocaleSetting,
    LocationSetting: views.LocationSetting,
    CustomInstructionsSetting: views.CustomInstructionsSetting,
    dispose: preferences.dispose,
  }
}

export type PreferencesSlice = ReturnType<typeof createPreferencesSlice>
