import { Markdown } from '@simple-syrup/lib-markdown'
import type { ToolStepVisualArtifact } from '@simple-syrup/lib-tools'
import {
  EmptyState,
  HoverGlide,
  IconActivityOutline16,
  IconButton,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconChevronUpOutline14,
  IconCloseOutline16,
  IconCodeOutline14,
  IconThinkOutline16,
  SegmentedControl,
  createAutoFollowScroll,
  hoverGlideItem,
} from '@simple-syrup/lib-ui'
import { useLocale, type Locale } from '@simple-syrup/spine/i18n'
import clsx from 'clsx'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { EvidenceShelf } from './EvidenceShelf.js'
import { GenericStepDetail } from './GenericStepView.js'
import { activityInspectorMessages } from './messages.js'
import { SourceCard } from './SourceCard.js'
import type { ActivityPanelState } from './state.js'
import './activityMarkdown.css'
import {
  buildActivityTimeline,
  groupPhaseSteps,
  type ActivityLanePhase,
  type ActivityStepRecord,
  type ActivityThinkingRound,
  type ActivityTimeline,
  type ActivityVisualItem,
} from './timeline.js'
import type {
  ActivityInspectorCellDeps,
  ActivitySelection,
  ActivitySource,
  ActivityTab,
  SessionTurnSummary,
  TurnSnapshot,
} from './types.js'
import { VisualLightbox } from './VisualLightbox.js'
import styles from './ActivityPanel.module.css'

const EMPTY_VISUALS: readonly ActivityVisualItem[] = []
const NO_TURNS: readonly SessionTurnSummary[] = []

const escapeAttr = (value: string) =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')

const useLiveElapsedSeconds = (active: boolean, startedAt: number | null): number | null => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || startedAt === null) {
      return
    }
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active, startedAt])
  if (!active || startedAt === null) {
    return null
  }
  return Math.max(0, Math.round((now - startedAt) / 1000))
}

const LiveRunningStatus = ({
  streaming,
  startedAt,
  verb,
}: {
  streaming: boolean
  startedAt?: number
  verb: string
}) => {
  const t = activityInspectorMessages.useTranslate()
  const elapsed = useLiveElapsedSeconds(streaming, startedAt ?? null)
  const label =
    elapsed !== null && elapsed >= 2 ? t('stepRunningSeconds', { verb, seconds: elapsed }) : verb
  return <span className={styles.statusRunning}>{label}</span>
}

