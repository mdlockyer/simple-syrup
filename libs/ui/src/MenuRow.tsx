import clsx from 'clsx'
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { IconCheckOutline16 } from './icons.js'
import styles from './MenuRow.module.css'

export type MenuRowProps = {
  /** 18px leading glyph slot. */
  readonly icon?: ReactNode
  readonly label: ReactNode
  /** Second line under the label, in caption type. */
  readonly description?: ReactNode
  /** Content at the row's end: a shortcut, a chevron, a count. */
  readonly trailing?: ReactNode
  /** Marks the row as the current choice with a trailing check and `aria-current="true"`. */
  readonly selected?: boolean
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>

/**
 * One row of a menu surface (`MorphMenu`, `Popover`): a native button with an optional icon,
 * a label with an optional description, and trailing content. Rows carry `data-menu-row`, so
 * `handleMenuRowKey` moves between them with the arrow keys; give other row controls in the same
 * menu (a `Switch`, say) the same attribute to join them.
 */
export const MenuRow = forwardRef<HTMLButtonElement, MenuRowProps>(function MenuRow(
  { icon, label, description, trailing, selected, className, type = 'button', ...props },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      data-menu-row=""
      aria-current={selected ? 'true' : undefined}
      className={clsx(styles.row, description !== undefined && styles.tall, className)}
      {...props}
    >
      {icon ? (
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className={styles.text}>
        <span className={styles.label}>{label}</span>
        {description !== undefined ? (
          <span className={styles.description}>{description}</span>
        ) : null}
      </span>
      {trailing ? <span className={styles.trailing}>{trailing}</span> : null}
      {selected ? (
        <span className={styles.check} aria-hidden="true">
          <IconCheckOutline16 />
        </span>
      ) : null}
    </button>
  )
})

export type MenuRowDirection = 1 | -1 | 'first' | 'last'

/** Moves focus between a container's enabled `data-menu-row` buttons, wrapping at the ends. */
export const focusMenuRow = (container: HTMLElement | null, direction: MenuRowDirection) => {
  if (!container) {
    return
  }
  const rows = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[data-menu-row]:not(:disabled)')
  )
  if (rows.length === 0) {
    return
  }
  if (direction === 'first') {
    rows[0]?.focus()
    return
  }
  if (direction === 'last') {
    rows.at(-1)?.focus()
    return
  }
  const active = document.activeElement
  const activeIndex = active instanceof HTMLButtonElement ? rows.indexOf(active) : -1
  const nextIndex =
    activeIndex === -1
      ? direction === 1
        ? 0
        : rows.length - 1
      : (activeIndex + direction + rows.length) % rows.length
  rows[nextIndex]?.focus()
}

/** Inputs that own some arrow keys: a range owns all four, a text field owns Home and End. */
const ownsKey = (target: EventTarget | null, key: string) => {
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) {
    return false
  }
  if (target instanceof HTMLInputElement && target.type === 'range') {
    return true
  }
  return key === 'Home' || key === 'End'
}

/**
 * Arrow / Home / End navigation between a menu's rows; returns true when it moved focus (call
 * `preventDefault` then). Leaves keys to a focused slider, and Home / End to a focused text field,
 * whose ArrowDown moves to the first row.
 */
export const handleMenuRowKey = (
  container: HTMLElement | null,
  event: { readonly key: string; readonly target: EventTarget | null }
): boolean => {
  if (ownsKey(event.target, event.key)) {
    return false
  }
  const direction: MenuRowDirection | null =
    event.key === 'ArrowDown'
      ? 1
      : event.key === 'ArrowUp'
        ? -1
        : event.key === 'Home'
          ? 'first'
          : event.key === 'End'
            ? 'last'
            : null
  if (direction === null) {
    return false
  }
  focusMenuRow(container, direction)
  return true
}
