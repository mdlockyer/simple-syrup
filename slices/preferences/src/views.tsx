import {
  Button,
  IconDarkOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  RadioCardGroup,
  Select,
  SettingRow,
  TextAreaField,
} from '@deepseek-chat/lib-ui'
import { useLocale } from '@deepseek-chat/spine/i18n'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { getRegionName, provinces, regionCodes } from './location.js'
import { preferencesMessages } from './messages.js'
import {
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  type Preferences,
  type ThemePreference,
} from './preferences.js'
import styles from './preferences.module.css'

const CHAR_COUNTER_THRESHOLD = 1_500
const STATUS_DISMISS_MS = 2_500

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

  const ThemeSetting = () => {
    const t = preferencesMessages.useTranslate()
    const themePreference = useThemePreference()
    const label = t('themeLabel')
    return (
      <div className={styles.theme}>
        <div className={styles.themeLabel}>{label}</div>
        <RadioCardGroup
          ariaLabel={label}
          className={styles.themeOptions}
          value={themePreference}
          options={themeOptions.map((option) => ({
            value: option.value,
            label: t(option.label),
            icon: option.icon,
          }))}
          onChange={preferences.setThemePreference}
        />
      </div>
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
    const saved = useCustomInstructions()
    const [draft, setDraft] = useState(saved)
    const [status, setStatus] = useState<'saved' | 'cleared' | null>(null)
    const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    useEffect(() => {
      setDraft(saved)
    }, [saved])

    useEffect(
      () => () => {
        if (statusTimerRef.current !== null) {
          clearTimeout(statusTimerRef.current)
        }
      },
      []
    )

    const announceStatus = (next: 'saved' | 'cleared') => {
      if (statusTimerRef.current !== null) {
        clearTimeout(statusTimerRef.current)
      }
      setStatus(next)
      statusTimerRef.current = setTimeout(() => {
        statusTimerRef.current = null
        setStatus(null)
      }, STATUS_DISMISS_MS)
    }

    const normalizedDraft = draft.replace(/\r\n?/g, '\n').trim()
    const isDirty = normalizedDraft !== saved
    const showCounter = draft.length >= CHAR_COUNTER_THRESHOLD
    const atLimit = draft.length >= MAX_CUSTOM_INSTRUCTIONS_CHARS

    const saveDraft = () => {
      if (!isDirty) {
        return
      }
      preferences.setCustomInstructions(draft)
      setDraft(preferences.getCustomInstructions())
      announceStatus(normalizedDraft ? 'saved' : 'cleared')
    }

    const clearDraft = () => {
      setDraft('')
      if (saved) {
        preferences.setCustomInstructions('')
        announceStatus('cleared')
      } else {
        setStatus(null)
      }
    }

    return (
      <SettingRow stack className={styles.instructionsRow}>
        <TextAreaField
          label={t('customInstructionsLabel')}
          hint={t('customInstructionsHint')}
          placeholder={t('customInstructionsPlaceholder')}
          rows={4}
          maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            if (status !== null) {
              setStatus(null)
            }
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && isDirty) {
              event.preventDefault()
              saveDraft()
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
          <div className={styles.instructionsActions}>
            {saved.length > 0 || draft.length > 0 ? (
              <Button variant="outlined" size="m" onClick={clearDraft}>
                {t('customInstructionsClear')}
              </Button>
            ) : null}
            <Button variant="primary" size="m" disabled={!isDirty} onClick={saveDraft}>
              {t('customInstructionsSave')}
            </Button>
          </div>
        </div>
      </SettingRow>
    )
  }

  return {
    useThemePreference,
    useLocation,
    useCustomInstructions,
    ThemeSetting,
    LocaleSetting,
    LocationSetting,
    CustomInstructionsSetting,
  }
}
