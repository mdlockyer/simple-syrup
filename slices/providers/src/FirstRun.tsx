import {
  IconCheckOutline16,
  IconEditOutline16,
  IconEyeOffOutline16,
  IconEyeOutline16,
  IconOpenExternalOutline14,
  Tooltip,
  hoverGlideItem,
  useHoverGlide,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  SETUP_PROVIDERS,
  effectiveProvider,
  setupProviderName,
  type FirstRunController,
  type FirstRunState,
  type KeyError,
  type PickerMode,
  type SetupHost,
  type SetupProviderId,
  type WayChoice,
  type WayError,
} from './firstRunFlow.js'
import {
  FADE_EASE,
  FLIGHT_MS,
  FLIGHT_STAGGER_MS,
  boxOf,
  fadeIn,
  fadeOut,
  flyKey,
  flyLogo,
  reducedMotion,
  type Box,
} from './firstRunFlights.js'
import { firstRunMessages } from './firstRunMessages.js'
import { FirstRunPages } from './FirstRunPages.js'
import { createLogoRail, type LogoRail, type RailSource } from './firstRunRail.js'
import {
  AlertIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  DropMark,
  KeyTileIcon,
  MachineTileIcon,
  ServerTileIcon,
} from './firstRunIcons.js'
import { ProviderMark } from './providerMarks.js'
import styles from './FirstRun.module.css'

/** Copies of the provider set on the rail, so it can drift and glide either way without a seam. */
const RAIL_COPIES = 4

export type FirstRunProps = {
  /** No model is set up yet, so a new chat has nothing to talk to. */
  readonly needsModel: boolean
  /** A conversation is open; it shows even without a model. */
  readonly chatOpen: boolean
  readonly children: ReactNode
}

/** One tile in the other ways grid. A tile with `mark` shows that provider's mark. */
type WayTile = {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly mark?: SetupProviderId
  readonly icon?: 'key' | 'machine' | 'server'
  readonly choice: WayChoice | { readonly kind: 'page'; readonly view: 'get-key' | 'local' }
}

