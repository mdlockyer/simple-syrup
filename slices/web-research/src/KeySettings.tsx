import {
  ActionKeyField,
  Badge,
  Button,
  GroupedList,
  GroupedRow,
  IconKeyOutline16,
  InlineLink,
  SettingInlineConfirm,
  useIsMobile,
  type ActionKeyFieldPhase,
} from '@simple-syrup/lib-ui'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyVerification } from './firecrawl.js'
import type { KeyStore } from './key.js'
import { webResearchMessages } from './messages.js'
import styles from './KeySettings.module.css'

const FIRECRAWL_KEYS_URL = 'https://www.firecrawl.dev/app/api-keys'
const SAVED_HOLD_MS = 650

type KeyFailure =
  | { readonly kind: 'empty' }
  | { readonly kind: 'check'; readonly check: Exclude<KeyVerification, { kind: 'valid' }> }

type KeyEditorPhase =
  | { readonly kind: 'viewing'; readonly verified: boolean; readonly error: KeyFailure | null }
  | { readonly kind: 'testing' }
  | { readonly kind: 'confirmingRemove'; readonly error: KeyFailure | null }
  | { readonly kind: 'clearing' }
  | { readonly kind: 'editing'; readonly draft: string; readonly error: KeyFailure | null }
  | { readonly kind: 'verifying'; readonly draft: string }
  | { readonly kind: 'saved'; readonly draft: string }

const maskFirecrawlKey = (key: string): string => {
  if (key.length <= 8) {
    return '•'.repeat(Math.max(4, key.length))
  }
  const prefix = key.startsWith('fc-') ? key.slice(0, 3) : key.slice(0, 2)
  return `${prefix}${'•'.repeat(10)}${key.slice(-4)}`
}

const failedCheck = (error: unknown): KeyFailure => ({
  kind: 'check',
  check: { kind: 'failed', message: error instanceof Error ? error.message : String(error) },
})

const describeFailure = (
  failure: KeyFailure | null,
  tr: ReturnType<typeof webResearchMessages.useTranslate>
): string | null => {
  if (!failure) {
    return null
  }
  if (failure.kind === 'empty') {
    return tr('firecrawlKeyPlaceholder')
  }
  const { check } = failure
  return check.kind === 'invalid'
    ? tr('firecrawlKeyInvalid')
    : check.kind === 'unreachable'
      ? tr('networkError')
      : tr('keyVerificationFailed', { message: check.message })
}

/** Editor state for the Firecrawl key view; held by the settings window across tab switches. */
export const createUseKeyEditor =
  (keys: KeyStore, verifyKey: (key: string) => Promise<KeyVerification>) => () => {
    const state = useSyncExternalStore(keys.subscribe, keys.getState, keys.getState)
    const apiKey = state.status === 'ready' ? state.apiKey : null
    const [phase, setPhase] = useState<KeyEditorPhase>({
      kind: 'viewing',
      verified: false,
      error: null,
    })
    const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    const clearSavedTimer = useCallback(() => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current)
        savedTimerRef.current = null
      }
    }, [])

    useEffect(() => clearSavedTimer, [clearSavedTimer])

    const setDraft = (draft: string) => {
      clearSavedTimer()
      setPhase((prev) => {
        if (prev.kind === 'editing') {
          const clearError =
            prev.error?.kind === 'empty' ? Boolean(draft.trim()) : prev.error !== null
          return { kind: 'editing', draft, error: clearError ? null : prev.error }
        }
        return { kind: 'editing', draft, error: null }
      })
    }

    const startEdit = () => {
      clearSavedTimer()
      setPhase({ kind: 'editing', draft: '', error: null })
    }
    const cancelEdit = () => {
      clearSavedTimer()
      setPhase({ kind: 'viewing', verified: false, error: null })
    }
    const openRemoveConfirm = () => {
      clearSavedTimer()
      setPhase({ kind: 'confirmingRemove', error: null })
    }
    const cancelRemoveConfirm = () => {
      clearSavedTimer()
      setPhase({ kind: 'viewing', verified: false, error: null })
    }

    const submit = async () => {
      const rawDraft = phase.kind === 'editing' ? phase.draft : ''
      const trimmed = rawDraft.trim()
      if (!trimmed) {
        setPhase({ kind: 'editing', draft: rawDraft, error: { kind: 'empty' } })
        return
      }
      if (phase.kind === 'verifying' || phase.kind === 'saved') {
        return
      }
      clearSavedTimer()
      setPhase({ kind: 'verifying', draft: rawDraft })
      try {
        const result = await verifyKey(trimmed)
        if (result.kind !== 'valid') {
          setPhase({ kind: 'editing', draft: rawDraft, error: { kind: 'check', check: result } })
          return
        }
        await keys.setApiKey(trimmed)
        setPhase({ kind: 'saved', draft: rawDraft })
        savedTimerRef.current = setTimeout(() => {
          savedTimerRef.current = null
          setPhase({ kind: 'viewing', verified: true, error: null })
        }, SAVED_HOLD_MS)
      } catch (error) {
        setPhase({ kind: 'editing', draft: rawDraft, error: failedCheck(error) })
      }
    }

    const testExisting = async () => {
      if (!apiKey || phase.kind === 'testing' || phase.kind === 'clearing') {
        return
      }
      clearSavedTimer()
      setPhase({ kind: 'testing' })
      try {
        const result = await verifyKey(apiKey)
        if (result.kind === 'valid') {
          setPhase({ kind: 'viewing', verified: true, error: null })
        } else {
          setPhase({ kind: 'viewing', verified: false, error: { kind: 'check', check: result } })
        }
      } catch (error) {
        setPhase({ kind: 'viewing', verified: false, error: failedCheck(error) })
      }
    }

    const clear = async () => {
      if (phase.kind === 'clearing') {
        return
      }
      clearSavedTimer()
      setPhase({ kind: 'clearing' })
      try {
        await keys.setApiKey(null)
        setPhase({ kind: 'viewing', verified: false, error: null })
      } catch (error) {
        setPhase({ kind: 'viewing', verified: false, error: failedCheck(error) })
      }
    }

    return {
      apiKey,
      phase,
      setDraft,
      startEdit,
      cancelEdit,
      openRemoveConfirm,
      cancelRemoveConfirm,
      submit,
      testExisting,
      clear,
    }
  }

