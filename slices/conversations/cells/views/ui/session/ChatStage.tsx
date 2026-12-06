import { prefersReducedMotion, readDurationMs, readMotionToken } from '@simple-syrup/lib-ui'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useTranslate, type Session } from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import type { SiderMode } from '../../views.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { ArchivedChatBar } from './ArchivedChatBar.js'
import styles from './ChatStage.module.css'
import { SessionView } from './SessionView.js'
import { WelcomeAbove, WelcomeBelow } from './Welcome.js'

/**
 * How the stage changed between two renders.
 * - `launch`: the first message was sent from the new-chat screen; the composer travels down.
 * - `home`: a conversation gave way to the new-chat screen; the composer travels back up.
 * - `open`: an existing conversation was opened from the new-chat screen; the composer travels down.
 * - `swap`: one conversation replaced another; crossfade the list.
 */
type StageTransition = 'launch' | 'home' | 'open' | 'swap'

/** Which marked elements (`data-stage-exit`) leave as fading copies in each transition. */
const EXITS: Record<StageTransition, readonly string[]> = {
  launch: ['brand', 'greeting', 'below'],
  home: ['title', 'actions', 'list'],
  open: ['brand', 'greeting', 'below'],
  swap: [],
}

/** Longest entrance (caveat: 440 ms delay + 180 ms), with margin, before the marker is cleared. */
const SETTLE_MS = 900

type Ghost = { name: string; node: HTMLElement; rect: DOMRect; scrollTop: number }

/** The sent text as it sat in the composer, for the flight to its bubble. */
type Flight = {
  text: string
  /** Where the first character's line box started, in viewport coordinates. */
  x: number
  y: number
  font: string
  letterSpacing: string
  color: string
}

type Captured = {
  transition: StageTransition
  composer: DOMRect | null
  composerTravels: boolean
  ghosts: Ghost[]
  flight: Flight | null
}

/**
 * Reads the sent text before React clears the composer. Only a plain single-line message
 * flies: multi-line or rich-formatted messages would wrap differently in the bubble, so they
 * keep the simple rise.
 */
const captureFlight = (slot: HTMLElement | null): Flight | null => {
  const field = slot?.querySelector<HTMLElement>('[role="textbox"]')
  if (!field || field.childElementCount !== 1) {
    return null
  }
  const paragraph = field.firstElementChild
  if (!(paragraph instanceof HTMLParagraphElement) || paragraph.childElementCount > 0) {
    return null
  }
  const text = paragraph.textContent?.trim() ?? ''
  if (!text || text.includes('\n')) {
    return null
  }
  const style = getComputedStyle(paragraph)
  const lineHeight = Number.parseFloat(style.lineHeight)
  const rect = paragraph.getBoundingClientRect()
  if (!Number.isFinite(lineHeight) || rect.height > lineHeight + 2) {
    return null
  }
  return {
    text,
    x: rect.left,
    y: rect.top,
    font: style.font,
    letterSpacing: style.letterSpacing,
    color: style.color,
  }
}

const reducedMotion = () => prefersReducedMotion()

/** Copies the elements that are about to leave, with where they are and how far they scrolled. */
const captureExits = (stage: HTMLElement, names: readonly string[]): Ghost[] =>
  names.flatMap((name) =>
    [...stage.querySelectorAll<HTMLElement>(`[data-stage-exit="${name}"]`)].map((el) => ({
      name,
      node: el.cloneNode(true) as HTMLElement,
      rect: el.getBoundingClientRect(),
      scrollTop: el.querySelector<HTMLElement>('[data-message-scroll]')?.scrollTop ?? 0,
    }))
  )

/**
 * The main area: the new-chat screen or a conversation, with one composer between them.
 * The composer is the same element on both screens; when the first message is sent it travels
 * from the centre to the bottom while the greeting leaves and the conversation arrives around
 * it, and it travels back when a new chat is started.
 */
