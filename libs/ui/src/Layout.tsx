import clsx from 'clsx'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button, type ButtonVariant } from './Button.js'
import styles from './Layout.module.css'

/** Status line beneath a setting label; `error` styles it in the danger token. */
export type SettingStatus = {
  readonly text: string
  readonly error?: boolean
}

export type SettingGroupProps = {
  className?: string
  children?: ReactNode
}

/** Vertical container separating stacked `SettingRow` items with hairline dividers. */
export const SettingGroup = ({ className, children }: SettingGroupProps) => (
  <div className={clsx(styles.settingGroup, className)}>{children}</div>
)

export type SettingRowProps = {
  label?: ReactNode
  description?: ReactNode
  status?: SettingStatus | null
  action?: ReactNode
  /** Stacks body/action vertically below the label (used for card groups or secret editors). */
  stack?: boolean
  className?: string
  children?: ReactNode
}

export const SettingRow = ({
  label,
  description,
  status = null,
  action,
  stack = false,
  className,
  children,
}: SettingRowProps) => (
  <div className={clsx(styles.settingRow, stack && styles.settingRowStack, className)}>
    {label || status || description ? (
      <div className={styles.settingText}>
        {label ? <div className={styles.settingLabel}>{label}</div> : null}
        {status ? (
          <div
            role={status.error ? 'alert' : 'status'}
            aria-live={status.error ? 'assertive' : 'polite'}
            className={clsx(styles.settingDescription, status.error && styles.settingError)}
          >
            {status.text}
          </div>
        ) : description ? (
          <div className={styles.settingDescription}>{description}</div>
        ) : null}
      </div>
    ) : null}
    {children}
    {action ? <div className={styles.settingAction}>{action}</div> : null}
  </div>
)

export type SettingInlineConfirmProps = {
  confirming: boolean
  triggerLabel: string
  confirmLabel: string
  cancelLabel: string
  triggerVariant?: ButtonVariant
  confirmVariant?: ButtonVariant
  /** Alignment of the trigger in its row so Cancel occupies the trigger slot and prevents double-click slips. */
  align?: 'end' | 'start'
  disabled?: boolean
  busy?: boolean
  onOpen: () => void
  onConfirm: () => void
  onCancel: () => void
}

/** Inline two-step destructive confirmation inside a settings row. Quiet at rest; slip-safe on expand. */
export const SettingInlineConfirm = ({
  confirming,
  triggerLabel,
  confirmLabel,
  cancelLabel,
  triggerVariant = 'outlined',
  confirmVariant = 'danger',
  align = 'end',
  disabled = false,
  busy = false,
  onOpen,
  onConfirm,
  onCancel,
}: SettingInlineConfirmProps) => {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const prevConfirmingRef = useRef(confirming)

  useEffect(() => {
    const prev = prevConfirmingRef.current
    prevConfirmingRef.current = confirming
    if (confirming && !prev) {
      cancelRef.current?.focus()
    } else if (!confirming && prev) {
      triggerRef.current?.focus()
    }
  }, [confirming])

  if (!confirming) {
    return (
      <Button
        ref={triggerRef}
        variant={triggerVariant}
        size="m"
        disabled={disabled || busy}
        onClick={onOpen}
      >
        {triggerLabel}
      </Button>
    )
  }

  const cancelButton = (
    <Button ref={cancelRef} variant="outlined" size="m" disabled={busy} onClick={onCancel}>
      {cancelLabel}
    </Button>
  )
  const confirmButton = (
    <Button variant={confirmVariant} size="m" loading={busy} disabled={busy} onClick={onConfirm}>
      {confirmLabel}
    </Button>
  )

  return (
    <div className={styles.inlineConfirm}>
      {align === 'end' ? (
        <>
          {confirmButton}
          {cancelButton}
        </>
      ) : (
        <>
          {cancelButton}
          {confirmButton}
        </>
      )}
    </div>
  )
}

export type PanelHeaderProps = {
  title: ReactNode
  subtitle?: ReactNode
  leading?: ReactNode
  actions?: ReactNode
  className?: string
}

/** Standardized side-panel top chrome bar with desktop window drag-region support. */
export const PanelHeader = ({ title, subtitle, leading, actions, className }: PanelHeaderProps) => (
  <header className={clsx(styles.panelHeader, className)} data-tauri-drag-region="">
    <div className={styles.panelHeaderMain} data-tauri-drag-region="">
      {leading}
      <div className={styles.panelHeaderText}>
        <div className={styles.panelTitle}>{title}</div>
        {subtitle ? <div className={styles.panelSubtitle}>{subtitle}</div> : null}
      </div>
    </div>
    {actions ? <div className={styles.panelActions}>{actions}</div> : null}
  </header>
)
