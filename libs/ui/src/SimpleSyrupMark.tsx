/** Primary Simple Syrup Drop Cursor path (standard cut, 24 px and up, 7-unit cut-out strokes). */
export const DROP_MARK_PATH =
  'M60 10C60 10 24 52 24 77A36 36 0 0 0 96 77C96 52 60 10 60 10ZM47.37 63.42L59.37 74.42A3.5 3.5 0 0 1 59.37 79.58L47.37 90.58A3.5 3.5 0 0 1 42.63 85.42L51.82 77L42.63 68.58A3.5 3.5 0 0 1 47.37 63.42ZM63 86.5H77A3.5 3.5 0 0 1 77 93.5H63A3.5 3.5 0 0 1 63 86.5Z'

/** Small Simple Syrup Drop Cursor path (below 24 px, 9-unit cut-out strokes, wider chevron). */
export const DROP_MARK_16_PATH =
  'M60 10C60 10 24 52 24 77A36 36 0 0 0 96 77C96 52 60 10 60 10ZM47.18 60.82L60.18 73.82A4.5 4.5 0 0 1 60.18 80.18L47.18 93.18A4.5 4.5 0 0 1 40.82 86.82L50.64 77L40.82 67.18A4.5 4.5 0 0 1 47.18 60.82ZM64 86.5H77A4.5 4.5 0 0 1 77 95.5H64A4.5 4.5 0 0 1 64 86.5Z'

export type SimpleSyrupMarkProps = {
  /** Pixel size when sized inline; omit when sizing via `className` (uses standard cut). */
  readonly height?: number
  readonly className?: string
}

/**
 * Simple Syrup Drop Cursor brand mark.
 * Prompt and cursor are true holes via `fillRule="evenodd"`, so any underlying surface shows
 * through cleanly. Uses the 16 px cut below 24 px and the standard cut at 24 px and up.
 */
export const SimpleSyrupMark = ({ height, className }: SimpleSyrupMarkProps) => {
  const small = height !== undefined && height < 24
  return (
    <svg
      className={className}
      width={height}
      height={height}
      viewBox="0 0 120 120"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path d={small ? DROP_MARK_16_PATH : DROP_MARK_PATH} fillRule="evenodd" fill="currentColor" />
    </svg>
  )
}
