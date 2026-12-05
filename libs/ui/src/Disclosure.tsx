import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { IconChevronDownOutline14, IconChevronRightOutline14 } from './icons.js'
import styles from './Disclosure.module.css'

export type DisclosureProps = {
  readonly label: ReactNode
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly className?: string
  readonly children: ReactNode
}

/** Accessible collapsible section with a quiet chevron trigger. */
export const Disclosure = ({
  label,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  className,
  children,
}: DisclosureProps) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isOpen = controlledOpen ?? uncontrolledOpen

  const toggle = () => {
    const next = !isOpen
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next)
    }
    onOpenChange?.(next)
  }

  return (
    <div className={clsx(styles.root, className)}>
      <button type="button" className={styles.trigger} aria-expanded={isOpen} onClick={toggle}>
        <span className={styles.icon} aria-hidden="true">
          {isOpen ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </span>
        <span>{label}</span>
      </button>
      {isOpen ? children : null}
    </div>
  )
}