const ReasoningSection = ({
  messageId,
  rounds,
  staticSeconds,
  completedThinkingMs,
  activeStartedAt,
  defaultOpen,
  loading,
}: {
  messageId: string
  rounds: readonly ActivityThinkingRound[]
  staticSeconds: number | null
  completedThinkingMs: number
  activeStartedAt: number | null
  defaultOpen: boolean
  loading: boolean
}) => {
  const t = activityInspectorMessages.useTranslate()
  const [open, setOpen] = useState(defaultOpen)
  const liveDelta = useLiveElapsedSeconds(loading, activeStartedAt)
  const liveTotalSeconds =
    loading && liveDelta !== null
      ? Math.max(1, Math.round(completedThinkingMs / 1000) + liveDelta)
      : staticSeconds

  const heading = loading
    ? liveTotalSeconds !== null
      ? t('reasoningStreamingSeconds', { seconds: liveTotalSeconds })
      : t('reasoningStreaming')
    : staticSeconds !== null
      ? t('reasoningSeconds', { seconds: staticSeconds })
      : t('reasoningTitle')

  return (
    <div className={styles.reasoningBlock}>
      <button
        type="button"
        className={styles.rowButton}
        aria-expanded={open}
        {...hoverGlideItem()}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.rowIcon} aria-hidden="true">
          <IconThinkOutline16 />
        </span>
        <span className={styles.rowHeading}>{heading}</span>
        <span className={styles.rowTrailing}>
          <span className={styles.rowChevron} aria-hidden="true">
            {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
          </span>
        </span>
      </button>
      {open ? (
        <div className={clsx(styles.stepDetail, 'syrup-think-content')}>
          {rounds.length >= 2 ? (
            <div className={styles.reasoningRounds}>
              {rounds.map((round, roundIndex) => (
                <div
                  key={round.key}
                  className={clsx(
                    styles.reasoningRound,
                    roundIndex > 0 && styles.reasoningRoundDivider
                  )}
                >
                  <Markdown
                    content={round.markdown}
                    loading={loading && roundIndex === rounds.length - 1}
                    cacheKey={`${messageId}-${round.key}`}
                    disableLink={false}
                  />
                </div>
              ))}
            </div>
          ) : rounds[0] ? (
            <Markdown
              content={rounds[0].markdown}
              loading={loading}
              cacheKey={`${messageId}-think`}
              disableLink={false}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

const ActivityStepRow = ({
  item,
  phase,
  sessionId,
  streaming,
  capabilityState,
  open,
  selected,
  onToggle,
  openLink,
  openFile,
  openVisual,
  renderMarkdown,
}: {
  item: ActivityStepRecord
  phase: ActivityLanePhase
  sessionId: string
  streaming: boolean
  capabilityState: unknown
  open: boolean
  selected: boolean
  onToggle: () => void
  openLink: (event: MouseEvent, url: string) => void
  openFile?: ActivityInspectorCellDeps['openFile']
  openVisual: (visual: ToolStepVisualArtifact) => void
  renderMarkdown: (props: { readonly content: string; readonly cacheKey: string }) => ReactNode
}) => {
  const t = activityInspectorMessages.useTranslate()
  const DetailView = phase.presenter?.renderStepDetail ?? GenericStepDetail
  const icon = item.summary?.icon ?? <IconCodeOutline14 />
  const runningVerb =
    item.entry.result?.progress?.detail || item.summary?.liveVerb || t('stepStatusRunning')

  const rowContent = (
    <>
      <span
        className={clsx(styles.rowIcon, item.status === 'error' && styles.rowIconError)}
        aria-hidden="true"
      >
        {icon}
      </span>
      <span className={clsx(styles.rowLabel, item.status === 'running' && styles.rowLabelActive)}>
        {item.label}
      </span>
      <span className={styles.rowTrailing}>
        {item.status === 'running' ? (
          <LiveRunningStatus
            streaming={streaming}
            startedAt={item.entry.result?.startedAt}
            verb={runningVerb}
          />
        ) : item.status === 'error' ? (
          <span className={styles.statusError}>{t('stepStatusFailed')}</span>
        ) : item.summary?.meta ? (
          <span className={styles.rowMeta}>{item.summary.meta}</span>
        ) : null}
        {item.hasDetail ? (
          <span className={styles.rowChevron} aria-hidden="true">
            {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
          </span>
        ) : null}
      </span>
    </>
  )

  return (
    <div
      className={clsx(styles.stepBlock, selected && styles.stepSelected)}
      data-activity-call-id={item.callId}
      data-activity-selected={selected ? 'true' : undefined}
    >
      {item.hasDetail ? (
        <button
          type="button"
          className={clsx(
            styles.rowButton,
            open && styles.rowButtonOpen,
            open && selected && styles.rowButtonSelected
          )}
          title={item.label}
          aria-expanded={open}
          {...hoverGlideItem(open && selected)}
          onClick={onToggle}
        >
          {rowContent}
        </button>
      ) : (
        <div
          className={clsx(styles.rowStatic, selected && styles.rowButtonSelected)}
          title={item.label}
        >
          {rowContent}
        </div>
      )}
      {item.hasDetail && open ? (
        <div className={styles.stepDetail}>
          {item.precedingNote ? (
            <div className={clsx(styles.precedingNote, 'syrup-activity-note')}>
              <Markdown
                content={item.precedingNote}
                loading={false}
                cacheKey={`${item.callId}-note`}
                disableLink={false}
              />
            </div>
          ) : null}
          <DetailView
            sessionId={sessionId}
            entry={item.entry}
            streaming={streaming}
            now={Date.now()}
            capabilityState={capabilityState}
            openLink={openLink}
            openFile={openFile}
            openVisual={openVisual}
            renderMarkdown={renderMarkdown}
          />
        </div>
      ) : null}
    </div>
  )
}

const SourcesView = ({
  cited,
  other,
  all,
  onOpenLink,
}: {
  cited: ActivitySource[]
  other: ActivitySource[]
  all: ActivitySource[]
  onOpenLink: (event: MouseEvent, url: string) => void
}) => {
  const t = activityInspectorMessages.useTranslate()
  if (cited.length === 0) {
    return (
      <div className={styles.sourceSection}>
        {all.map((source) => (
          <SourceCard
            key={source.url}
            source={source}
            className={styles.sourceItem}
            onOpenLink={onOpenLink}
          />
        ))}
      </div>
    )
  }
  return (
    <div className={styles.sourceSections}>
      <section className={styles.sourceSection} aria-label={t('citedHeading')}>
        <div className={styles.sourceSectionHeading}>
          {t('citedHeading')} ({cited.length})
        </div>
        {cited.map((source) => (
          <SourceCard
            key={source.url}
            source={source}
            citationIndex={source.index}
            className={styles.sourceItem}
            onOpenLink={onOpenLink}
          />
        ))}
      </section>
      {other.length > 0 ? (
        <section className={styles.sourceSection} aria-label={t('otherSourcesHeading')}>
          <div className={styles.sourceSectionHeading}>
            {t('otherSourcesHeading')} ({other.length})
          </div>
          {other.map((source) => (
            <SourceCard
              key={source.url}
              source={source}
              className={styles.sourceItem}
              onOpenLink={onOpenLink}
            />
          ))}
        </section>
      ) : null}
    </div>
  )
}

type LightboxState = {
  readonly messageId: string
  readonly index: number
  readonly fallback?: ActivityVisualItem
}

const sameSummary = (a: SessionTurnSummary, b: SessionTurnSummary) =>
  a.messageId === b.messageId &&
  a.turnNumber === b.turnNumber &&
  a.promptExcerpt === b.promptExcerpt &&
  a.streaming === b.streaming &&
  a.hasActivity === b.hasActivity

const sameTurn = (a: TurnSnapshot | null, b: TurnSnapshot | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.sessionId === b.sessionId &&
    a.messageId === b.messageId &&
    a.status === b.status &&
    a.streaming === b.streaming &&
    a.blocks === b.blocks &&
    a.capabilityState === b.capabilityState)

export const createActivityPanel = (
  state: ActivityPanelState,
  deps: ActivityInspectorCellDeps,
  resolveMessageId: (selection: ActivitySelection) => string | null
) => {
  const timelinesByLocale = new Map<Locale, WeakMap<TurnSnapshot, ActivityTimeline>>()
  const timelineFor = (turn: TurnSnapshot, locale: Locale): ActivityTimeline => {
    let bucket = timelinesByLocale.get(locale)
    if (!bucket) {
      bucket = new WeakMap<TurnSnapshot, ActivityTimeline>()
      timelinesByLocale.set(locale, bucket)
    }
    let timeline = bucket.get(turn)
    if (!timeline) {
      timeline = buildActivityTimeline(turn, deps.getPresenter, undefined, locale)
      bucket.set(turn, timeline)
    }
    return timeline
  }

  const renderMarkdown = ({
    content,
    cacheKey,
  }: {
    readonly content: string
    readonly cacheKey: string
  }) => <Markdown content={content} loading={false} cacheKey={cacheKey} disableLink={false} />

  const openLink = (event: MouseEvent, url: string) => {
    if (deps.openInApp && /^https?:\/\//i.test(url)) {
      event.preventDefault()
      deps.openInApp(url)
    }
  }

  const subscribeAll = (listener: () => void) => {
    const unsubTurns = deps.turnSource.subscribe(listener)
    const unsubReading = deps.transcript?.subscribeToReading(listener)
    return () => {
      unsubTurns()
      unsubReading?.()
    }
  }

  const TurnBody = memo(function TurnBody({
    turn,
    timeline,
    focusedCallId,
    focusNonce,
    onOpenVisual,
  }: {
    turn: TurnSnapshot
    timeline: ActivityTimeline
    focusedCallId: string | null
    focusNonce: number
    onOpenVisual: (messageId: string, index: number, fallback?: ActivityVisualItem) => void
  }) {
    const locale = useLocale()
    const t = activityInspectorMessages.useTranslate()
    const live = Boolean(turn.streaming && turn.status === 'streaming')
    const scrollRef = useRef<HTMLDivElement>(null)
    const contentRef = useRef<HTMLDivElement>(null)

    const groupedPhases = useMemo(
      () =>
        timeline.phases.map((phase) => ({
          phase,
          displayItems: groupPhaseSteps(phase.items, locale),
        })),
      [timeline.phases, locale]
    )

    const groupKeyContaining = useCallback(
      (callId: string | null): string | null => {
        if (!callId) {
          return null
        }
        for (const { displayItems } of groupedPhases) {
          for (const item of displayItems) {
            if (item.kind === 'group' && item.items.some((step) => step.callId === callId)) {
              return item.key
            }
          }
        }
        return null
      },
      [groupedPhases]
    )

    const [openStepIds, setOpenStepIds] = useState<ReadonlySet<string>>(() =>
      focusedCallId ? new Set([focusedCallId]) : new Set()
    )
    const [openGroupKeys, setOpenGroupKeys] = useState<ReadonlySet<string>>(() => {
      const initialGroup = groupKeyContaining(focusedCallId)
      return initialGroup ? new Set([initialGroup]) : new Set()
    })
    const [selectedCallId, setSelectedCallId] = useState<string | null>(focusedCallId)

    useEffect(() => {
      if (!focusedCallId) {
        return
      }
      setSelectedCallId(focusedCallId)
      setOpenStepIds((prev) => (prev.has(focusedCallId) ? prev : new Set(prev).add(focusedCallId)))
      const groupKey = groupKeyContaining(focusedCallId)
      if (groupKey) {
        setOpenGroupKeys((prev) => (prev.has(groupKey) ? prev : new Set(prev).add(groupKey)))
      }
      const frame = requestAnimationFrame(() => {
        const node = contentRef.current?.querySelector<HTMLElement>(
          `[data-activity-call-id="${escapeAttr(focusedCallId)}"]`
        )
        if (node) {
          const reduced =
            typeof window !== 'undefined' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches
          node.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
        }
      })
      return () => cancelAnimationFrame(frame)
    }, [focusedCallId, focusNonce, groupKeyContaining])

    useEffect(() => {
      const scroll = scrollRef.current
      const content = contentRef.current
      if (!live || !scroll || !content) {
        return
      }
      const autoFollow = createAutoFollowScroll(scroll)
      autoFollow.followToBottom()
      const observer = new ResizeObserver(() => {
        autoFollow.followToBottom()
      })
      observer.observe(content)
      return () => {
        observer.disconnect()
        autoFollow.dispose()
      }
    }, [live])

    const toggleStep = (callId: string) => {
      const closing = openStepIds.has(callId)
      setOpenStepIds((prev) => {
        const next = new Set(prev)
        if (next.has(callId)) {
          next.delete(callId)
        } else {
          next.add(callId)
        }
        return next
      })
      setSelectedCallId((value) => (closing ? (value === callId ? null : value) : callId))
    }

    const toggleGroup = (key: string) => {
      setOpenGroupKeys((prev) => {
        const next = new Set(prev)
        if (next.has(key)) {
          next.delete(key)
        } else {
          next.add(key)
        }
        return next
      })
    }

    const visuals = timeline.visuals
    const openVisualForStep = (
      callId: string,
      stepLabel: string,
      visual: ToolStepVisualArtifact
    ) => {
      const exact = visuals.findIndex((item) => item.callId === callId && item.src === visual.src)
      const bySrc = exact >= 0 ? exact : visuals.findIndex((item) => item.src === visual.src)
      if (bySrc >= 0) {
        onOpenVisual(turn.messageId, bySrc)
        return
      }
      onOpenVisual(turn.messageId, 0, {
        key: `${callId}-fallback`,
        callId,
        stepLabel,
        src: visual.src,
        alt: visual.alt,
        ...(visual.caption ? { caption: visual.caption } : {}),
        ...(visual.href ? { href: visual.href } : {}),
      })
    }

    if (timeline.phases.length === 0 && timeline.thinkingRounds.length === 0) {
      return (
        <div className={styles.emptyWrap}>
          <EmptyState compact icon={<IconActivityOutline16 />} title={t('chapterNoActivity')} />
        </div>
      )
    }

    const hasReasoning = timeline.thinkingRounds.length > 0
    const activeReasoning =
      live &&
      timeline.activeThinkingStartedAt !== null &&
      timeline.thinkingBlocks.at(-1)?.endedAt === undefined

    return (
      <div ref={scrollRef} className={styles.content}>
        <div ref={contentRef} className={styles.turnBody}>
          <div className={styles.bodyStack}>
            <EvidenceShelf
              files={timeline.files}
              visuals={timeline.visuals}
              onOpenFile={
                deps.openFile ? (file) => deps.openFile?.(turn.sessionId, file) : undefined
              }
              onOpenVisual={(index) => onOpenVisual(turn.messageId, index)}
            />
            <HoverGlide className={styles.stream}>
              {hasReasoning ? (
                <ReasoningSection
                  key={`${turn.messageId}-reasoning`}
                  messageId={turn.messageId}
                  rounds={timeline.thinkingRounds}
                  staticSeconds={timeline.thinkingSeconds}
                  completedThinkingMs={timeline.completedThinkingMs}
                  activeStartedAt={timeline.activeThinkingStartedAt}
                  defaultOpen={timeline.thinkingOnly}
                  loading={activeReasoning}
                />
              ) : null}
              {groupedPhases.map(({ phase, displayItems }, index) => {
                const capState = phase.capabilityId
                  ? turn.capabilityState?.[phase.capabilityId]
                  : undefined
                if (
                  phase.presenter &&
                  !phase.presenter.renderStepDetail &&
                  phase.presenter.renderActivity
                ) {
                  const CustomView = phase.presenter.renderActivity
                  return (
                    <div key={phase.key} className={styles.customPhase}>
                      <CustomView
                        sessionId={turn.sessionId}
                        lane={phase.lane}
                        entries={phase.entries}
                        streaming={live}
                        now={Date.now()}
                        capabilityState={capState}
                        openLink={openLink}
                        openFile={deps.openFile}
                        renderMarkdown={renderMarkdown}
                        focusedCallId={focusedCallId}
                        focusNonce={focusNonce}
                      />
                    </div>
                  )
                }
                const prevPhase = index > 0 ? groupedPhases[index - 1]?.phase : null
                const laneShift = prevPhase?.type === 'lane' && prevPhase.lane !== phase.lane
                return (
                  <div
                    key={phase.key}
                    className={clsx(styles.stepGroup, laneShift && styles.laneGap)}
                  >
                    {displayItems.map((entry) => {
                      if (entry.kind === 'step') {
                        const { item } = entry
                        return (
                          <ActivityStepRow
                            key={item.callId}
                            item={item}
                            phase={phase}
                            sessionId={turn.sessionId}
                            streaming={live}
                            capabilityState={capState}
                            open={openStepIds.has(item.callId)}
                            selected={selectedCallId === item.callId}
                            onToggle={() => toggleStep(item.callId)}
                            openLink={openLink}
                            openFile={deps.openFile}
                            openVisual={(visual) =>
                              openVisualForStep(item.callId, item.label, visual)
                            }
                            renderMarkdown={renderMarkdown}
                          />
                        )
                      }
                      const groupOpen = openGroupKeys.has(entry.key)
                      const groupIcon = entry.items[0]?.summary?.icon ?? <IconCodeOutline14 />
                      return (
                        <div key={entry.key} className={styles.stepBlock}>
                          <button
                            type="button"
                            className={styles.rowButton}
                            aria-expanded={groupOpen}
                            {...hoverGlideItem()}
                            onClick={() => toggleGroup(entry.key)}
                          >
                            <span className={styles.rowIcon} aria-hidden="true">
                              {groupIcon}
                            </span>
                            <span className={styles.rowLabel}>{entry.label}</span>
                            <span className={styles.rowTrailing}>
                              <span className={styles.rowChevron} aria-hidden="true">
                                {groupOpen ? (
                                  <IconChevronDownOutline14 />
                                ) : (
                                  <IconChevronRightOutline14 />
                                )}
                              </span>
                            </span>
                          </button>
                          {groupOpen ? (
                            <div className={styles.groupChildren}>
                              {entry.items.map((item) => (
                                <ActivityStepRow
                                  key={item.callId}
                                  item={item}
                                  phase={phase}
                                  sessionId={turn.sessionId}
                                  streaming={live}
                                  capabilityState={capState}
                                  open={openStepIds.has(item.callId)}
                                  selected={selectedCallId === item.callId}
                                  onToggle={() => toggleStep(item.callId)}
                                  openLink={openLink}
                                  openFile={deps.openFile}
                                  openVisual={(visual) =>
                                    openVisualForStep(item.callId, item.label, visual)
                                  }
                                  renderMarkdown={renderMarkdown}
                                />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </HoverGlide>
          </div>
        </div>
      </div>
    )
  })

  const ActivityPanel = ({ topActions }: { topActions?: ReactNode } = {}) => {
    const locale = useLocale()
    const t = activityInspectorMessages.useTranslate()
    const selection = state.useStore((s) => s.selection)
    const layoutSessionId = deps.panel.useLayout((layout) => layout.activeSessionId)
    const lastSelectionRef = useRef<ActivitySelection | null>(selection)
    if (selection) {
      lastSelectionRef.current = selection
    }
    const activeSelection = selection ?? lastSelectionRef.current
    const sessionId = activeSelection?.sessionId ?? layoutSessionId
    const pinned = activeSelection?.kind === 'pinned' ? activeSelection : null
    const pinnedId = pinned?.messageId ?? null

    const turnsRef = useRef<readonly SessionTurnSummary[]>(NO_TURNS)
    const getTurns = useCallback((): readonly SessionTurnSummary[] => {
      if (!sessionId) {
        return NO_TURNS
      }
      const summaries: readonly SessionTurnSummary[] = deps.turnSource.listTurns
        ? deps.turnSource.listTurns(sessionId)
        : pinnedId
          ? [
              {
                messageId: pinnedId,
                turnNumber: 1,
                promptExcerpt: '',
                streaming: false,
                hasActivity: true,
              },
            ]
          : []
      const prev = turnsRef.current
      if (
        prev.length === summaries.length &&
        summaries.every((summary, idx) => prev[idx] && sameSummary(prev[idx], summary))
      ) {
        return prev
      }
      turnsRef.current = summaries
      return summaries
    }, [sessionId, pinnedId])
    const turns = useSyncExternalStore(subscribeAll, getTurns, getTurns)

    const getDisplayedId = () => (activeSelection ? resolveMessageId(activeSelection) : null)
    const displayedId = useSyncExternalStore(subscribeAll, getDisplayedId, getDisplayedId)
    const resolvedIndex = turns.findIndex((turn) => turn.messageId === displayedId)
    const activeIndex = resolvedIndex >= 0 ? resolvedIndex : turns.length - 1
    const activeSummary = activeIndex >= 0 ? (turns[activeIndex] ?? null) : null
    const activeMessageId = activeSummary?.messageId ?? displayedId

    const turnRef = useRef<TurnSnapshot | null>(null)
    const getActiveTurn = useCallback((): TurnSnapshot | null => {
      if (!sessionId || !activeMessageId) {
        return null
      }
      const next = deps.turnSource.getTurn(sessionId, activeMessageId)
      if (sameTurn(turnRef.current, next)) {
        return turnRef.current
      }
      turnRef.current = next
      return next
    }, [sessionId, activeMessageId])
    const activeTurn = useSyncExternalStore(subscribeAll, getActiveTurn, getActiveTurn)

    const timeline = activeTurn ? timelineFor(activeTurn, locale) : null
    const sourceCount = timeline?.sources.all.length ?? 0
    const hasSources = sourceCount > 0
    const effectiveTab: ActivityTab = hasSources ? (activeSelection?.tab ?? 'activity') : 'activity'

    const [lightbox, setLightbox] = useState<LightboxState | null>(null)
    const openVisual = useCallback(
      (messageId: string, index: number, fallback?: ActivityVisualItem) =>
        setLightbox({ messageId, index, ...(fallback ? { fallback } : {}) }),
      []
    )
    const lightboxTurn =
      lightbox && sessionId ? deps.turnSource.getTurn(sessionId, lightbox.messageId) : null
    const lightboxVisuals = lightbox?.fallback
      ? [lightbox.fallback]
      : lightboxTurn
        ? timelineFor(lightboxTurn, locale).visuals
        : EMPTY_VISUALS
    const inspectStep = useCallback(
      (callId: string) => {
        if (sessionId && lightbox) {
          state.toggleTurn(sessionId, lightbox.messageId, 'activity', callId)
        }
      },
      [sessionId, lightbox]
    )

    const focusedCallId =
      pinned && pinned.messageId === activeMessageId ? (pinned.focusedCallId ?? null) : null
    const focusNonce = pinned && pinned.messageId === activeMessageId ? (pinned.focusNonce ?? 0) : 0
    const total = turns.length
    const stepTo = (index: number) => {
      const target = turns[index]
      if (target && sessionId) {
        state.pinTurn(sessionId, target.messageId)
      }
    }

    const turnNumber =
      activeSummary && deps.turnSource.listTurns
        ? activeIndex + 1
        : (activeSummary?.turnNumber ?? 1)
    const promptTitle = activeSummary?.promptExcerpt || t('turnShortLabel', { number: turnNumber })

    return (
      <div className={clsx(styles.root, 'syrup-activity-panel')}>
        <header className={styles.header} data-tauri-drag-region="">
          <div className={styles.headerLeading} data-tauri-drag-region="">
            <h2 className={styles.srOnly}>{t('panelTitle')}</h2>
            {hasSources ? (
              <SegmentedControl<ActivityTab>
                size="sm"
                value={effectiveTab}
                ariaLabel={t('panelTitle')}
                onChange={(tab) => state.setTab(tab)}
                options={[
                  { value: 'activity', label: t('tabSteps') },
                  { value: 'sources', label: `${t('tabSources')} ${sourceCount}` },
                ]}
              />
            ) : (
              <span className={styles.panelTitle}>{t('tabSteps')}</span>
            )}
          </div>

          <div className={styles.topActions}>
            {topActions}
            <IconButton
              size="xs"
              icon={<IconCloseOutline16 />}
              tooltip={t('close')}
              tooltipPlacement="bottom"
              aria-label={t('close')}
              onClick={state.close}
            />
          </div>
        </header>

        {total >= 2 && activeSummary && sessionId ? (
          <div className={styles.turnBar}>
            <button
              type="button"
              className={styles.turnPromptButton}
              title={t('jumpToTurn')}
              onClick={() => state.selectTurn(sessionId, activeSummary.messageId)}
            >
              {promptTitle}
            </button>
            <div className={styles.turnNav}>
              {activeSummary.streaming ? (
                <span className={styles.turnLive}>
                  <span className={styles.liveDot} />
                  {t('liveStatus')}
                </span>
              ) : null}
              <span className={styles.turnCounter}>
                {t('turnCounter', { current: activeIndex + 1, total })}
              </span>
              <IconButton
                size="xs"
                icon={<IconChevronUpOutline14 />}
                tooltip={t('previousTurn')}
                tooltipPlacement="bottom"
                aria-label={t('previousTurn')}
                disabled={activeIndex <= 0}
                onClick={() => stepTo(activeIndex - 1)}
              />
              <IconButton
                size="xs"
                icon={<IconChevronDownOutline14 />}
                tooltip={t('nextTurn')}
                tooltipPlacement="bottom"
                aria-label={t('nextTurn')}
                disabled={activeIndex < 0 || activeIndex >= total - 1}
                onClick={() => stepTo(activeIndex + 1)}
              />
            </div>
          </div>
        ) : null}

        {!activeTurn || !timeline ? (
          <div className={styles.emptyWrap}>
            <EmptyState
              compact
              icon={<IconActivityOutline16 />}
              title={t('emptyTitle')}
              description={t('emptySession')}
            />
          </div>
        ) : effectiveTab === 'sources' && hasSources ? (
          <div className={styles.content}>
            <div className={styles.turnBody}>
              <SourcesView
                cited={timeline.sources.cited}
                other={timeline.sources.other}
                all={timeline.sources.all}
                onOpenLink={openLink}
              />
            </div>
          </div>
        ) : (
          <TurnBody
            key={activeTurn.messageId}
            turn={activeTurn}
            timeline={timeline}
            focusedCallId={focusedCallId}
            focusNonce={focusNonce}
            onOpenVisual={openVisual}
          />
        )}

        <VisualLightbox
          visuals={lightboxVisuals}
          activeIndex={lightbox?.index ?? null}
          onChangeIndex={(nextIndex) =>
            setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setLightbox(null)}
          onInspectStep={inspectStep}
          onOpenLink={openLink}
        />
      </div>
    )
  }

  return ActivityPanel
}
