import {
  IconDarkOutline16,
  IconEditOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconShieldOffOutline14,
  IconShieldOutline14,
  SegmentedControl,
  Select,
  SettingInlineConfirm,
  SettingRow,
  Switch,
  TextAreaField,
} from '@simple-syrup/lib-ui'
import { useLocale, type Locale } from '@simple-syrup/spine/i18n'
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { getRegionName, provinces, regionCodes } from './location.js'
import { preferencesMessages } from './messages.js'
import {
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  type Preferences,
  type ThemePreference,
} from './preferences.js'
import styles from './preferences.module.css'

const CHAR_COUNTER_THRESHOLD = 1_500
const AUTO_SAVE_DEBOUNCE_MS = 500
const STATUS_DISMISS_MS = 2_500

const normalizeDraft = (raw: string): string => {
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  return normalized.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
    ? normalized.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS).trimEnd()
    : normalized
}

type MessageKey = Parameters<typeof preferencesMessages.translate>[1]

const themeOptions: { value: ThemePreference; label: MessageKey; icon: ReactNode }[] = [
  { value: 'light', label: 'themeLight', icon: <IconLightOutline16 /> },
  { value: 'dark', label: 'themeDark', icon: <IconDarkOutline16 /> },
  { value: 'system', label: 'themeSystem', icon: <IconFollowsystemOutline16 /> },
]

