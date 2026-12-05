import clsx from 'clsx'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { IconOpenExternalOutline14 } from './icons.js'
import styles from './GroupedList.module.css'

export type GroupedListProps = {
  readonly className?: string
  readonly children: ReactNode
}

/** Inset bordered card grouping related rows with hairline dividers. */
export const GroupedList = ({ className, children }: GroupedListProps) => (
  <div className={clsx(styles.list, className)}>{children}</div>
)

export type GroupedRowProps = {
  readonly title: ReactNode
  readonly meta?: ReactNode
  readonly action?: ReactNode
  readonly className?: string
}

/** Single row inside a `GroupedList`: title, optional muted metadata, and trailing action. */
export const GroupedRow = ({ title, meta, action, className }: GroupedRowProps) => (
  <div className={clsx(styles.row, className)}>
    <div className={styles.text}>
      <span className={styles.title}>{title}</span>
      {meta ? <span className={styles.meta}>{meta}</span> : null}
    </div>
    {action ? <div className={styles.action}>{action}</div> : null}
  </div>
)

export type GroupedRowActionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  readonly external?: boolean
  readonly children: ReactNode
}

/** Pill-shaped accent ghost action button designed for the trailing slot of a `GroupedRow`. */
export const GroupedRowAction = ({
  external = false,
  className,
  children,
  ...rest
}: GroupedRowActionProps) => (
  <button type="button" className={clsx(styles.rowAction, className)} {...rest}>
    <span>{children}</span>
    {external ? <IconOpenExternalOutline14 /> : null}
  </button>
)
