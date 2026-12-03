import clsx from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DROP_MARK_16_PATH, DROP_MARK_PATH } from '../brand/SimpleSyrupMark.js'
import styles from './DropLoader.module.css'
import { readDurationMs, readMotionToken } from './motion.js'

export type DropLoaderState = 'working' | 'your-turn' | 'settled'

/** Tight crop viewBox aspect ratio (`22 8 76 107`). */
const ASPECT = 76 / 107

/**
 * Settling: when leaving `'working'` mid-pulse, read the glyph's live opacity before removing
 * the pulse animation and ease back to full strength over `--ui-duration-slow`.
 */
const useSettle = (working: boolean) => {
  const glyphRef = useRef<HTMLSpanElement | null>(null)
  const [pulsing, setPulsing] = useState(working)
  const pulsingRef = useRef(pulsing)
  pulsingRef.current = pulsing

  useLayoutEffect(() => {
    if (working) {
      setPulsing(true)
      return
    }
    const glyph = glyphRef.current
    if (!pulsingRef.current || !glyph) {
      setPulsing(false)
      return
    }
    // The CSS pulse is still applied in this pass, so this reads the live opacity.
    const from = getComputedStyle(glyph).opacity
    const duration = readDurationMs(glyph, '--ui-duration-slow')
    const easing = readMotionToken(glyph, '--ui-ease-fade')
    setPulsing(false)
    if (from !== '1') {
      glyph.animate([{ opacity: from }, { opacity: 1 }], { duration, easing })
    }
  }, [working])

  return { glyphRef, pulsing }
}

/**
 * In-app Simple Syrup Drop Cursor working indicator.
 * - `'working'`: whole glyph pulses softly between 55% and full opacity (kept under reduced motion).
 * - `'your-turn'`: cursor cut-out blinks 4 times like a text caret, then holds; replays on window focus.
 * - `'settled'`: static glyph at full opacity.
 */
export const DropLoader = ({
  size = 16,
  state = 'working',
  label,
}: {
  /** Glyph height in px (defaults to 16). Below 24 px uses the 16 px cut. */
  size?: number
  /** Current turn indicator state. */
  state?: DropLoaderState
  /** Accessible status label when standing alone; omit beside visible text so it stays aria-hidden. */
  label?: string
}) => {
  const { glyphRef, pulsing } = useSettle(state === 'working')
  const [blinkKey, setBlinkKey] = useState(0)

  useEffect(() => {
    if (state !== 'your-turn') {
      return
    }
    const onFocus = () => setBlinkKey((count) => count + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [state])

  const small = size < 24
  const width = Math.round(size * ASPECT * 10) / 10

  return (
    <span
      ref={glyphRef}
      className={clsx(
        styles.loader,
        pulsing && styles.working,
        state === 'your-turn' && styles.yourTurn
      )}
      {...(label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true })}
    >
      <svg
        className={styles.svg}
        width={width}
        height={size}
        viewBox="22 8 76 107"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
      >
        <path
          className={styles.body}
          d={small ? DROP_MARK_16_PATH : DROP_MARK_PATH}
          fillRule="evenodd"
        />
        <rect
          key={state === 'your-turn' ? blinkKey : 0}
          className={styles.cover}
          x={59}
          y={86}
          width={small ? 23 : 22}
          height={small ? 10 : 8}
        />
      </svg>
    </span>
  )
}
