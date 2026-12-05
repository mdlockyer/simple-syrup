import clsx from 'clsx'
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'
import { Spinner } from './Feedback.js'
import {
  IconArrowRightOutline16,
  IconCheckOutline16,
  IconEyeOffOutline16,
  IconEyeOutline16,
} from './icons.js'
import styles from './ActionKeyField.module.css'

export type ActionKeyFieldPhase = 'idle' | 'busy' | 'done'

export type ActionKeyFieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'onChange'
> & {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly phase?: ActionKeyFieldPhase
  readonly error?: boolean
  /** Hides the field in place while a flying copy is in motion. */
  readonly away?: boolean
  readonly locked?: boolean
  readonly submitDisabled?: boolean
  readonly submitLabel: string
  /** Optional controlled reveal state; falls back to internal state when omitted. */
  readonly revealed?: boolean
  readonly onRevealedChange?: (revealed: boolean) => void
  readonly showKeyLabel?: string
  readonly hideKeyLabel?: string
  /** Uses the brand drop-bar caret and mirror positioning (used on the welcome screen). */
  readonly customCaret?: boolean
  /** Optional leading element inside the field (e.g. a detected provider mark pill). */
  readonly leading?: ReactNode
  readonly fieldRef?: RefObject<HTMLDivElement>
  readonly className?: string
}

/**
 * Elevated glowing secret/key input with edge-overflow fade, reveal toggle, and a 3-state
 * morphing submit button (`idle` arrow -> `busy` spinner -> `done` check).
 */
export const ActionKeyField = forwardRef<HTMLInputElement, ActionKeyFieldProps>(
  function ActionKeyField(
    {
      value,
      onChange,
      phase = 'idle',
      error = false,
      away = false,
      locked = false,
      submitDisabled = false,
      submitLabel,
      revealed: controlledRevealed,
      onRevealedChange,
      showKeyLabel = 'Show key',
      hideKeyLabel = 'Hide key',
      customCaret = false,
      leading,
      fieldRef,
      className,
      onSelect,
      onScroll,
      onTransitionEnd,
      onFocus,
      ...inputProps
    },
    forwardedRef
  ) {
    const [uncontrolledRevealed, setUncontrolledRevealed] = useState(false)
    const revealed = controlledRevealed ?? uncontrolledRevealed
    const setRevealed = (next: boolean) => {
      if (controlledRevealed === undefined) {
        setUncontrolledRevealed(next)
      }
      onRevealedChange?.(next)
    }

    const ownFieldRef = useRef<HTMLDivElement>(null)
    const resolvedFieldRef = fieldRef ?? ownFieldRef
    const inputElRef = useRef<HTMLInputElement | null>(null)
    const cursorRef = useRef<HTMLSpanElement>(null)
    const mirrorRef = useRef<HTMLSpanElement>(null)

    const setInputRef = useCallback(
      (node: HTMLInputElement | null) => {
        inputElRef.current = node
        if (typeof forwardedRef === 'function') {
          forwardedRef(node)
        } else if (forwardedRef) {
          forwardedRef.current = node
        }
      },
      [forwardedRef]
    )

    const hasValue = value.trim().length > 0

    const syncMetrics = useCallback(
      (restartBlink: boolean) => {
        const input = inputElRef.current
        const mirror = mirrorRef.current
        if (!input || !mirror) {
          return
        }
        const font = getComputedStyle(input)
        mirror.style.font = font.font
        mirror.style.letterSpacing = font.letterSpacing
        mirror.style.setProperty(
          '-webkit-text-security',
          input.type === 'password' ? 'disc' : 'none'
        )
        const field = resolvedFieldRef.current
        if (field) {
          mirror.textContent = input.value
          const textWidth = mirror.getBoundingClientRect().width
          const room =
            input.clientWidth -
            Number.parseFloat(font.paddingLeft) -
            Number.parseFloat(font.paddingRight)
          field.toggleAttribute('data-overflow-start', input.scrollLeft > 0.5)
          field.toggleAttribute('data-overflow-end', textWidth - input.scrollLeft > room + 0.5)
        }
        if (!customCaret) {
          return
        }
        const cursor = cursorRef.current
        if (!cursor) {
          return
        }
        const start = input.selectionStart ?? input.value.length
        const end = input.selectionEnd ?? start
        if (start !== end) {
          cursor.dataset.hidden = ''
          return
        }
        delete cursor.dataset.hidden
        mirror.textContent = input.value.slice(0, start)
        const x = input.offsetLeft + mirror.getBoundingClientRect().width - input.scrollLeft
        cursor.style.setProperty('--cursor-x', `${Math.round(x * 2) / 2}px`)
        if (restartBlink) {
          cursor.style.animation = 'none'
          void cursor.offsetWidth
          cursor.style.animation = ''
        }
      },
      [customCaret, resolvedFieldRef]
    )

    useLayoutEffect(() => {
      syncMetrics(true)
    }, [syncMetrics, value, revealed])

    useEffect(() => {
      const onResize = () => syncMetrics(false)
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [syncMetrics])

    return (
      <div
        ref={resolvedFieldRef}
        className={clsx(styles.field, className)}
        data-has-value={hasValue ? 'true' : 'false'}
        data-phase={phase}
        data-error={error ? 'true' : 'false'}
        data-away={away ? '' : undefined}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault()
            inputElRef.current?.focus()
          }
        }}
      >
        {leading ? <span className={styles.leading}>{leading}</span> : null}
        {customCaret ? <span ref={cursorRef} className={styles.cursor} aria-hidden="true" /> : null}
        <span ref={mirrorRef} className={styles.mirror} aria-hidden="true" />
        <input
          {...inputProps}
          ref={setInputRef}
          className={clsx(
            styles.input,
            customCaret && styles.inputCustomCaret,
            hasValue && styles.inputMono
          )}
          type={revealed ? 'text' : 'password'}
          value={value}
          readOnly={locked}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          onChange={(event) => onChange(event.target.value)}
          onSelect={(event) => {
            syncMetrics(true)
            onSelect?.(event)
          }}
          onScroll={(event) => {
            syncMetrics(false)
            onScroll?.(event)
          }}
          onTransitionEnd={(event) => {
            syncMetrics(false)
            onTransitionEnd?.(event)
          }}
          onFocus={(event) => {
            syncMetrics(true)
            onFocus?.(event)
          }}
        />
        <span className={styles.trail}>
          <button
            type="button"
            className={styles.eye}
            aria-label={revealed ? hideKeyLabel : showKeyLabel}
            aria-pressed={revealed}
            disabled={locked}
            tabIndex={hasValue ? 0 : -1}
            onClick={() => {
              setRevealed(!revealed)
              inputElRef.current?.focus({ preventScroll: true })
            }}
          >
            {revealed ? <IconEyeOffOutline16 /> : <IconEyeOutline16 />}
          </button>
          <button
            type="submit"
            className={styles.submit}
            aria-label={submitLabel}
            aria-busy={phase === 'busy' || undefined}
            disabled={submitDisabled}
            tabIndex={hasValue ? 0 : -1}
          >
            <span className={styles.submitIcon} data-for="idle">
              <IconArrowRightOutline16 />
            </span>
            <span className={styles.submitIcon} data-for="busy">
              <Spinner size="sm" />
            </span>
            <span className={styles.submitIcon} data-for="done">
              <IconCheckOutline16 />
            </span>
          </button>
        </span>
      </div>
    )
  }
)
