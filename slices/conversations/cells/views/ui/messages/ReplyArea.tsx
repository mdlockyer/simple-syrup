import type { DeliveredFileRef, LiveTrack } from '@simple-syrup/lib-tools'
import {
  Button,
  HoverGlide,
  IconBrowseOutline16,
  IconCheckedOutline14,
  IconChevronRightOutline14,
  IconCopyOutline16,
  IconDownloadOutline16,
  copyText,
  hoverGlideItem,
  useContextMenu,
  type MenuOption,
} from '@simple-syrup/lib-ui'
import { useLocale } from '@simple-syrup/spine/i18n'
import clsx from 'clsx'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  formatSize,
  getExtension,
  useTranslate,
  type AssistantMessage,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import type { ReplyView } from '../../view.js'
import {
  INLINE_TRACE_PREVIEW_LIMIT,
  buildInlineTrace,
  buildTurnWorkStrip,
  getFrontStageNotes,
  selectInlineTracePreview,
  type FrontStageNoteEntry,
  type InlineTrace,
} from '../../workStrip.js'
import { FileCard } from '../files/FileCard.js'
import { ChatMarkdown as Markdown } from './ChatMarkdown.js'
import { createDisclosureScroll } from './disclosureScroll.js'
import { readDurationMs, readMotionToken } from '@simple-syrup/lib-ui'
import styles from './ReplyArea.module.css'
import { Reveal } from './Reveal.js'
import { useScrollFollow } from './scrollContext.js'
import { SwapLabel } from './SwapLabel.js'
import './thinking.markdown.css'
import { DropLoader } from './DropLoader.js'

/** Trace rows, thinking paragraphs and the footer enter one by one as the trace unfolds. */
const TRACE_FLOW = [
  `.${styles.traceItem}`,
  `.${styles.inlineThinking} .syrup-markdown > *`,
  `.${styles.traceFooter}`,
].join(', ')

type LiveBodyKind = 'none' | 'detail' | 'tracks' | 'trace'

const tracksEqual = (a: readonly LiveTrack[], b: readonly LiveTrack[]): boolean =>
  a.length === b.length &&
  a.every(
    (item, index) =>
      item.id === b[index].id &&
      item.callId === b[index].callId &&
      item.label === b[index].label &&
      item.detail === b[index].detail &&
      item.status === b[index].status
  )

const useNoInspection = () => null
const useNotShown = () => false

const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * Front Stage Turn Work Strip (Tier 0 -> Tier 1 -> Tier 2 progressive disclosure):
 * - Tier 0: bounded live ticker while working, folding to a quiet summary row once settled.
 * - Tier 1: clicking the row / chevron expands a compact inline step trace (or thinking prose
 *   on thinking-only turns) in place without displacing the right-hand workspace panel.
 * - Tier 2: an explicit "Open in Activity" control inside the expanded trace opens the built-in
 *   Activity inspector cell to inspect heavy artifacts (code, screenshots, sources, reasoning)
 *   side by side.
 */
