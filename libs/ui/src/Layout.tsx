import clsx from 'clsx'
import { forwardRef, useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Button, type ButtonVariant } from './Button.js'
import { IconChevronRightOutline14 } from './icons.js'
import styles from './Layout.module.css'

/** Status line beneath a setting label; `error` styles it in the danger token. */
export type SettingStatus = {
  readonly text: string
  readonly error?: boolean
}

export type SettingsPageHeaderProps = {
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly action?: ReactNode
  readonly className?: string
}

/** Top-of-tab title header anchoring every top-level Settings pane. */
export const SettingsPageHeader = ({
  title,
  description,
  action,
  className,
}: SettingsPageHeaderProps) => (
  <header className={clsx(styles.settingsHeader, className)}>
    <div className={styles.settingsHeaderText}>
      <h1 className={styles.settingsTitle}>{title}</h1>
      {description ? <p className={styles.settingsDescription}>{description}</p> : null}
    </div>
    {action ? <div className={styles.settingsHeaderAction}>{action}</div> : null}
  </header>
)

export type SettingSectionProps = {
  readonly title?: ReactNode
  readonly description?: ReactNode
  readonly action?: ReactNode
  /** Wraps children in a sunken bordered card with inset row padding and hairline dividers. */
  readonly grouped?: boolean
  readonly className?: string
  readonly children?: ReactNode
}

/** Titled Settings section optionally grouping its rows inside an inset sunken card. */
export const SettingSection = ({
  title,
  description,
  action,
  grouped = true,
  className,
  children,
}: SettingSectionProps) => (
  <section className={clsx(styles.settingSection, className)}>
    {title || action ? (
      <div className={styles.settingSectionHeader}>
        {title ? <h2 className={styles.settingSectionTitle}>{title}</h2> : <span />}
        {action ? <div className={styles.settingSectionAction}>{action}</div> : null}
      </div>
    ) : null}
    {description ? <p className={styles.settingSectionDescription}>{description}</p> : null}
    {grouped ? <div className={styles.settingCard}>{children}</div> : children}
  </section>
)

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

export type SettingLinkRowProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  readonly label: ReactNode
  readonly description?: ReactNode
  readonly trailing?: ReactNode
}

/** Full-row clickable Settings navigation/drill-in button with trailing chevron. */
export const SettingLinkRow = forwardRef<HTMLButtonElement, SettingLinkRowProps>(
  function SettingLinkRow({ label, description, trailing, className, ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        className={clsx(styles.settingRow, styles.settingLinkRow, className)}
        {...props}
      >
        <span className={styles.settingText}>
          <span className={styles.settingLabel}>{label}</span>
          {description ? <span className={styles.settingDescription}>{description}</span> : null}
        </span>
        <span className={styles.settingLinkTrailing}>
          {trailing ? <span className={styles.settingLinkMeta}>{trailing}</span> : null}
          <span className={styles.settingLinkChevron} aria-hidden="true">
            <IconChevronRightOutline14 />
          </span>
        </span>
      </button>
    )
  }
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
        size="s"
        shape="rounded"
        disabled={disabled || busy}
        onClick={onOpen}
      >
        {triggerLabel}
      </Button>
    )
  }

  const cancelButton = (
    <Button
      ref={cancelRef}
      variant="outlined"
      size="s"
      shape="rounded"
      disabled={busy}
      onClick={onCancel}
    >
      {cancelLabel}
    </Button>
  )
  const confirmButton = (
    <Button
      variant={confirmVariant}
      size="s"
      shape="rounded"
      loading={busy}
      disabled={busy}
      onClick={onConfirm}
    >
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
