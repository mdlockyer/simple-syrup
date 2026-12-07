import clsx from 'clsx'
import {
  forwardRef,
  useId,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react'
import { IconButton } from './IconButton.js'
import { IconEyeOffOutline16, IconEyeOutline16 } from './icons.js'
import { uiMessages } from './messages.js'
import styles from './Field.module.css'

export type TextFieldProps = {
  label?: string
  labelAction?: ReactNode
  hint?: string
  error?: string | null
  leading?: ReactNode
  trailing?: ReactNode
  compact?: boolean
  monospace?: boolean
  containerClassName?: string
  boxClassName?: string
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'size'>

/**
 * Accessible text input with visible `<label htmlFor>`, hint placed above the field
 * (never obscured by browser autofill), `aria-describedby`, and `role="alert"` error message.
 */
export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  {
    id,
    label,
    labelAction,
    hint,
    error,
    leading,
    trailing,
    compact = false,
    monospace = false,
    containerClassName,
    boxClassName,
    className,
    'aria-describedby': describedByProp,
    ...props
  },
  ref
) {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = hint ? `${inputId}-hint` : undefined
  const errorId = error ? `${inputId}-error` : undefined
  const describedBy = [describedByProp, hintId, errorId].filter(Boolean).join(' ') || undefined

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
          {labelAction ? <span className={styles.labelAction}>{labelAction}</span> : null}
        </div>
      ) : null}
      {hint ? (
        <div id={hintId} className={styles.hint}>
          {hint}
        </div>
      ) : null}
      <div
        className={clsx(
          styles.box,
          compact && styles.compact,
          error && styles.boxError,
          boxClassName
        )}
      >
        {leading ? <span className={styles.slot}>{leading}</span> : null}
        <input
          ref={ref}
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={clsx(styles.input, monospace && styles.monospace, className)}
          {...props}
        />
        {trailing ? <span className={styles.slot}>{trailing}</span> : null}
      </div>
      {error ? (
        <div id={errorId} role="alert" className={styles.errorRow}>
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  )
})

export type PasswordFieldProps = Omit<TextFieldProps, 'type' | 'trailing'> & {
  showLabel?: string
  hideLabel?: string
  revealed?: boolean
  onRevealedChange?: (revealed: boolean) => void
}

/**
 * Secret / password field with accessible reveal toggle. Preserves clipboard paste
 * and password manager autocomplete per WCAG 3.3.8.
 */
export const PasswordField = forwardRef<HTMLInputElement, PasswordFieldProps>(
  function PasswordField(
    {
      showLabel,
      hideLabel,
      revealed: controlledRevealed,
      onRevealedChange,
      autoComplete = 'off',
      spellCheck = false,
      ...props
    },
    ref
  ) {
    const t = uiMessages.useTranslate()
    const [uncontrolledRevealed, setUncontrolledRevealed] = useState(false)
    const revealed = controlledRevealed ?? uncontrolledRevealed
    const setRevealed = (next: boolean) => {
      setUncontrolledRevealed(next)
      onRevealedChange?.(next)
    }

    const labelShow = showLabel ?? t('showPassword')
    const labelHide = hideLabel ?? t('hidePassword')

    return (
      <TextField
        ref={ref}
        type={revealed ? 'text' : 'password'}
        autoComplete={autoComplete}
        spellCheck={spellCheck}
        trailing={
          <IconButton
            icon={revealed ? <IconEyeOffOutline16 /> : <IconEyeOutline16 />}
            aria-label={revealed ? labelHide : labelShow}
            tooltip={revealed ? labelHide : labelShow}
            onClick={() => setRevealed(!revealed)}
          />
        }
        {...props}
      />
    )
  }
)

export type TextAreaFieldProps = {
  label?: string
  labelAction?: ReactNode
  hint?: string
  error?: string | null
  monospace?: boolean
  containerClassName?: string
  boxClassName?: string
} & TextareaHTMLAttributes<HTMLTextAreaElement>

/**
 * Accessible multiline text field sharing `TextField`'s visible `<label htmlFor>`,
 * persistent above-field hint (`aria-describedby`), focus ring, and `role="alert"` error.
 */
export const TextAreaField = forwardRef<HTMLTextAreaElement, TextAreaFieldProps>(
  function TextAreaField(
    {
      id,
      label,
      labelAction,
      hint,
      error,
      monospace = false,
      rows = 4,
      containerClassName,
      boxClassName,
      className,
      'aria-describedby': describedByProp,
      ...props
    },
    ref
  ) {
    const generatedId = useId()
    const inputId = id ?? generatedId
    const hintId = hint ? `${inputId}-hint` : undefined
    const errorId = error ? `${inputId}-error` : undefined
    const describedBy = [describedByProp, hintId, errorId].filter(Boolean).join(' ') || undefined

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
            {labelAction ? <span className={styles.labelAction}>{labelAction}</span> : null}
          </div>
        ) : null}
        {hint ? (
          <div id={hintId} className={styles.hint}>
            {hint}
          </div>
        ) : null}
        <div
          className={clsx(styles.box, styles.textareaBox, error && styles.boxError, boxClassName)}
        >
          <textarea
            ref={ref}
            id={inputId}
            rows={rows}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            className={clsx(
              styles.input,
              styles.textarea,
              monospace && styles.monospace,
              className
            )}
            {...props}
          />
        </div>
        {error ? (
          <div id={errorId} role="alert" className={styles.errorRow}>
            <span>{error}</span>
          </div>
        ) : null}
      </div>
    )
  }
)