/** Plays a short entrance on the slot's content whenever `key` changes after the first paint. */
const useEnterOnChange = (ref: RefObject<HTMLElement>, key: string) => {
  const previous = useRef<string | null>(null)
  useLayoutEffect(() => {
    const before = previous.current
    previous.current = key
    const content = ref.current?.firstElementChild
    if (before === null || before === key || !content || reducedMotion()) {
      return
    }
    content.animate(
      [
        { opacity: 0, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 180, easing: FADE_EASE }
    )
  }, [ref, key])
}

export const createFirstRunView = (controller: FirstRunController, host: SetupHost) => {
  const useFirstRun = (): FirstRunState =>
    useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  const keyErrorText = (
    t: ReturnType<typeof firstRunMessages.useTranslate>,
    error: KeyError
  ): string => {
    if (error.kind === 'empty') {
      return t('emptyKey')
    }
    const provider = setupProviderName(error.providerId)
    switch (error.kind) {
      case 'rejected':
        return t('rejected', { provider })
      case 'unreachable':
        return t('unreachable', { provider })
      case 'no-models':
        return t('noModels', { provider })
      case 'not-saved':
        return t('notSaved', { message: error.message })
      case 'failed':
        return t('failed', { provider, message: error.message })
    }
  }

  const wayErrorText = (
    t: ReturnType<typeof firstRunMessages.useTranslate>,
    error: WayError
  ): string => {
    switch (error.kind) {
      case 'sign-in-denied':
        return t('signInDenied')
      case 'sign-in-timed-out':
        return t('signInTimedOut')
      case 'sign-in-failed':
        return t('signInFailed', { message: error.message })
      case 'env-missing':
        return t('envMissing', { name: error.name })
    }
  }

  /**
   * The other ways to connect, for the grid: what was found on this machine first, then the
   * ways that need a step. One environment key per provider, named like the provider grid names
   * it, with where the key comes from under it.
   */
  const wayTiles = (
    t: ReturnType<typeof firstRunMessages.useTranslate>,
    state: FirstRunState
  ): readonly WayTile[] => {
    const seen = new Set<SetupProviderId>()
    const envTiles: WayTile[] = []
    for (const found of state.envKeys) {
      if (seen.has(found.providerId)) {
        continue
      }
      seen.add(found.providerId)
      envTiles.push({
        id: `env:${found.name}`,
        label: setupProviderName(found.providerId),
        detail: t('fromEnvironment'),
        mark: found.providerId,
        choice: { kind: 'env', name: found.name, providerId: found.providerId },
      })
    }
    return [
      ...envTiles,
      ...state.servers.map(
        (server): WayTile => ({
          id: `server:${server.preset}`,
          label: server.preset === 'ollama' ? 'Ollama' : 'LM Studio',
          detail: t('onThisComputer'),
          icon: 'machine',
          choice: { kind: 'server', preset: server.preset },
        })
      ),
      ...(host.signInWithOpenRouter
        ? [
            {
              id: 'openrouter',
              label: t('signInOpenRouter'),
              mark: 'openrouter',
              choice: { kind: 'openrouter' },
            } satisfies WayTile,
          ]
        : []),
      { id: 'get-key', label: t('getKey'), icon: 'key', choice: { kind: 'page', view: 'get-key' } },
      {
        id: 'local',
        label: t('localServer'),
        icon: 'server',
        choice: { kind: 'page', view: 'local' },
      },
    ]
  }

  /** The one line under the form: the way to other options, or what is happening right now. */
  const OptionsSlot = ({
    state,
    triggerRef,
  }: {
    readonly state: FirstRunState
    readonly triggerRef: RefObject<HTMLButtonElement>
  }) => {
    const t = firstRunMessages.useTranslate()
    const slotRef = useRef<HTMLDivElement>(null)
    const phase = state.phase
    let slotKey = 'options'
    let content: ReactNode = null

    if (phase.kind === 'busy') {
      const activity = phase.activity
      slotKey = `busy:${activity.kind}`
      const text =
        activity.kind === 'key'
          ? t('checkingWith', { provider: setupProviderName(activity.providerId) })
          : activity.kind === 'sign-in'
            ? t('signingIn')
            : t('connectingTo', { name: activity.name })
      content = (
        <div className={styles.status} role="status">
          <span data-anchor="">{text}</span>
          <button type="button" className={styles.inlineLink} onClick={controller.cancel}>
            {t('cancel')}
          </button>
        </div>
      )
    } else if (phase.kind === 'connected' || phase.kind === 'leaving') {
      // A key that connected says so on its own button; other paths say it here.
      if (phase.activity.kind !== 'key') {
        slotKey = 'done'
        content = (
          <div className={clsx(styles.status, styles.statusDone)} role="status">
            <IconCheckOutline16 />
            <span data-anchor="">{t('connectedTo', { name: phase.name })}</span>
          </div>
        )
      } else {
        slotKey = 'done-key'
      }
    } else {
      slotKey = state.wayError ? `options:${state.wayError.kind}` : 'options'
      content = (
        <div className={styles.optionsStack}>
          {state.wayError ? (
            <p className={styles.wayError} role="alert">
              {wayErrorText(t, state.wayError)}
            </p>
          ) : null}
          <button
            ref={triggerRef}
            type="button"
            className={clsx(styles.inlineLink, styles.optionsTrigger)}
            onClick={controller.openWays}
          >
            <span data-anchor="">{t('otherWays')}</span>
          </button>
        </div>
      )
    }

    useEnterOnChange(slotRef, slotKey)
    return (
      <div className={styles.optionsSlot} ref={slotRef} data-options-slot="">
        {content}
      </div>
    )
  }

  const MainView = ({
    state,
    rootRef,
  }: {
    readonly state: FirstRunState
    readonly rootRef: RefObject<HTMLDivElement>
  }) => {
    const t = firstRunMessages.useTranslate()
    const inputId = useId()
    const errorId = useId()
    const providerNoteId = useId()
    const fieldRef = useRef<HTMLDivElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const cursorRef = useRef<HTMLSpanElement>(null)
    const mirrorRef = useRef<HTMLSpanElement>(null)
    const triggerRef = useRef<HTMLButtonElement>(null)
    const stripRef = useRef<HTMLDivElement>(null)
    const trackRef = useRef<HTMLDivElement>(null)
    const presentLayerRef = useRef<HTMLDivElement>(null)
    const hitRef = useRef<HTMLButtonElement>(null)
    const flightLayerRef = useRef<HTMLDivElement>(null)
    const pageRef = useRef<HTMLDivElement>(null)
    const chipRef = useRef<HTMLDivElement>(null)
    const titleRef = useRef<HTMLHeadingElement>(null)
    const railRef = useRef<LogoRail | null>(null)
    const errorRef = useRef<HTMLDivElement>(null)
    const columnRef = useRef<HTMLDivElement>(null)
    const glide = useHoverGlide<HTMLDivElement>()
    const resetGlide = glide.reset

    const hasKey = state.key.trim().length > 0
    const providerId = hasKey ? effectiveProvider(state) : null
    const phase = state.phase
    const keyActivity =
      phase.kind !== 'idle' && phase.activity.kind === 'key' ? phase.activity : null
    const fieldPhase = keyActivity && phase.kind === 'busy' ? 'busy' : keyActivity ? 'done' : 'idle'
    const locked = phase.kind !== 'idle'
    const picker = state.picker.kind
    const away = picker === 'opening' || picker === 'open'
    // The grid keeps showing what it showed while it flies out and after it closes.
    const lastMode = useRef<PickerMode>('provider')
    if (state.picker.kind !== 'closed') {
      lastMode.current = state.picker.mode
    }
    const mode = lastMode.current
    // Back from a page opened from the grid: the grid is already open and just fades in.
    const openedOnMount = useRef(picker === 'open')
    const tiles = mode === 'ways' ? wayTiles(t, state) : []
    // While a sign-in or an environment key is on its way, its provider's mark presents.
    const railProvider = state.pendingProvider ?? providerId
    // The presented provider can be overruled while the key just sits in the field.
    const canChangeProvider =
      phase.kind === 'idle' && picker === 'closed' && providerId !== null && !state.pendingProvider
    const providerName = providerId ? setupProviderName(providerId) : null

    // The rail runs for as long as this view is on screen. A passive effect, because the root
    // belongs to the parent, whose ref is attached after this view's layout effects run.
    useEffect(() => {
      const root = rootRef.current
      const strip = stripRef.current
      const track = trackRef.current
      const presentLayer = presentLayerRef.current
      const hit = hitRef.current
      if (!root || !strip || !track || !presentLayer || !hit) {
        return
      }
      const rail = createLogoRail({
        root,
        strip,
        track,
        presentLayer,
        ids: SETUP_PROVIDERS,
        presentClass: styles.present ?? '',
        presentInClass: styles.presentIn ?? '',
        nameClass: styles.presentName ?? '',
        hit,
        nameOf: (id) => {
          const known = SETUP_PROVIDERS.find((provider) => provider === id)
          return known ? setupProviderName(known) : ''
        },
        anchorBottom: () => {
          const anchor = root.querySelector('[data-options-slot] [data-anchor]')
          return anchor
            ? anchor.getBoundingClientRect().bottom - root.getBoundingClientRect().top
            : null
        },
        markSize: () =>
          Number.parseFloat(getComputedStyle(root).getPropertyValue('--first-run-mark')) || 72,
      })
      railRef.current = rail
      return () => {
        rail.dispose()
        railRef.current = null
      }
    }, [rootRef])

    // Grid flights. They read the screen as it is at the moment the grid opens or closes, so
    // they run before paint, before the rail is told anything about the new state. A tile with
    // a provider mark takes it from the rail (or the presented spot); other tiles rise in.
    useLayoutEffect(() => {
      const s = controller.getState()
      const kind = s.picker.kind
      const root = rootRef.current
      const page = pageRef.current
      const field = fieldRef.current
      const layer = flightLayerRef.current
      const rail = railRef.current
      const chip = chipRef.current
      const title = titleRef.current
      const strip = stripRef.current
      if (!root || !page || !field || !layer || !rail || !chip || !title || !strip) {
        return
      }
      if (kind !== 'opening' && kind !== 'closing') {
        return
      }
      resetGlide()
      const reduced = reducedMotion()
      const duration = reduced ? 0 : FLIGHT_MS
      const names = [...page.querySelectorAll<HTMLElement>('[data-pick-name]')]
      const tileEls = [...page.querySelectorAll<HTMLElement>('[data-tile]')]
      const logoOf = (tile: HTMLElement) => tile.querySelector<HTMLElement>('[data-pick-logo]')
      const keyFlight = {
        className: styles.flightKey ?? '',
        backClassName: styles.flightKeyBack ?? '',
        cursorClassName: styles.chipCursor ?? '',
        fieldInset: 'var(--ui-space-3-5)',
        chipInset: '10px',
      }
      const logoClasses = {
        className: styles.flightLogo ?? '',
        mutedClassName: styles.flightMuted ?? '',
      }

      if (kind === 'opening') {
        const fromField = boxOf(field, root)
        const sources = rail.sources()
        rail.release()
        flyKey(layer, s.key, chip.querySelector('svg'), fromField, boxOf(chip, root), {
          toChip: true,
          duration,
          ...keyFlight,
        })
        const used = new Set<string>()
        tileEls.forEach((tile, i) => {
          const logo = logoOf(tile)
          const svg = logo?.querySelector('svg')
          if (!logo || !svg) {
            return
          }
          const mark = tile.dataset.mark
          const source = mark ? sources[mark] : undefined
          if (mark) {
            used.add(mark)
          }
          flyLogo(layer, svg, source?.box ?? null, boxOf(logo, root), {
            delay: reduced ? 0 : i * FLIGHT_STAGGER_MS,
            duration,
            mutedFrom: source ? source.muted : false,
            mutedTo: false,
            ...logoClasses,
          })
        })
        // A presented mark with no tile to go to fades where it is.
        for (const [id, source] of Object.entries(sources)) {
          if (!source.muted && !used.has(id) && source.svg) {
            const b = source.box
            flyLogo(
              layer,
              source.svg,
              b,
              { x: b.x + b.w * 0.05, y: b.y + 8, w: b.w * 0.9, h: b.h * 0.9 },
              {
                duration: reduced ? 0 : 280,
                mutedFrom: false,
                mutedTo: false,
                fadeOut: true,
                ...logoClasses,
              }
            )
          }
        }
        fadeIn(title, reduced ? 0 : 200, reduced ? 1 : 420)
        names.forEach((name, i) => fadeIn(name, reduced ? 0 : 340 + i * 18, reduced ? 1 : 320, 4))
        const timer = window.setTimeout(
          () => {
            layer.replaceChildren()
            controller.pickerSettled()
            title.focus({ preventScroll: true })
          },
          reduced ? 0 : duration + Math.max(0, tileEls.length - 1) * FLIGHT_STAGGER_MS + 20
        )
        return () => window.clearTimeout(timer)
      }

      // Closing: the key flies home, the answer's mark flies to the presented spot, the rest
      // fly home to the rail or fall away.
      const closing = s.picker.kind === 'closing' ? s.picker : null
      const chosen = closing?.chosen ?? null
      const fromChip = boxOf(chip, root)
      const fromTiles = new Map<HTMLElement, Box>()
      for (const tile of tileEls) {
        const logo = logoOf(tile)
        if (logo) {
          fromTiles.set(tile, boxOf(logo, root))
        }
      }
      fadeOut(title)
      for (const name of names) {
        fadeOut(name, 140)
      }
      const target: string | null =
        chosen?.kind === 'provider'
          ? chosen.providerId
          : chosen?.kind === 'env'
            ? chosen.providerId
            : chosen?.kind === 'openrouter'
              ? 'openrouter'
              : effectiveProvider(s)
      const targetTile = target ? tileEls.find((tile) => tile.dataset.mark === target) : undefined
      const targetSvg = targetTile ? logoOf(targetTile)?.querySelector('svg') : null
      const landMs = reduced ? 0 : FLIGHT_MS + 80
      const presented = target && targetSvg ? rail.adopt(target, targetSvg, landMs) : null
      // Without a mark to present, the rail holds still while the marks fly home into it.
      const sources: Readonly<Record<string, RailSource>> = presented ? {} : rail.sources()
      if (!presented) {
        rail.hold(duration)
      }
      for (const source of Object.values(sources)) {
        if (source.el) {
          source.el.dataset.handed = ''
        }
      }
      flyKey(layer, s.key, chip.querySelector('svg'), fromChip, boxOf(field, root), {
        toChip: false,
        duration,
        ...keyFlight,
      })
      const railTop = boxOf(strip, root).y
      tileEls.forEach((tile, i) => {
        const from = fromTiles.get(tile)
        const svg = logoOf(tile)?.querySelector('svg')
        if (!from || !svg) {
          return
        }
        if (presented && tile === targetTile) {
          flyLogo(layer, svg, from, boxOf(presented, root), {
            duration: landMs,
            mutedFrom: false,
            mutedTo: false,
            ...logoClasses,
          })
          return
        }
        const mark = tile.dataset.mark
        const home = mark ? sources[mark]?.box : undefined
        // Marks with a place in the rail fly back into it; the rest fall toward it and fade.
        const fallTo = home ?? {
          x: from.x + from.w * 0.25,
          y: railTop,
          w: from.w * 0.5,
          h: from.h * 0.5,
        }
        flyLogo(layer, svg, from, fallTo, {
          delay: reduced ? 0 : i * (FLIGHT_STAGGER_MS / 2),
          duration,
          mutedFrom: false,
          mutedTo: true,
          fadeOut: !home,
          ...logoClasses,
        })
      })
      const timer = window.setTimeout(
        () => {
          if (presented) {
            presented.style.visibility = ''
          }
          for (const source of Object.values(sources)) {
            if (source.el) {
              delete source.el.dataset.handed
            }
          }
          layer.replaceChildren()
          controller.pickerSettled()
          // After the grid has gone, once the field is no longer hidden under it.
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
        },
        reduced ? 0 : duration + 100 + Math.max(0, tileEls.length - 1) * (FLIGHT_STAGGER_MS / 2)
      )
      return () => window.clearTimeout(timer)
    }, [picker, resetGlide, rootRef])

    // Under the grid the column is out of reach for the keyboard and assistive tech too.
    useLayoutEffect(() => {
      if (columnRef.current) {
        columnRef.current.inert = away
      }
    }, [away])

    // The rail follows the key's provider while the grid is closed; the grid's flights steer it
    // themselves while it is open or moving.
    useEffect(() => {
      if (picker === 'closed') {
        railRef.current?.setFocus(railProvider)
      }
    }, [picker, railProvider])

    /**
     * Puts the mark's cursor at the caret. The text before the caret is drawn in a hidden mirror
     * with the field's own font and masking, so dots measure as dots and characters as
     * characters, then offset by how far the field has scrolled. `restartBlink` holds it solid for
     * a beat, the way a caret stays lit while you type.
     */
    const placeCursor = useCallback((restartBlink: boolean) => {
      const input = inputRef.current
      const cursor = cursorRef.current
      const mirror = mirrorRef.current
      if (!input || !cursor || !mirror) {
        return
      }
      const font = getComputedStyle(input)
      mirror.style.font = font.font
      mirror.style.letterSpacing = font.letterSpacing
      mirror.style.setProperty('-webkit-text-security', input.type === 'password' ? 'disc' : 'none')
      // A key longer than the field fades out at whichever end runs past it, instead of
      // stopping on a half-cut character. Measured from the text itself: an input's scrollWidth
      // also counts room for the caret, which would fade an end that fits.
      const field = fieldRef.current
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
    }, [])

    // The cursor follows the key as it changes, and its masking when the eye is toggled.
    useLayoutEffect(() => {
      placeCursor(true)
    }, [placeCursor, state.key, state.revealKey])

    useEffect(() => {
      const onResize = () => placeCursor(false)
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [placeCursor])

    // Coming back from a sub-page puts focus where the person left.
    useEffect(() => {
      const s = controller.getState()
      if (s.picker.kind === 'open') {
        titleRef.current?.focus({ preventScroll: true })
      } else if (s.returnFocus === 'options') {
        triggerRef.current?.focus({ preventScroll: true })
      } else {
        inputRef.current?.focus({ preventScroll: true })
      }
    }, [])

    useEnterOnChange(
      errorRef,
      state.keyError
        ? `${state.keyError.kind}:${'providerId' in state.keyError ? state.keyError.providerId : ''}`
        : ''
    )

    const submitLabel =
      fieldPhase === 'done' && providerName
        ? t('connectedTo', { name: providerName })
        : fieldPhase === 'busy'
          ? t('checkingKey')
          : providerName
            ? t('connectTo', { provider: providerName })
            : t('connect')

    const keyError = state.keyError
    const errorActions = (() => {
      if (!keyError || keyError.kind === 'empty') {
        return null
      }
      if (keyError.kind === 'rejected') {
        const id = keyError.providerId
        return (
          <button
            type="button"
            className={clsx(styles.inlineLink, styles.accentLink)}
            onClick={() => controller.openKeyPage(id)}
          >
            <span>{t('openKeys', { provider: setupProviderName(id) })}</span>
            <IconOpenExternalOutline14 />
          </button>
        )
      }
      if (keyError.kind === 'unreachable' && keyError.providerId !== 'deepseek') {
        return (
          <button
            type="button"
            className={clsx(styles.inlineLink, styles.accentLink)}
            onClick={() => controller.openView('base-url', 'field')}
          >
            {t('useDifferentUrl')}
          </button>
        )
      }
      return null
    })()

    const onPickerKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        controller.backFromPicker()
      }
    }, [])

    return (
      <>
        <div className={styles.stage}>
          <div ref={columnRef} className={clsx(styles.column, away && styles.away)}>
            <h1 className={styles.logo}>
              <span className={styles.srOnly}>{t('appName')}</span>
              <DropMark className={styles.drop} />
            </h1>
            <form
              className={styles.keyForm}
              noValidate
              onSubmit={(event) => {
                event.preventDefault()
                const outcome = controller.submitKey()
                if (outcome === 'empty') {
                  inputRef.current?.focus({ preventScroll: true })
                }
              }}
            >
              <div className={styles.field}>
                <label className={styles.heading} htmlFor={inputId}>
                  {t('heading')}
                </label>
                <div
                  ref={fieldRef}
                  className={styles.keyfield}
                  data-has-key={hasKey ? 'true' : 'false'}
                  data-phase={fieldPhase}
                  data-error={keyError ? 'true' : 'false'}
                  data-away={picker !== 'closed' ? '' : undefined}
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) {
                      event.preventDefault()
                      inputRef.current?.focus()
                    }
                  }}
                >
                  <span ref={cursorRef} className={styles.cursor} aria-hidden="true" />
                  <span ref={mirrorRef} className={styles.mirror} aria-hidden="true" />
                  <input
                    ref={inputRef}
                    id={inputId}
                    name="apiKey"
                    className={clsx(styles.input, hasKey && styles.inputMono)}
                    type={state.revealKey ? 'text' : 'password'}
                    value={state.key}
                    readOnly={locked}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="go"
                    aria-invalid={keyError ? true : undefined}
                    aria-describedby={
                      [providerName ? providerNoteId : '', keyError ? errorId : '']
                        .filter(Boolean)
                        .join(' ') || undefined
                    }
                    onChange={(event) => controller.setKey(event.target.value)}
                    onSelect={() => placeCursor(true)}
                    onScroll={() => placeCursor(false)}
                    onTransitionEnd={() => placeCursor(false)}
                    onFocus={() => placeCursor(true)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && state.phase.kind === 'busy') {
                        event.preventDefault()
                        controller.cancel()
                      }
                    }}
                  />
                  <span className={styles.trail}>
                    <button
                      type="button"
                      className={styles.eye}
                      aria-label={state.revealKey ? t('hideKey') : t('showKey')}
                      aria-pressed={state.revealKey}
                      disabled={locked}
                      tabIndex={hasKey ? 0 : -1}
                      onClick={() => {
                        controller.toggleReveal()
                        inputRef.current?.focus({ preventScroll: true })
                      }}
                    >
                      {state.revealKey ? <IconEyeOffOutline16 /> : <IconEyeOutline16 />}
                    </button>
                    <button
                      type="submit"
                      className={styles.submit}
                      aria-label={submitLabel}
                      aria-busy={fieldPhase === 'busy' || undefined}
                      tabIndex={hasKey ? 0 : -1}
                    >
                      <span className={styles.submitIcon} data-for="idle">
                        <ArrowRightIcon />
                      </span>
                      <span className={styles.submitIcon} data-for="busy">
                        <span className={styles.spinner} />
                      </span>
                      <span className={styles.submitIcon} data-for="done">
                        <IconCheckOutline16 />
                      </span>
                    </button>
                  </span>
                </div>
                {/* The presented mark and its name say who the key is for; this says it to
                    assistive tech, which the decorative mark is hidden from. */}
                <span id={providerNoteId} className={styles.srOnly}>
                  {providerName ? t('keyFor', { provider: providerName }) : ''}
                </span>
                <div ref={errorRef} className={styles.slot}>
                  {keyError ? (
                    <div className={styles.error} id={errorId} role="alert">
                      <div className={styles.errorLine}>
                        <span className={styles.errorIcon}>
                          <AlertIcon />
                        </span>
                        <span>{keyErrorText(t, keyError)}</span>
                      </div>
                      {errorActions ? (
                        <div className={styles.errorActions}>{errorActions}</div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </form>
            <OptionsSlot state={state} triggerRef={triggerRef} />
          </div>
        </div>

        <div
          ref={pageRef}
          className={styles.pickPage}
          hidden={picker === 'closed'}
          data-arriving={picker === 'opening' || picker === 'closing' ? '' : undefined}
        >
          <div className={clsx(styles.pickInner, openedOnMount.current && styles.pageEnter)}>
            <div
              ref={chipRef}
              className={styles.keyChip}
              role="button"
              tabIndex={picker === 'open' ? 0 : -1}
              aria-label={t('backToKey')}
              onClick={controller.backFromPicker}
              onKeyDown={onPickerKey}
            >
              <span className={styles.keyChipBack}>
                <ArrowLeftIcon />
              </span>
              {state.key ? (
                <input
                  type="password"
                  tabIndex={-1}
                  readOnly
                  aria-hidden="true"
                  value={state.key}
                />
              ) : (
                <span className={styles.chipCursor} aria-hidden="true" />
              )}
            </div>
            {/* The question stays for assistive tech and focus; on screen, the key and the grid
                say it. */}
            <h2 ref={titleRef} className={styles.srOnly} tabIndex={-1}>
              {mode === 'ways' ? t('otherWays') : t('pickTitle')}
            </h2>
            <div
              {...glide.containerProps}
              className={clsx(glide.surfaceClassName, styles.pickGrid)}
            >
              <div {...glide.indicatorProps} />
              {mode === 'ways'
                ? tiles.map((tile) => (
                    <button
                      key={tile.id}
                      type="button"
                      className={clsx(styles.pickTile, styles.wayTile)}
                      data-tile={tile.id}
                      data-mark={tile.mark}
                      disabled={picker !== 'open'}
                      onClick={() => controller.chooseWay(tile.choice)}
                      {...hoverGlideItem()}
                    >
                      <span className={styles.pickLogo} data-pick-logo="">
                        {tile.mark ? (
                          <ProviderMark id={tile.mark} />
                        ) : tile.icon === 'key' ? (
                          <KeyTileIcon />
                        ) : tile.icon === 'machine' ? (
                          <MachineTileIcon />
                        ) : (
                          <ServerTileIcon />
                        )}
                      </span>
                      <span className={styles.wayText} data-pick-name="">
                        <span className={styles.pickName}>{tile.label}</span>
                        {tile.detail ? (
                          <span className={styles.wayDetail}>{tile.detail}</span>
                        ) : null}
                      </span>
                    </button>
                  ))
                : SETUP_PROVIDERS.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className={styles.pickTile}
                      data-tile={id}
                      data-mark={id}
                      disabled={picker !== 'open'}
                      onClick={() => controller.choose(id)}
                      {...hoverGlideItem()}
                    >
                      <span className={styles.pickLogo} data-pick-logo="">
                        <ProviderMark id={id} />
                      </span>
                      <span className={styles.pickName} data-pick-name="">
                        {setupProviderName(id)}
                      </span>
                    </button>
                  ))}
            </div>
          </div>
        </div>

        <div
          ref={stripRef}
          className={styles.rail}
          aria-hidden="true"
          data-hidden={away ? '' : undefined}
        >
          <div ref={trackRef} className={styles.track}>
            {Array.from({ length: RAIL_COPIES }, (_, copy) =>
              SETUP_PROVIDERS.map((id) => (
                <span key={`${copy}:${id}`} className={styles.railLogo} data-id={id}>
                  <ProviderMark id={id} />
                </span>
              ))
            )}
          </div>
        </div>
        <div ref={presentLayerRef} className={styles.layer} aria-hidden="true" />
        {/* "Change provider": a small edit badge the rail pins to the presented mark's top-right
            corner. It shows only while the provider can be changed. */}
        <Tooltip content={t('changeProvider')} disabled={!canChangeProvider}>
          <button
            ref={hitRef}
            type="button"
            className={styles.editBadge}
            disabled={!canChangeProvider}
            aria-label={
              providerName
                ? t('changeProviderFor', { provider: providerName })
                : t('changeProvider')
            }
            onClick={controller.changeProvider}
          >
            <IconEditOutline16 />
          </button>
        </Tooltip>
        <div
          ref={flightLayerRef}
          className={clsx(styles.layer, styles.flightLayer)}
          aria-hidden="true"
        />
      </>
    )
  }

  const FirstRunScreen = () => {
    const state = useFirstRun()
    const rootRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
      controller.detect()
      return () => controller.hidden()
    }, [])

    // Escape steps back one level: out of the grid, out of a check, off a sub-page.
    useEffect(() => {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented) {
          return
        }
        const s = controller.getState()
        if (s.picker.kind === 'open') {
          event.preventDefault()
          controller.backFromPicker()
        } else if (s.phase.kind === 'busy') {
          event.preventDefault()
          controller.cancel()
        } else if (s.view !== 'main') {
          event.preventDefault()
          controller.back()
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [])

    return (
      <div className={clsx(styles.screen, state.phase.kind === 'leaving' && styles.leaving)}>
        <div className={styles.dragStrip} data-tauri-drag-region="" />
        <div ref={rootRef} className={styles.root} data-first-run-root="">
          {state.view === 'main' ? (
            <MainView state={state} rootRef={rootRef} />
          ) : (
            <FirstRunPages state={state} controller={controller} host={host} />
          )}
        </div>
      </div>
    )
  }

  /**
   * Shows the first-run screen in place of a new chat until a model is set up. Once a key
   * connects, the screen holds its check for a beat and fades before the chat takes over; an
   * open conversation always shows, and leaving for one stops whatever setup was doing.
   */
  const FirstRun = ({ needsModel, chatOpen, children }: FirstRunProps) => {
    const settling = useSyncExternalStore(
      controller.subscribe,
      () => controller.getState().phase.kind !== 'idle',
      () => false
    )
    if (chatOpen || (!needsModel && !settling)) {
      return <>{children}</>
    }
    return <FirstRunScreen />
  }

  return FirstRun
}
