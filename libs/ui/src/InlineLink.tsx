import clsx from 'clsx'
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { IconOpenExternalOutline14 } from './icons.js'
import styles from './InlineLink.module.css'

export type InlineLinkTone = 'muted' | 'accent'

export type InlineLinkProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  readonly tone?: InlineLinkTone
  /** Appends the external-link icon after the label. */
  readonly external?: boolean
  readonly children: ReactNode
}

/** Quiet inline text-style action button, optionally styled in the accent tone or with an external icon. */
export const InlineLink = forwardRef<HTMLButtonElement, InlineLinkProps>(function InlineLink(
  { tone = 'muted', external = false, className, children, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      className={clsx(styles.inlineLink, tone === 'accent' && styles.accent, className)}
      {...rest}
    >
      {children}
      {external ? <IconOpenExternalOutline14 /> : null}
    </button>
  )
})
