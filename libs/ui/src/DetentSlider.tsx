import clsx from 'clsx'
import styles from './DetentSlider.module.css'

export type DetentSliderProps = {
  readonly min: number
  readonly max: number
  readonly value: number
  readonly onChange: (value: number) => void
  readonly ariaLabel: string
  /** Stretch the track to the container's width instead of its fixed 168px. */
  readonly fill?: boolean
  /** Show the numeric readout beside the track (default `true`). */
  readonly readout?: boolean
  readonly disabled?: boolean
  readonly className?: string
}

/**
 * Stepped numeric slider. The track is split into one segment per step between integer stops
 * (`min..max`), so each detent is the gap between two segments; segments up to the value fill
 * with the accent, and a raised thumb (the `Switch` thumb's colour and shadow) sits on the
 * current detent and glides to the next. An optional tabular-nums readout sits beside the track.
 */
export const DetentSlider = ({
  min,
  max,
  value,
  onChange,
  ariaLabel,
  fill = false,
  readout = true,
  disabled = false,
  className,
}: DetentSliderProps) => {
  const safeMax = Math.max(min, max)
  const span = safeMax - min
  const clamped = Math.min(safeMax, Math.max(min, Math.round(value)))
  const percent = (stop: number) => (span > 0 ? ((stop - min) / span) * 100 : 0)
  // One segment per step; a single-stop slider still draws its (empty) track.
  const segments = Array.from({ length: Math.max(1, span) }, (_, index) => index)

  return (
    <div className={clsx(styles.root, fill && styles.fill, disabled && styles.disabled, className)}>
      <div className={styles.trackWrap}>
        <div className={styles.rail} aria-hidden="true">
          {segments.map((index) => (
            <span
              key={index}
              className={clsx(
                styles.segment,
                span > 0 && min + index < clamped && styles.segmentFilled
              )}
              style={
                span > 0
                  ? {
                      left: `${(index / span) * 100}%`,
                      width: `${100 / span}%`,
                    }
                  : { left: 0, width: '100%' }
              }
            />
          ))}
          <span className={styles.thumb} style={{ left: `${percent(clamped)}%` }} />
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
      {readout ? (
        <span className={styles.readout} aria-hidden="true">
          {clamped}
        </span>
      ) : null}
    </div>
  )
}