export type KeyEditor = ReturnType<ReturnType<typeof createUseKeyEditor>>

export const KeySettings = ({
  editor,
  openExternal,
}: {
  readonly editor: KeyEditor
  readonly openExternal?: (url: string) => void | Promise<void>
}) => {
  const tr = webResearchMessages.useTranslate()
  const isMobile = useIsMobile()
  const { apiKey, phase } = editor
  const editing = phase.kind === 'editing' || phase.kind === 'verifying' || phase.kind === 'saved'
  const showField = editing || !apiKey
  const draft = editing ? phase.draft : ''
  const verifying = phase.kind === 'verifying'
  const saved = phase.kind === 'saved'
  const testing = phase.kind === 'testing'
  const clearing = phase.kind === 'clearing'
  const verified = phase.kind === 'viewing' && phase.verified
  const fieldPhase: ActionKeyFieldPhase = verifying ? 'busy' : saved ? 'done' : 'idle'
  const errorMessage = describeFailure(
    phase.kind === 'editing' || phase.kind === 'viewing' || phase.kind === 'confirmingRemove'
      ? phase.error
      : null,
    tr
  )

  const handleOpenConsole = () => {
    if (openExternal) {
      void openExternal(FIRECRAWL_KEYS_URL)
      return
    }
    window.open(FIRECRAWL_KEYS_URL, '_blank', 'noopener,noreferrer')
  }

  return (
    <section className={styles.section}>
      <div className={styles.sectionHeader}>
        <span>{tr('firecrawlKeyLabel')}</span>
        <InlineLink tone="accent" external onClick={handleOpenConsole}>
          {tr('consoleAction')}
        </InlineLink>
      </div>
      <p className={styles.description}>{tr('firecrawlKeyDescription')}</p>

      {showField ? (
        <form
          className={styles.form}
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void editor.submit()
          }}
        >
          <ActionKeyField
            value={draft}
            onChange={(next) => editor.setDraft(next)}
            phase={fieldPhase}
            error={Boolean(errorMessage)}
            locked={verifying || saved}
            submitDisabled={!draft.trim() || verifying || saved}
            submitLabel={verifying ? tr('keyVerifying') : tr('save')}
            showKeyLabel={tr('keyShow')}
            hideKeyLabel={tr('keyHide')}
            placeholder={tr('firecrawlKeyPlaceholder')}
            autoFocus={Boolean(apiKey) && editing && !isMobile}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && apiKey) {
                event.stopPropagation()
                editor.cancelEdit()
              }
            }}
          />
          {errorMessage ? (
            <div className={styles.statusError} role="alert">
              {errorMessage}
            </div>
          ) : !apiKey ? (
            <div className={styles.caption}>{tr('firecrawlKeyKeylessStatus')}</div>
          ) : null}
          {apiKey ? (
            <div className={styles.actions}>
              <Button
                variant="outlined"
                size="s"
                disabled={verifying || saved}
                onClick={editor.cancelEdit}
              >
                {tr('cancel')}
              </Button>
            </div>
          ) : null}
        </form>
      ) : (
        <>
          <GroupedList>
            <GroupedRow
              title={
                <span className={styles.savedIdentity}>
                  <span className={styles.savedIcon} aria-hidden="true">
                    <IconKeyOutline16 />
                  </span>
                  <span className={styles.savedMask}>{maskFirecrawlKey(apiKey)}</span>
                </span>
              }
              action={verified ? <Badge tone="success">{tr('keyVerified')}</Badge> : undefined}
            />
          </GroupedList>
          {errorMessage ? (
            <div className={styles.statusError} role="alert">
              {errorMessage}
            </div>
          ) : null}
          <div className={styles.actions}>
            <Button
              variant="outlined"
              size="m"
              disabled={testing || clearing}
              onClick={editor.startEdit}
            >
              {tr('keyChange')}
            </Button>
            <Button
              variant="outlined"
              size="m"
              loading={testing}
              disabled={testing || clearing}
              onClick={() => void editor.testExisting()}
            >
              {testing ? tr('keyVerifying') : tr('keyTest')}
            </Button>
            <SettingInlineConfirm
              confirming={phase.kind === 'confirmingRemove' || clearing}
              align="start"
              triggerLabel={tr('keyRemove')}
              confirmLabel={tr('keyRemoveConfirm')}
              cancelLabel={tr('cancel')}
              disabled={testing}
              busy={clearing}
              onOpen={editor.openRemoveConfirm}
              onCancel={editor.cancelRemoveConfirm}
              onConfirm={() => void editor.clear()}
            />
          </div>
        </>
      )}
    </section>
  )
}
