import clsx from 'clsx'
import styles from './DetentSlider.module.css'

export type DetentSliderProps = {
  readonly min: number
  readonly max: number
  readonly value: number
  readonly onChange: (value: number) => void
  readonly ariaLabel: string
  readonly disabled?: boolean
  readonly className?: string
}

/**
 * Stepped numeric slider with visible snap detents at every integer stop (`min..max`)
 * and a tabular-nums numeric readout beside the track.
 */
export const DetentSlider = ({
  min,
  max,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  className,
}: DetentSliderProps) => {
  const safeMax = Math.max(min, max)
  const span = safeMax - min
  const clamped = Math.min(safeMax, Math.max(min, Math.round(value)))
  const pct = span > 0 ? ((clamped - min) / span) * 100 : 0

  const stops: number[] = []
  for (let i = min; i <= safeMax; i += 1) {
    stops.push(i)
  }

  return (
    <div className={clsx(styles.root, disabled && styles.disabled, className)}>
      <div className={styles.trackWrap}>
        <div className={styles.track} aria-hidden="true">
          <div className={styles.fill} style={{ width: `${pct}%` }} />
          <div className={styles.ticks}>
            {stops.map((stop) => {
              const stopPct = span > 0 ? ((stop - min) / span) * 100 : 0
              return (
                <span
                  key={stop}
                  className={clsx(styles.tick, stop <= clamped && styles.tickActive)}
                  style={{ left: `${stopPct}%` }}
                />
              )
            })}
          </div>
        </div>
        <div className={styles.thumbRail} aria-hidden="true">
          <span className={styles.thumb} style={{ left: `${pct}%` }} />
        </div>
        <input
          type="range"
          className={styles.input}
          min={min}
          max={safeMax}
          step={1}
          value={clamped}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-valuemin={min}
          aria-valuemax={safeMax}
          aria-valuenow={clamped}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
      <span className={styles.readout} aria-hidden="true">
        {clamped}
      </span>
    </div>
  )
}
