# SPEC: `slices/preferences` (language, theme, location)

## Purpose

Owns the user's app-wide personal preferences: the interface language, the light/dark theme
preference, and an optional location used to ground answers. Stores each, offers its settings rows,
and answers questions about them. It does not apply them: the spine's i18n holds the live locale,
and the app applies the theme to the page.

## Public entrypoint

`createPreferencesSlice({ store, browserLanguage, locale? })` returns:

| Member                                                                                                   | Meaning                                                                         |
| :------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| `getLocale()` / `setLocale(locale)`                                                                      | Read/save the language on this instance's live `LocaleStore`.                   |
| `getThemePreference()` / `setThemePreference(p)` / `subscribe` / `useThemePreference()`                  | `'light' \| 'dark' \| 'system'`.                                                |
| `getLocation()` / `setLocation(location \| null)` / `useLocation()`                                      | `{ region, province?, city? }` or `null`.                                       |
| `getCustomInstructions()` / `setCustomInstructions(text)` / `useCustomInstructions()`                    | Persistent custom instructions string (`''` when unset, capped at 2000).        |
| `getCustomInstructionsEnabled()` / `setCustomInstructionsEnabled(on)` / `useCustomInstructionsEnabled()` | Pause/resume toggle for custom instructions (`true` by default).                |
| `getEffectiveCustomInstructions()`                                                                       | Active instructions for the model (`''` when paused or unset).                  |
| `customInstructionsSwitch`                                                                               | Domain-blind composer switch slot (visible only when instructions exist).       |
| `getSandboxEnabled()` / `setSandboxEnabled(on)` / `useSandboxEnabled()`                                  | Global execution sandbox preference (`simple-syrup:sandbox`, default `true`).   |
| `sandboxSwitch`                                                                                          | Domain-blind composer switch slot with filled lock / swung-open lock indicator. |
| `getLocationLabel(locale)`                                                                               | The location as words for the model, `''` when unset.                           |
| `usesProvinceLocation`                                                                                   | Whether location is picked as a Chinese province/city (else a country).         |
| `ThemeSetting`, `LocaleSetting`, `LocationSetting`, `CustomInstructionsSetting`                          | Settings rows.                                                                  |

`browserLanguage` is the browser's language tag (`navigator.language`).

## Behavioural invariants

1. **Initial locale.** A saved `simple-syrup:locale` of `zh-CN` or `en-US` wins; otherwise `zh-CN` if
   `browserLanguage` starts with `zh` (case-insensitive), else `en-US`. It is pushed to the spine
   when the slice is created. `setLocale` saves it and pushes it.
2. **Theme.** Saved under `simple-syrup:theme-preference`. `light` or `dark` as saved; anything else
   (including unset) is `system`. `setThemePreference` saves it and notifies subscribers.
3. **Location mode follows the browser, not the UI language.** `usesProvinceLocation` is true when
   `browserLanguage` starts with `zh`.
4. **Location validity.** A location is valid only if its region is a known region code; a `CN`
   location may add a known province, and a city only of that province. Anything else is `null`.
   Non-`CN` locations keep only the region.
5. **Location load.** Saved as JSON under `simple-syrup:location`. Unreadable or invalid → `null`. In
   province mode only a `CN` location with a province is kept; in region mode only `{ region }` is
   kept.
6. **Location save.** `setLocation` stores the validated value (or removes the key for `null` or an
   invalid value) and notifies subscribers.
7. **Location label.** `CN` with locale `zh-CN`: the city name, else the province name, else the
   region name. Otherwise the region's display name in the locale. Unset → `''`.
8. **Custom instructions.** Saved under `simple-syrup:custom-instructions`. Line endings normalize to
   `\n`, leading/trailing whitespace trims, and values exceeding 2,000 characters clamp cleanly.
   Saving blank or whitespace-only text removes the key and returns `''`. Pause/resume state is
   stored under `simple-syrup:custom-instructions-enabled` (`'false'` when paused, removed when
   enabled; unset defaults to `true`). `getEffectiveCustomInstructions()` returns `''` while
   paused without altering the stored text. Changes notify subscribers.
9. **Sandbox mode.** Saved under `simple-syrup:sandbox` (`'false'` when off, removed when on; unset
   defaults to `true`). `sandboxSwitch` emits a `pillIndicator` (green filled lock when on, gray
   swung-open lock when off) for the closed run-menu pill.
10. **Storage unavailable** (the store drops writes): values still change for this session.

## Facts

None. The app reads preferences top-down.

## Ownership notes

- The province/city table (`locationData.ts`) is static data and lives here as the only consumer.