export const ChatStage = ({
  session,
  streaming,
  compacting,
  siderMode,
}: {
  session: Session | undefined
  streaming: boolean
  compacting: boolean
  siderMode: SiderMode
}) => {
  const t = useTranslate()
  const { deps, stopReply, pickWelcomeGreeting } = useConversations()
  const { composerDock: ComposerDock, useHasComposerDock = useNoDock } = deps.ui
  const sessionId = session?.id ?? null
  const hasDock = useHasComposerDock(sessionId ?? '') && sessionId !== null
  const hasComposer = !session?.archived && !hasDock

  const stageRef = useRef<HTMLDivElement | null>(null)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const ghostLayerRef = useRef<HTMLDivElement | null>(null)
  const launchedFromRef = useRef<string | null | undefined>(undefined)
  const prevHadComposerRef = useRef(hasComposer)
  const capturedRef = useRef<Captured | null>(null)

  const [shown, setShown] = useState(sessionId)
  const [composerKey, setComposerKey] = useState(sessionId === null ? 'new' : `s:${sessionId}`)
  const [transition, setTransition] = useState<{
    kind: StageTransition
    id: number
    /** The sent message flies to its bubble instead of rising in place. */
    flight: boolean
  } | null>(null)
  // The first screen after startup fades in on its own; transitions take over after that.
  const [intro, setIntro] = useState(true)
  const [greetingKey, setGreetingKey] = useState(() => pickWelcomeGreeting())

  // Derive the transition from the previous render. The outgoing DOM is still on screen here,
  // so this is the one moment its copies and the composer's position can be read.
  if (shown !== sessionId) {
    const launched = shown === null && launchedFromRef.current === null
    const kind: StageTransition =
      shown === null ? (launched ? 'launch' : 'open') : sessionId === null ? 'home' : 'swap'
    const stage = stageRef.current
    const composerTravels =
      kind === 'launch' ||
      (kind === 'home' && prevHadComposerRef.current) ||
      (kind === 'open' && hasComposer)
    const exitNames =
      (kind === 'open' || kind === 'home') && !composerTravels
        ? [...EXITS[kind], 'composer']
        : EXITS[kind]
    capturedRef.current = stage
      ? {
          transition: kind,
          composer: slotRef.current?.getBoundingClientRect() ?? null,
          composerTravels,
          ghosts: captureExits(stage, exitNames),
          flight: kind === 'launch' && !reducedMotion() ? captureFlight(slotRef.current) : null,
        }
      : null
    setShown(sessionId)
    setIntro(false)
    setTransition({
      kind,
      id: (transition?.id ?? 0) + 1,
      flight: capturedRef.current?.flight !== null && capturedRef.current?.flight !== undefined,
    })
    if (!launched) {
      setComposerKey(sessionId === null ? 'new' : `s:${sessionId}`)
    }
    if (sessionId === null) {
      setGreetingKey(pickWelcomeGreeting())
    }
  }
  prevHadComposerRef.current = hasComposer

  useLayoutEffect(() => {
    const captured = capturedRef.current
    const stage = stageRef.current
    const layer = ghostLayerRef.current
    const slot = slotRef.current
    capturedRef.current = null
    launchedFromRef.current = undefined
    if (!captured || !stage || !layer || !slot || !transition) {
      return
    }
    const reduced = reducedMotion()
    const origin = stage.getBoundingClientRect()
    const cleanups: (() => void)[] = []

    // Outgoing copies fade where they were. Pointer events pass through to the new screen.
    for (const ghost of captured.ghosts) {
      const node = ghost.node
      // Entrance animations belong to the new screen; a copy carrying their markers would replay
      // them instead of fading out.
      node.removeAttribute('data-stage-enter')
      for (const marked of node.querySelectorAll('[data-stage-enter]')) {
        marked.removeAttribute('data-stage-enter')
      }
      node.classList.add(styles.ghost)
      // A copy is only a picture of what left: never focusable or clickable.
      node.inert = true
      node.dataset.ghost = ghost.name
      Object.assign(node.style, {
        top: `${ghost.rect.top - origin.top}px`,
        left: `${ghost.rect.left - origin.left}px`,
        width: `${ghost.rect.width}px`,
        height: `${ghost.rect.height}px`,
      })
      // Copies can hold running animations of their own (a pulsing drop); only the copy's
      // own exit ends it.
      const onEnd = (event: AnimationEvent) => {
        if (event.target === node) {
          node.remove()
        }
      }
      node.addEventListener('animationend', onEnd)
      layer.append(node)
      const scroller = node.querySelector<HTMLElement>('[data-message-scroll]')
      if (scroller) {
        scroller.scrollTop = ghost.scrollTop
      }
      cleanups.push(() => node.remove())
    }

    // The composer travels from where it was. Reduced motion crossfades it in place instead.
    const from = captured.composer
    if (reduced) {
      if (
        captured.transition === 'launch' ||
        captured.transition === 'home' ||
        captured.transition === 'open'
      ) {
        const fade = slot.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 150,
          easing: readMotionToken(slot, '--ui-ease-fade'),
        })
        cleanups.push(() => fade.cancel())
      }
    } else if (from && captured.composerTravels) {
      const to = slot.getBoundingClientRect()
      const dx = from.left - to.left
      const dy = from.top - to.top
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        const travel = slot.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
          {
            duration: readDurationMs(slot, '--ui-duration-slow'),
            easing: readMotionToken(slot, '--ui-ease-panel'),
            // On launch the greeting starts leaving first; the composer follows a beat later.
            delay: captured.transition === 'launch' ? 40 : 0,
            fill: 'backwards',
          }
        )
        cleanups.push(() => travel.cancel())
      }
    }

    // The sent text flies from the composer to its bubble while the composer travels down;
    // the bubble fades in under it as it lands.
    const flight = captured.flight
    const bubble = stage.querySelector<HTMLElement>('[data-turn-bubble]')
    const row = stage.querySelector<HTMLElement>(
      '[data-stage-enter="messages"] > [data-stage-message="first"]'
    )
    if (flight && bubble && row) {
      const target = bubble.querySelector<HTMLElement>('p')
      const targetRect = (target ?? bubble).getBoundingClientRect()
      const bubbleStyle = target ? null : getComputedStyle(bubble)
      const toX = targetRect.left + (bubbleStyle ? Number.parseFloat(bubbleStyle.paddingLeft) : 0)
      const toY = targetRect.top + (bubbleStyle ? Number.parseFloat(bubbleStyle.paddingTop) : 0)
      // Two layers so each axis gets its own curve: the outer layer rises fast on the panel
      // easing, the inner glides across on the standard easing, so the text arcs up and over
      // instead of cutting a straight diagonal.
      const flyer = document.createElement('div')
      const glyphs = document.createElement('div')
      flyer.className = styles.flyer
      glyphs.textContent = flight.text
      flyer.append(glyphs)
      flyer.setAttribute('aria-hidden', 'true')
      Object.assign(flyer.style, {
        left: `${flight.x - origin.left}px`,
        top: `${flight.y - origin.top}px`,
        font: flight.font,
        letterSpacing: flight.letterSpacing,
        color: flight.color,
      })
      stage.append(flyer)
      const travel = readDurationMs(stage, '--ui-duration-panel') + 80
      const fade = readDurationMs(stage, '--ui-duration-fast')
      const dx = toX - flight.x
      const dy = toY - flight.y
      const landed = travel / (travel + fade)
      const timing = { duration: travel + fade, fill: 'both' } as const
      // Rise, then fade out where the bubble's own text now sits.
      const rise = flyer.animate(
        [
          {
            transform: 'translateY(0)',
            opacity: 1,
            easing: readMotionToken(stage, '--ui-ease-panel'),
          },
          { transform: `translateY(${dy}px)`, opacity: 1, offset: landed },
          { transform: `translateY(${dy}px)`, opacity: 0 },
        ],
        timing
      )
      const glide = glyphs.animate(
        [
          { transform: 'translateX(0)', easing: readMotionToken(stage, '--ui-ease-standard') },
          { transform: `translateX(${dx}px)`, offset: landed },
          { transform: `translateX(${dx}px)` },
        ],
        timing
      )
      rise.onfinish = () => flyer.remove()
      const reveal = row.animate([{ opacity: 0 }, { opacity: 0, offset: landed }, { opacity: 1 }], {
        duration: travel + fade,
        fill: 'backwards',
      })
      cleanups.push(() => {
        rise.cancel()
        glide.cancel()
        flyer.remove()
        reveal.cancel()
      })
    }

    const settle = window.setTimeout(() => setTransition(null), SETTLE_MS)
    return () => {
      window.clearTimeout(settle)
      for (const cleanup of cleanups) {
        cleanup()
      }
    }
    // Runs once per transition; `transition.id` changes exactly when one starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transition?.id])

  // Sending from the new-chat composer is what makes the next session change a launch.
  const markSent = useCallback((fromSessionId: string | null) => {
    launchedFromRef.current = fromSessionId
  }, [])

  const mode = session ? 'chat' : 'welcome'
  return (
    <div
      ref={stageRef}
      className={styles.stage}
      data-mode={mode}
      data-transition={transition?.kind}
      data-flight={transition?.flight ? '' : undefined}
      data-intro={intro ? '' : undefined}
    >
      {session ? (
        <SessionView
          key="session"
          session={session}
          streaming={streaming}
          compacting={compacting}
          siderMode={siderMode}
        />
      ) : (
        <WelcomeAbove key="above" siderMode={siderMode} greetingKey={greetingKey} />
      )}
      <div key="composer" ref={slotRef} className={styles.composerSlot} data-stage-exit="composer">
        {session?.archived ? (
          <ArchivedChatBar sessionId={session.id} />
        ) : hasDock && ComposerDock && sessionId !== null ? (
          <>
            <ComposerDock sessionId={sessionId} onStopReply={() => stopReply(sessionId)} />
            <div className={styles.caveat}>{t('contentCaveat')}</div>
          </>
        ) : (
          <ChatInput
            instanceKey={composerKey}
            sessionId={sessionId}
            caveat={session !== undefined}
            onSent={markSent}
          />
        )}
      </div>
      {session ? null : <WelcomeBelow key="below" />}
      <div key="ghosts" ref={ghostLayerRef} className={styles.ghostLayer} aria-hidden="true" />
    </div>
  )
}

const useNoDock = () => false
