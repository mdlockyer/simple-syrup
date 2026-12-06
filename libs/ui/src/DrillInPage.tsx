import clsx from 'clsx'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button } from './Button.js'
import { IconArrowLeftOutline16 } from './icons.js'
import styles from './DrillInPage.module.css'

export type DrillInPageProps = {
  readonly backLabel: string
  readonly onBack: () => void
  readonly backDisabled?: boolean
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly action?: ReactNode
  readonly note?: ReactNode
  /**
   * `centered` renders a full-height scrollable stage with a centered 420px column (onboarding
   * sub-pages); `inline` renders inside an existing settings scroll container.
   */
  readonly variant?: 'centered' | 'inline'
  /** Moves initial keyboard focus to the page heading on mount. */
  readonly focusHeading?: boolean
  readonly className?: string
  readonly children: ReactNode
}

/** Standard drill-in sub-page frame: back button, title/description header, body, and optional footnote. */
export const DrillInPage = ({
  backLabel,
  onBack,
  backDisabled = false,
  title,
  description,
  action,
  note,
  variant = 'centered',
  focusHeading = false,
  className,
  children,
}: DrillInPageProps) => {
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (focusHeading) {
      headingRef.current?.focus({ preventScroll: true })
    }
  }, [focusHeading])

  const column = (
    <div
      className={clsx(
        variant === 'centered' ? styles.centeredColumn : styles.inlineColumn,
        styles.enter,
        className
      )}
    >
      <div className={styles.backRow}>
        <Button
          variant="ghost"
          size="s"
          className={styles.backButton}
          icon={<IconArrowLeftOutline16 />}
          disabled={backDisabled}
          onClick={onBack}
        >
          {backLabel}
        </Button>
      </div>
      <header className={styles.header}>
        <div className={styles.headerText}>
          <h1 ref={headingRef} className={styles.title} tabIndex={focusHeading ? -1 : undefined}>
            {title}
          </h1>
          {description ? <p className={styles.description}>{description}</p> : null}
        </div>
        {action ? <div className={styles.headerAction}>{action}</div> : null}
      </header>
      {children}
      {note ? <p className={styles.note}>{note}</p> : null}
    </div>
  )

  if (variant === 'centered') {
    return <div className={styles.centeredStage}>{column}</div>
  }
  return column
}