export const createViews = (preferences: Preferences) => {
  const useThemePreference = () =>
    useSyncExternalStore(
      preferences.subscribe,
      preferences.getThemePreference,
      preferences.getThemePreference
    )
  const useLocation = () =>
    useSyncExternalStore(preferences.subscribe, preferences.getLocation, preferences.getLocation)
  const useCustomInstructions = () =>
    useSyncExternalStore(
      preferences.subscribe,
      preferences.getCustomInstructions,
      preferences.getCustomInstructions
    )
  const useCustomInstructionsEnabled = () =>
    useSyncExternalStore(
      preferences.subscribe,
      preferences.getCustomInstructionsEnabled,
      preferences.getCustomInstructionsEnabled
    )
  const useSandboxEnabled = () =>
    useSyncExternalStore(
      preferences.subscribe,
      preferences.getSandboxEnabled,
      preferences.getSandboxEnabled
    )

  const customInstructionsSwitch = {
    id: 'custom-instructions',
    icon: <IconEditOutline16 />,
    label: (locale: Locale) => preferencesMessages.translate(locale, 'customInstructionsLabel'),
    isVisible: () => preferences.getCustomInstructions().length > 0,
    isChecked: () => preferences.getCustomInstructionsEnabled(),
    subscribe: preferences.subscribe,
    onToggle: () =>
      preferences.setCustomInstructionsEnabled(!preferences.getCustomInstructionsEnabled()),
  } as const

  const sandboxSwitch = {
    id: 'sandbox',
    icon: <IconShieldOutline14 />,
    label: (locale: Locale) => preferencesMessages.translate(locale, 'sandboxLabel'),
    pillIndicator: (locale: Locale) =>
      preferences.getSandboxEnabled()
        ? {
            icon: <IconShieldOutline14 />,
            label: preferencesMessages.translate(locale, 'sandboxOnStatus'),
            tone: 'success' as const,
          }
        : {
            icon: <IconShieldOffOutline14 />,
            label: preferencesMessages.translate(locale, 'sandboxOffStatus'),
            tone: 'muted' as const,
          },
    isVisible: () => true,
    isChecked: () => preferences.getSandboxEnabled(),
    subscribe: preferences.subscribe,
    onToggle: () => preferences.setSandboxEnabled(!preferences.getSandboxEnabled()),
  } as const

  const ThemeSetting = () => {
    const t = preferencesMessages.useTranslate()
    const themePreference = useThemePreference()
    const label = t('themeLabel')
    return (
      <SettingRow
        label={label}
        action={
          <SegmentedControl
            ariaLabel={label}
            size="md"
            value={themePreference}
            options={themeOptions.map((option) => ({
              value: option.value,
              label: (
                <span className={styles.themeSegmentLabel}>
                  <span className={styles.themeSegmentIcon} aria-hidden="true">
                    {option.icon}
                  </span>
                  <span>{t(option.label)}</span>
                </span>
              ),
            }))}
            onChange={preferences.setThemePreference}
          />
        }
      />
    )
  }

  const LocaleSetting = () => {
    const t = preferencesMessages.useTranslate()
    const locale = useLocale()
    return (
      <SettingRow
        label={t('localeLabel')}
        action={
          <Select
            ariaLabel={t('localeLabel')}
            value={locale}
            options={[
              { value: 'zh-CN', label: t('localeZhCN'), lang: 'zh-CN' },
              { value: 'en-US', label: t('localeEnUS'), lang: 'en' },
            ]}
            onChange={preferences.setLocale}
          />
        }
      />
    )
  }

  const LocationSetting = () => {
    const t = preferencesMessages.useTranslate()
    const locale = useLocale()
    const location = useLocation()
    const province =
      location?.region === 'CN'
        ? provinces.find((item) => item.code === location.province)
        : undefined

    return (
      <SettingRow
        label={t('locationLabel')}
        className={styles.locationCell}
        action={
          <div className={styles.locationSelectors}>
            {preferences.usesProvinceLocation ? (
              <>
                <Select
                  ariaLabel={t('locationProvince')}
                  className={styles.provinceSelect}
                  value={province?.code ?? ''}
                  placeholder={t('locationProvince')}
                  options={provinces.map((item) => ({ value: item.code, label: item.name }))}
                  onChange={(value) => {
                    if (value !== province?.code) {
                      preferences.setLocation({ region: 'CN', province: value })
                    }
                  }}
                />
                <Select
                  ariaLabel={t('locationCity')}
                  className={styles.citySelect}
                  value={province ? (location?.city ?? '') : ''}
                  disabled={!province?.cities.length}
                  placeholder={t('locationCity')}
                  options={
                    province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
                  }
                  onChange={(value) => {
                    if (province) {
                      preferences.setLocation({
                        region: 'CN',
                        province: province.code,
                        city: value,
                      })
                    }
                  }}
                />
              </>
            ) : (
              <Select
                ariaLabel={t('locationRegion')}
                className={styles.regionSelect}
                value={location?.region ?? ''}
                placeholder={t('locationRegion')}
                options={regionCodes
                  .map((code) => ({ value: code, label: getRegionName(code, locale) }))
                  .sort((a, b) => a.label.localeCompare(b.label, locale))}
                onChange={(value) => preferences.setLocation({ region: value })}
              />
            )}
          </div>
        }
      />
    )
  }

  const CustomInstructionsSetting = () => {
    const t = preferencesMessages.useTranslate()
    const textareaId = useId()
    const hintId = `${textareaId}-hint`
    const saved = useCustomInstructions()
    const enabled = useCustomInstructionsEnabled()
    const [draft, setDraft] = useState(saved)
    const [confirmingClear, setConfirmingClear] = useState(false)
    const [status, setStatus] = useState<'saved' | 'cleared' | null>(null)
    const draftRef = useRef(draft)
    const lastSavedRef = useRef(saved)
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    const clearSaveTimer = useCallback(() => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
    }, [])

    const announceStatus = useCallback((next: 'saved' | 'cleared') => {
      if (statusTimerRef.current !== null) {
        clearTimeout(statusTimerRef.current)
      }
      setStatus(next)
      statusTimerRef.current = setTimeout(() => {
        statusTimerRef.current = null
        setStatus(null)
      }, STATUS_DISMISS_MS)
    }, [])

    const flushDraft = useCallback(
      (options?: { readonly silent?: boolean }) => {
        clearSaveTimer()
        const raw = draftRef.current
        const normalized = normalizeDraft(raw)
        if (normalized === preferences.getCustomInstructions()) {
          return
        }
        preferences.setCustomInstructions(raw)
        const stored = preferences.getCustomInstructions()
        lastSavedRef.current = stored
        if (!options?.silent) {
          announceStatus(stored ? 'saved' : 'cleared')
        }
      },
      [announceStatus, clearSaveTimer]
    )

    useEffect(() => {
      if (saved === lastSavedRef.current) {
        return
      }
      lastSavedRef.current = saved
      if (normalizeDraft(draftRef.current) !== saved) {
        clearSaveTimer()
        draftRef.current = saved
        setDraft(saved)
      }
    }, [saved, clearSaveTimer])

    useEffect(() => {
      const onBeforeUnload = () => {
        flushDraft({ silent: true })
      }
      window.addEventListener('beforeunload', onBeforeUnload)
      return () => {
        window.removeEventListener('beforeunload', onBeforeUnload)
        flushDraft({ silent: true })
        if (statusTimerRef.current !== null) {
          clearTimeout(statusTimerRef.current)
        }
      }
    }, [flushDraft])

    const paused = saved.length > 0 && !enabled
    const showSwitch = saved.length > 0 || !enabled
    const showCounter = draft.length >= CHAR_COUNTER_THRESHOLD
    const atLimit = draft.length >= MAX_CUSTOM_INSTRUCTIONS_CHARS

    const confirmClear = () => {
      clearSaveTimer()
      draftRef.current = ''
      setDraft('')
      setConfirmingClear(false)
      const hadSaved = preferences.getCustomInstructions().length > 0
      preferences.setCustomInstructions('')
      preferences.setCustomInstructionsEnabled(true)
      lastSavedRef.current = ''
      if (hadSaved) {
        announceStatus('cleared')
      } else {
        setStatus(null)
      }
    }

    return (
      <SettingRow stack className={styles.instructionsRow}>
        <div className={styles.instructionsHeader}>
          <div className={styles.instructionsTitleGroup}>
            <label htmlFor={textareaId} className={styles.instructionsLabel}>
              {t('customInstructionsLabel')}
            </label>
            <div id={hintId} className={styles.instructionsHint}>
              {paused ? t('customInstructionsPausedHint') : t('customInstructionsHint')}
            </div>
          </div>
          {showSwitch ? (
            <Switch
              checked={enabled}
              aria-label={t('customInstructionsToggleLabel')}
              onChange={preferences.setCustomInstructionsEnabled}
            />
          ) : null}
        </div>
        <TextAreaField
          id={textareaId}
          aria-describedby={hintId}
          boxClassName={paused ? styles.instructionsPaused : undefined}
          placeholder={t('customInstructionsPlaceholder')}
          rows={4}
          maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
          value={draft}
          onChange={(event) => {
            const next = event.target.value
            draftRef.current = next
            setDraft(next)
            if (confirmingClear) {
              setConfirmingClear(false)
            }
            if (status !== null) {
              setStatus(null)
            }
            clearSaveTimer()
            saveTimerRef.current = setTimeout(() => {
              saveTimerRef.current = null
              flushDraft()
            }, AUTO_SAVE_DEBOUNCE_MS)
          }}
          onBlur={() => {
            flushDraft()
            const stored = preferences.getCustomInstructions()
            if (draftRef.current !== stored) {
              draftRef.current = stored
              setDraft(stored)
            }
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              flushDraft()
            }
          }}
        />
        <div className={styles.instructionsFooter}>
          <div className={styles.instructionsMeta}>
            <span className={styles.instructionsStatus} role="status" aria-live="polite">
              {status === 'saved'
                ? t('customInstructionsSaved')
                : status === 'cleared'
                  ? t('customInstructionsCleared')
                  : ''}
            </span>
            {showCounter ? (
              <span className={styles.instructionsCount} data-limit={atLimit ? '' : undefined}>
                {t('customInstructionsCount', {
                  count: draft.length,
                  limit: MAX_CUSTOM_INSTRUCTIONS_CHARS,
                })}
              </span>
            ) : null}
          </div>
          {saved.length > 0 || draft.length > 0 ? (
            <div className={styles.instructionsActions}>
              <SettingInlineConfirm
                confirming={confirmingClear}
                triggerLabel={t('customInstructionsClear')}
                confirmLabel={t('customInstructionsClearConfirm')}
                cancelLabel={t('cancel')}
                onOpen={() => setConfirmingClear(true)}
                onCancel={() => setConfirmingClear(false)}
                onConfirm={confirmClear}
              />
            </div>
          ) : null}
        </div>
      </SettingRow>
    )
  }

  return {
    useThemePreference,
    useLocation,
    useCustomInstructions,
    useCustomInstructionsEnabled,
    useSandboxEnabled,
    customInstructionsSwitch,
    sandboxSwitch,
    ThemeSetting,
    LocaleSetting,
    LocationSetting,
    CustomInstructionsSetting,
  }
}