export const ReplyArea = memo(function ReplyArea({
  sessionId,
  message,
  view,
  streaming,
  compacting = false,
  stalled,
  hasResponse,
}: {
  sessionId: string
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  compacting?: boolean
  stalled: boolean
  hasResponse: boolean
}) {
  const locale = useLocale()
  const t = useTranslate()
  const { activity, requestTurnInspection } = useConversations()
  const useActiveInspection = activity?.useActiveTarget ?? useNoInspection
  const target = useActiveInspection()
  const isInspecting =
    target !== null &&
    target.sessionId === sessionId &&
    target.messageId === message.id &&
    target.tab === 'activity'
  const [expanded, setExpanded] = useState(false)
  const [cachedTracks, setCachedTracks] = useState<{
    tracks: LiveTrack[]
    overflow: number
  }>({ tracks: [], overflow: 0 })
  const [cachedDetail, setCachedDetail] = useState<string | null>(null)
  const [cachedBodyKind, setCachedBodyKind] = useState<Exclude<LiveBodyKind, 'none'>>('detail')
  const disclosureRef = useRef<HTMLDivElement | null>(null)
  const liveBodyRef = useRef<HTMLDivElement | null>(null)
  const prevBodyRef = useRef<{ kind: LiveBodyKind; height: number }>({ kind: 'none', height: 0 })
  const follow = useScrollFollow()
  const followRef = useRef(follow)
  useLayoutEffect(() => {
    followRef.current = follow
  }, [follow])
  const [disclosureScroll] = useState(() => createDisclosureScroll(() => followRef.current))

  useEffect(() => () => disclosureScroll.dispose(), [disclosureScroll])

  const tick = useTicker(streaming, 1000)
  const strip = buildTurnWorkStrip(
    message,
    view,
    streaming,
    Date.now() + tick * 0,
    stalled,
    hasResponse,
    compacting,
    locale
  )
  const notes = getFrontStageNotes(view)

  const liveTracks = strip.mode === 'live' ? strip.liveTracks : null
  const overflowTracks = strip.mode === 'live' ? strip.overflowTracks : 0
  const liveDetail = strip.mode === 'live' ? strip.detail : null
  const liveBodyKind: LiveBodyKind =
    strip.mode !== 'live'
      ? 'none'
      : expanded
        ? 'trace'
        : strip.liveTracks.length > 0
          ? 'tracks'
          : strip.detail
            ? 'detail'
            : 'none'

  useLayoutEffect(() => {
    if (liveTracks && liveTracks.length > 0) {
      setCachedTracks((prev) =>
        prev.overflow === overflowTracks && tracksEqual(prev.tracks, liveTracks)
          ? prev
          : { tracks: liveTracks, overflow: overflowTracks }
      )
    }
  }, [liveTracks, overflowTracks])

  useLayoutEffect(() => {
    if (liveDetail) {
      setCachedDetail((prev) => (prev === liveDetail ? prev : liveDetail))
    }
  }, [liveDetail])

  useLayoutEffect(() => {
    if (liveBodyKind !== 'none') {
      setCachedBodyKind((prev) => (prev === liveBodyKind ? prev : liveBodyKind))
    }
  }, [liveBodyKind])

  useLayoutEffect(() => {
    const el = liveBodyRef.current
    const prev = prevBodyRef.current
    if (!el) {
      prevBodyRef.current = { kind: liveBodyKind, height: 0 }
      return
    }
    const nextHeight = el.offsetHeight
    let morph: Animation | null = null
    if (
      prev.kind !== 'none' &&
      liveBodyKind !== 'none' &&
      prev.kind !== liveBodyKind &&
      prev.height > 0 &&
      Math.abs(prev.height - nextHeight) >= 1
    ) {
      const duration = readDurationMs(
        el,
        nextHeight < prev.height ? '--ui-duration-panel-close' : '--ui-duration-panel'
      )
      const easing = readMotionToken(el, '--ui-ease-panel')
      morph = el.animate(
        [
          { height: `${prev.height}px`, overflow: 'hidden' },
          { height: `${nextHeight}px`, overflow: 'hidden' },
        ],
        { duration, easing }
      )
      morph.onfinish = () => {
        disclosureScroll.settle()
      }
    } else if (prev.kind !== 'none' && liveBodyKind !== 'none' && prev.kind !== liveBodyKind) {
      disclosureScroll.settle()
    }
    prevBodyRef.current = { kind: liveBodyKind, height: nextHeight }
    return () => {
      morph?.cancel()
    }
  }, [liveBodyKind, disclosureScroll])

  if (strip.mode === 'hidden' && notes.length === 0) {
    return null
  }

  const toggleExpanded = () => {
    if (liveBodyRef.current) {
      prevBodyRef.current = {
        kind: prevBodyRef.current.kind,
        height: liveBodyRef.current.getBoundingClientRect().height,
      }
    }
    if (!expanded) {
      disclosureScroll.beginExpand(disclosureRef.current)
    } else {
      disclosureScroll.beginCollapse(disclosureRef.current)
    }
    setExpanded(!expanded)
  }
  // Once the trace has finished moving, finalize scroll tracking and re-sync auto-follow.
  const syncFollow = () => disclosureScroll.settle()
  const inspectActivity = (callId?: string) =>
    requestTurnInspection(sessionId, message.id, 'activity', callId)

  const trackStatusLabel = (track: LiveTrack): string | null => {
    if (track.status === 'running') {
      return track.detail ? null : t('activityTrackRunning')
    }
    if (track.status === 'finished') {
      return t('activityTrackFinished')
    }
    if (track.status === 'exhausted') {
      return t('activityTrackExhausted')
    }
    if (track.status === 'failed') {
      return t('activityTrackFailed')
    }
    return t('activityTrackStopped')
  }

  return (
    <div className={styles.area}>
      {strip.mode === 'waiting' ? (
        <div className={styles.waiting} role="status" aria-live="polite">
          <span className={styles.iconSlot}>
            <DropLoader state="working" />
          </span>
          <span className={styles.headline}>{strip.label}</span>
        </div>
      ) : strip.mode === 'live' ? (
        <div ref={disclosureRef} className={styles.liveWrap}>
          <button
            type="button"
            className={clsx(styles.stripButton, expanded && styles.stripButtonActive)}
            aria-expanded={expanded}
            aria-label={t('activityToggleTraceLabel')}
            onClick={toggleExpanded}
          >
            <span className={styles.iconSlot}>
              <DropLoader state={strip.waitingForUser ? 'your-turn' : 'working'} />
            </span>
            <SwapLabel swapKey={`live:${strip.headlineKey}`} className={styles.headline}>
              {strip.headline}
            </SwapLabel>
            <span
              className={clsx(styles.chevron, expanded && styles.chevronOpen)}
              aria-hidden="true"
            >
              <IconChevronRightOutline14 />
            </span>
          </button>

          <Reveal
            open={liveBodyKind !== 'none'}
            onSettle={syncFollow}
            flow={liveBodyKind === 'trace' ? TRACE_FLOW : undefined}
          >
            {() => {
              const activeKind = liveBodyKind === 'none' ? cachedBodyKind : liveBodyKind
              if (activeKind === 'trace') {
                const trace = buildInlineTrace(view)
                return (
                  <div ref={liveBodyRef}>
                    <InlineTraceInlay
                      messageId={message.id}
                      trace={trace}
                      streaming={streaming}
                      thinkingOnly={trace.items.length === 0 && trace.thinkingMarkdown !== null}
                      isInspecting={isInspecting}
                      onInspect={inspectActivity}
                    />
                  </div>
                )
              }
              if (activeKind === 'tracks') {
                const shownTracks =
                  strip.liveTracks.length > 0 ? strip.liveTracks : cachedTracks.tracks
                const shownOverflow =
                  strip.liveTracks.length > 0 ? strip.overflowTracks : cachedTracks.overflow
                if (shownTracks.length === 0) {
                  return null
                }
                return (
                  <div ref={liveBodyRef}>
                    <div className={styles.liveTracks} role="status" aria-live="polite">
                      {shownTracks.map((track) => {
                        const isRunning = track.status === 'running'
                        const isFailed = track.status === 'failed'
                        const isSettled = !isRunning && !isFailed
                        const showDetail = (isRunning || isFailed) && Boolean(track.detail)
                        const statusText = trackStatusLabel(track)
                        return (
                          <button
                            key={track.id}
                            type="button"
                            className={clsx(
                              styles.liveTrackRow,
                              isSettled && styles.liveTrackSettled,
                              isFailed && styles.liveTrackFailed
                            )}
                            onClick={() =>
                              track.callId ? inspectActivity(track.callId) : toggleExpanded()
                            }
                          >
                            <span className={styles.liveTrackMain}>
                              <span className={styles.liveTrackLabel}>{track.label}</span>
                              {showDetail ? (
                                <span className={styles.liveTrackDetail}>{track.detail}</span>
                              ) : null}
                            </span>
                            {statusText ? (
                              <span
                                className={clsx(
                                  styles.liveTrackStatus,
                                  isFailed && styles.liveTrackStatusError
                                )}
                              >
                                {statusText}
                              </span>
                            ) : null}
                          </button>
                        )
                      })}
                      {shownOverflow > 0 ? (
                        <button
                          type="button"
                          className={styles.liveTrackOverflow}
                          onClick={() => inspectActivity()}
                        >
                          {t('activityMoreTracks', { count: shownOverflow })}
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              }
              const shownDetail = strip.detail ?? cachedDetail
              if (!shownDetail) {
                return null
              }
              return (
                <div ref={liveBodyRef}>
                  <div className={styles.liveDetailRail} role="status" aria-live="polite">
                    <button type="button" className={styles.liveDetail} onClick={toggleExpanded}>
                      {shownDetail}
                    </button>
                  </div>
                </div>
              )
            }}
          </Reveal>
        </div>
      ) : strip.mode === 'settled' ? (
        <div ref={disclosureRef} className={styles.liveWrap}>
          <button
            type="button"
            className={clsx(
              styles.stripButton,
              styles.settledButton,
              expanded && styles.stripButtonActive
            )}
            aria-expanded={expanded}
            data-stopped={strip.stopped ? '' : undefined}
            onClick={toggleExpanded}
          >
            <span className={clsx(styles.iconSlot, strip.stopped && styles.stoppedIcon)}>
              <DropLoader state="settled" />
            </span>
            <SwapLabel swapKey="settled" className={styles.settledLabel}>
              {strip.label}
            </SwapLabel>
            <span
              className={clsx(styles.chevron, expanded && styles.chevronOpen)}
              aria-hidden="true"
            >
              <IconChevronRightOutline14 />
            </span>
          </button>

          <Reveal open={expanded} onSettle={syncFollow} flow={TRACE_FLOW}>
            {() => (
              <InlineTraceInlay
                messageId={message.id}
                trace={buildInlineTrace(view)}
                streaming={false}
                thinkingOnly={strip.thinkingOnly}
                isInspecting={isInspecting}
                onInspect={inspectActivity}
              />
            )}
          </Reveal>
        </div>
      ) : null}

      {notes.length > 0 ? <FrontStageNotes notes={notes} /> : null}
    </div>
  )
})

const findScrollParent = (el: HTMLElement): HTMLElement | null => {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node
    }
  }
  return null
}

const InlineTraceInlay = ({
  messageId,
  trace,
  streaming,
  thinkingOnly,
  isInspecting,
  onInspect,
}: {
  messageId: string
  trace: InlineTrace
  streaming: boolean
  thinkingOnly: boolean
  isInspecting: boolean
  onInspect: (callId?: string) => void
}) => {
  const t = useTranslate()
  const [showAll, setShowAll] = useState(false)
  const toggleMoreRef = useRef<HTMLButtonElement | null>(null)
  const collapseAnchorRef = useRef<{ scrollEl: HTMLElement; top: number } | null>(null)

  useLayoutEffect(() => {
    const anchor = collapseAnchorRef.current
    if (!anchor) {
      return
    }
    collapseAnchorRef.current = null
    const button = toggleMoreRef.current
    if (!button) {
      return
    }
    const delta = button.getBoundingClientRect().top - anchor.top
    if (delta !== 0) {
      anchor.scrollEl.scrollTop += delta
    }
  }, [showAll])

  const collapseSteps = () => {
    const button = toggleMoreRef.current
    const scrollEl = button ? findScrollParent(button) : null
    if (button && scrollEl) {
      collapseAnchorRef.current = { scrollEl, top: button.getBoundingClientRect().top }
    }
    setShowAll(false)
  }

  const preview = showAll
    ? {
        entries: trace.items.map((item) => ({ item, gapBefore: false })),
        hiddenCount: 0,
      }
    : selectInlineTracePreview(trace.items)
  const canCollapseList = showAll && trace.items.length > INLINE_TRACE_PREVIEW_LIMIT
  const showFooter = preview.hiddenCount > 0 || canCollapseList || trace.hasRichDetails
  const hasIcons = preview.entries.some(({ item }) => item.icon !== undefined && item.icon !== null)

  return (
    <HoverGlide className={styles.inlineTrace}>
      {thinkingOnly && trace.thinkingMarkdown ? (
        <div className={clsx(styles.inlineThinking, 'syrup-think-content')}>
          <Markdown
            content={trace.thinkingMarkdown}
            loading={streaming}
            cacheKey={`${messageId}-inline-think`}
            disableLink={false}
          />
        </div>
      ) : trace.items.length > 0 ? (
        <ul className={styles.traceList}>
          {preview.entries.map(({ item, gapBefore }, index) => {
            const prevLane = index > 0 ? preview.entries[index - 1].item.lane : undefined
            const laneBreak =
              !gapBefore &&
              index > 0 &&
              Boolean(item.lane) &&
              Boolean(prevLane) &&
              item.lane !== prevLane
            return (
              <li
                key={item.key}
                className={clsx(
                  styles.traceItem,
                  gapBefore && styles.traceItemGap,
                  laneBreak && styles.traceItemLaneBreak,
                  item.status === 'running' && styles.traceItemRunning
                )}
              >
                <button
                  type="button"
                  className={styles.traceRowButton}
                  title={item.label}
                  {...hoverGlideItem()}
                  onClick={() => onInspect(item.callId)}
                >
                  <span className={styles.traceRow}>
                    {hasIcons ? (
                      <span
                        className={clsx(
                          styles.traceIcon,
                          item.status === 'failed' && styles.traceIconError
                        )}
                        aria-hidden="true"
                      >
                        {item.icon}
                      </span>
                    ) : null}
                    <span
                      className={clsx(
                        styles.traceLabel,
                        item.status === 'running' && styles.traceLabelActive
                      )}
                    >
                      {item.label}
                    </span>
                    {item.status === 'failed' ? (
                      <span className={styles.srOnly}> ({t('activityTrackFailed')})</span>
                    ) : null}
                    {item.status === 'running' ? (
                      <span className={styles.traceRunningTag}>{t('activityTrackRunning')}</span>
                    ) : null}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : trace.thinkingMarkdown ? (
        <div className={clsx(styles.inlineThinking, 'syrup-think-content')}>
          <Markdown
            content={trace.thinkingMarkdown}
            loading={streaming}
            cacheKey={`${messageId}-inline-think`}
            disableLink={false}
          />
        </div>
      ) : null}

      {showFooter ? (
        <div className={styles.traceFooter}>
          {preview.hiddenCount > 0 ? (
            <Button
              ref={toggleMoreRef}
              variant="ghost"
              size="s"
              className={styles.traceFooterAction}
              {...hoverGlideItem()}
              onClick={() => setShowAll(true)}
            >
              {t(
                preview.hiddenCount === 1
                  ? 'activityShowMoreStepsOne'
                  : 'activityShowMoreStepsMany',
                { count: preview.hiddenCount }
              )}
            </Button>
          ) : canCollapseList ? (
            <Button
              ref={toggleMoreRef}
              variant="ghost"
              size="s"
              className={styles.traceFooterAction}
              {...hoverGlideItem()}
              onClick={collapseSteps}
            >
              {t('activityShowFewerSteps')}
            </Button>
          ) : null}
          {trace.hasRichDetails ? (
            <Button
              variant="ghost"
              size="s"
              trailingIcon={<IconChevronRightOutline14 />}
              className={clsx(styles.traceFooterAction, isInspecting && styles.inspectButtonActive)}
              aria-pressed={isInspecting}
              {...hoverGlideItem(isInspecting)}
              onClick={() => onInspect()}
            >
              {isInspecting ? t('activityViewingInPanel') : t('activityOpenInPanel')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </HoverGlide>
  )
}

const FrontStageNotes = ({ notes }: { notes: readonly FrontStageNoteEntry[] }) => {
  const t = useTranslate()
  return (
    <div className={styles.frontAsks}>
      {notes.map(({ key, note }) => {
        if (note.status === 'skipped') {
          return (
            <div key={key} className={styles.frontAskRow}>
              <IconCheckedOutline14 />
              <span>{t('noteSkipped')}</span>
            </div>
          )
        }
        const answered = note.items.filter((item) =>
          Array.isArray(item.value) ? item.value.length > 0 : Boolean(item.value)
        )
        if (answered.length === 0) {
          return null
        }
        return (
          <div key={key} className={styles.frontAskRow}>
            {answered.map((item) => (
              <span key={item.id} className={styles.askEntry}>
                <span className={styles.askEntryKey}>{item.label}:</span>
                <span className={styles.askEntryVal}>
                  {Array.isArray(item.value) ? item.value.join(', ') : item.value}
                </span>
              </span>
            ))}
          </div>
        )
      })}
    </div>
  )
}

/** 统一的可预览与下载文件卡片：点击在右侧文件面板预览（未挂载预览切片时直接保存），右侧按钮可直接保存 */
export const DeliveredFileCard = ({
  sessionId,
  file,
}: {
  sessionId: string
  file: DeliveredFileRef
}) => {
  const t = useTranslate()
  const contextMenu = useContextMenu()
  const { blobs, deps, showNotice } = useConversations()
  const [missing, setMissing] = useState(false)
  const shownFile = { kind: 'delivered', file } as const
  const useIsFileShown = deps.ui.useIsFileShown ?? useNotShown
  const isOpen = useIsFileShown(sessionId, shownFile)

  const downloadStoredFile = async (): Promise<boolean> => {
    const blob = await blobs.get(file.id)
    if (!blob) {
      return false
    }
    await deps.ui.saveFile(file.name, blob)
    return true
  }

  const triggerDownload = () => {
    void downloadStoredFile().then(
      (ok) => setMissing(!ok),
      () => setMissing(true)
    )
  }

  const ext = getExtension(file.name)
  const versionTag = file.version !== undefined && file.version > 1 ? `v${file.version}` : undefined
  const subtitle = [ext, formatSize(file.size), versionTag].filter(Boolean).join(' · ')

  return (
    <FileCard
      name={file.name}
      title={file.title}
      size={file.size}
      subtitle={missing ? t('fileUnavailable') : subtitle}
      status={missing ? 'error' : 'done'}
      error={missing ? t('fileUnavailable') : undefined}
      active={isOpen}
      onOpen={deps.ui.openFile ? () => deps.ui.openFile?.(sessionId, shownFile) : triggerDownload}
      onDownload={triggerDownload}
      onContextMenu={(event) => {
        const options: MenuOption[] = [
          ...(deps.ui.openFile && !missing
            ? [
                {
                  key: 'open-preview',
                  label: t('openPreview'),
                  icon: <IconBrowseOutline16 />,
                  onSelect: () => deps.ui.openFile?.(sessionId, shownFile),
                },
              ]
            : []),
          ...(!missing
            ? [
                {
                  key: 'save-file',
                  label: t('previewSaveFile'),
                  icon: <IconDownloadOutline16 />,
                  onSelect: triggerDownload,
                },
              ]
            : []),
          {
            key: 'copy-file-name',
            label: t('copyFileName'),
            icon: <IconCopyOutline16 />,
            onSelect: () => {
              void copyText(file.name).then((ok) => {
                if (!ok) {
                  showNotice({ key: 'copyFailed' })
                }
              })
            },
          },
        ]
        contextMenu.open(event, options, { ariaLabel: file.title || file.name })
      }}
    />
  )
}
