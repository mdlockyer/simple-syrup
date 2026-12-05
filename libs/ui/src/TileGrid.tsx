import clsx from 'clsx'
import { useEffect, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { hoverGlideItem, useHoverGlide } from './HoverGlide.js'
import styles from './TileGrid.module.css'

export type TileGridProps = {
  /** Change this value to reset the gliding hover highlight (e.g. when a picker opens/closes). */
  readonly resetKey?: string | number
  readonly className?: string
  readonly children: ReactNode
}

/** Centered flex-wrap grid of visual tiles backed by `HoverGlide`. */
export const TileGrid = ({ resetKey, className, children }: TileGridProps) => {
  const glide = useHoverGlide<HTMLDivElement>()
  const reset = glide.reset

  useEffect(() => {
    if (resetKey !== undefined) {
      reset()
    }
  }, [resetKey, reset])

  return (
    <div {...glide.containerProps} className={clsx(glide.surfaceClassName, styles.grid, className)}>
      <div {...glide.indicatorProps} />
      {children}
    </div>
  )
}

export type TileButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  readonly icon: ReactNode
  readonly label: ReactNode
  readonly detail?: ReactNode
  /** `detailed` widens tiles for two-line labels + subtitles while keeping icons aligned. */
  readonly size?: 'compact' | 'detailed'
  readonly iconClassName?: string
  readonly labelClassName?: string
}

/** Single visual tile inside a `TileGrid`. */
export const TileButton = ({
  icon,
  label,
  detail,
  size = 'compact',
  className,
  iconClassName,
  labelClassName,
  ...rest
}: TileButtonProps) => (
  <button
    type="button"
    className={clsx(styles.tile, size === 'detailed' && styles.detailed, className)}
    {...hoverGlideItem()}
    {...rest}
  >
    <span className={clsx(styles.icon, iconClassName)} data-tile-icon="">
      {icon}
    </span>
    {detail !== undefined || size === 'detailed' ? (
      <span className={styles.text} data-tile-label="">
        <span className={clsx(styles.label, labelClassName)}>{label}</span>
        {detail ? <span className={styles.detail}>{detail}</span> : null}
      </span>
    ) : (
      <span className={clsx(styles.label, labelClassName)} data-tile-label="">
        {label}
      </span>
    )}
  </button>
)
