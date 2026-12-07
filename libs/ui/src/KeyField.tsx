import clsx from 'clsx'
import {
  forwardRef,
  useCallback,
  useId,
  useRef,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'
import { IconCheckOutline16, IconEyeOffOutline16, IconEyeOutline16 } from './icons.js'
import { uiMessages } from './messages.js'
import styles from './KeyField.module.css'

export type KeyFieldPhase = 'idle' | 'busy' | 'done'

export type KeyFieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'size' | 'value' | 'onChange'
> & {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly label?: string
  readonly labelAction?: ReactNode
  readonly hint?: string
  readonly error?: string | null
  readonly phase?: KeyFieldPhase
  readonly locked?: boolean
  readonly submitDisabled?: boolean
  readonly actionLabel: string
  readonly busyLabel?: string
  readonly showKeyLabel?: string
  readonly hideKeyLabel?: string
  readonly leading?: ReactNode
  readonly fieldRef?: RefObject<HTMLDivElement>
  readonly containerClassName?: string
}

/**
 * Compact desktop Settings secret/key input with subtle recessed chrome, optional leading
 * icon/mark, reveal toggle, and an inline morphing submit button (`idle` -> `busy` -> `done`).
 */
export const KeyField = forwardRef<HTMLInputElement, KeyFieldProps>(function KeyField(
  {
    id,
    value,
    onChange,
    label,
    labelAction,
    hint,
    error,
    phase = 'idle',
    locked = false,
    submitDisabled = false,
    actionLabel,
    busyLabel,
    showKeyLabel,
    hideKeyLabel,
    leading,
    fieldRef,
    containerClassName,
    className,
    'aria-describedby': describedByProp,
    ...inputProps
  },
  forwardedRef
) {
  const t = uiMessages.useTranslate()
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = hint ? `${inputId}-hint` : undefined
  const errorId = error ? `${inputId}-error` : undefined
  const describedBy = [describedByProp, hintId, errorId].filter(Boolean).join(' ') || undefined

  const [revealed, setRevealed] = useState(false)
  const inputElRef = useRef<HTMLInputElement | null>(null)
  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      inputElRef.current = node
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef) {
        forwardedRef.current = node
      }
    },
    [forwardedRef]
  )

  const hasValue = value.trim().length > 0
  const labelShow = showKeyLabel ?? t('showPassword')
  const labelHide = hideKeyLabel ?? t('hidePassword')
  const isActionDisabled = submitDisabled || locked || phase !== 'idle'

  return (
    <div className={clsx(styles.field, containerClassName)}>
      {label || labelAction ? (
        <div className={styles.labelRow}>
          {label ? (
            <label htmlFor={inputId} className={styles.label}>
              {label}
            </label>
          ) : (
            <span />
          )}
          {labelAction ? <div className={styles.labelAction}>{labelAction}</div> : null}
        </div>
      ) : null}
      {hint ? (
        <div id={hintId} className={styles.hint}>
          {hint}
        </div>
      ) : null}
      <div
        ref={fieldRef}
        className={clsx(styles.box, error && styles.boxError)}
        data-phase={phase}
        data-has-value={hasValue ? 'true' : 'false'}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault()
            inputElRef.current?.focus()
          }
        }}
      >
        {leading ? <span className={styles.leading}>{leading}</span> : null}
        <input
          {...inputProps}
          ref={setInputRef}
          id={inputId}
          type={revealed ? 'text' : 'password'}
          value={value}
          readOnly={locked}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={clsx(styles.input, hasValue && styles.inputMono, className)}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className={styles.trail}>
          {hasValue ? (
            <button
              type="button"
              className={styles.eye}
              aria-label={revealed ? labelHide : labelShow}
              aria-pressed={revealed}
              disabled={locked}
              onClick={() => {
                setRevealed((prev) => !prev)
                inputElRef.current?.focus({ preventScroll: true })
              }}
            >
              {revealed ? <IconEyeOffOutline16 /> : <IconEyeOutline16 />}
            </button>
          ) : null}
          <button
            type="submit"
            className={styles.submit}
            aria-label={phase === 'busy' && busyLabel ? busyLabel : actionLabel}
            aria-busy={phase === 'busy' || undefined}
            disabled={isActionDisabled}
          >
            <span className={clsx(styles.submitLabel, phase !== 'idle' && styles.hidden)}>
              {actionLabel}
            </span>
            {phase === 'busy' ? (
              <span className={styles.submitOverlay} aria-hidden="true">
                <span className={styles.spinner} />
              </span>
            ) : null}
            {phase === 'done' ? (
              <span className={styles.submitOverlay} aria-hidden="true">
                <IconCheckOutline16 />
              </span>
            ) : null}
          </button>
        </span>
      </div>
      {error ? (
        <div id={errorId} role="alert" className={styles.errorRow}>
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  )
})
