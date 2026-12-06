import clsx from 'clsx'
import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react'
import styles from './Button.module.css'

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outlined'
  | 'ghost'
  | 'danger'
  | 'dangerOutlined'
export type ButtonSize = 'l' | 'm' | 's'
export type ButtonShape = 'pill' | 'rounded'

export type ButtonProps = {
  variant?: ButtonVariant
  size?: ButtonSize
  shape?: ButtonShape
  block?: boolean
  loading?: boolean
  icon?: ReactNode
  trailingIcon?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    size = 'l',
    shape = 'pill',
    block = false,
    loading = false,
    disabled = false,
    icon,
    trailingIcon,
    className,
    type = 'button',
    children,
    ...props
  },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={clsx(
        styles.button,
        styles[variant],
        styles[size],
        shape === 'rounded' && styles.rounded,
        block && styles.block,
        className
      )}
      {...props}
    >
      <span className={clsx(styles.content, loading && styles.contentHidden)}>
        {icon}
        {children}
        {trailingIcon}
      </span>
      {loading ? (
        <span className={styles.loadingOverlay} aria-hidden="true">
          <span className={styles.spinner} />
        </span>
      ) : null}
    </button>
  )
})

export type LinkButtonProps = {
  variant?: ButtonVariant
  size?: ButtonSize
  shape?: ButtonShape
  block?: boolean
} & AnchorHTMLAttributes<HTMLAnchorElement>

/** Anchor styled with the same token grammar as Button (for external/navigation links). */
export const LinkButton = ({
  variant = 'outlined',
  size = 'm',
  shape = 'pill',
  block = false,
  className,
  ...props
}: LinkButtonProps) => (
  <a
    className={clsx(
      styles.button,
      styles[variant],
      styles[size],
      shape === 'rounded' && styles.rounded,
      block && styles.block,
      className
    )}
    {...props}
  />
)
