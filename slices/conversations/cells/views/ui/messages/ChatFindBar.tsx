import {
  IconButton,
  IconChevronDownOutline14,
  IconChevronUpOutline14,
  IconCloseOutline16,
  IconSearchOutline16,
} from '@deepseek-chat/lib-ui'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslate } from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import {
  collectTranscriptMatches,
  createTranscriptHighlightSession,
  scrollMatchIntoView,
  type TranscriptHighlightSession,
} from './findInTranscript.js'
import { useScrollFollow } from './scrollContext.js'
import styles from './ChatFindBar.module.css'

/**
 * Floating in-chat find bar (`Cmd+F` / `Edit -> Find in Chat`).
 * Uses the CSS Custom Highlight API for zero-DOM-mutation highlighting across
 * Markdown, code blocks, and user bubbles, anchored clear of the header and minimap rail.
 */
export const ChatFindBar = ({
  sessionId,
  contentVersion,
  scrollRef,
  contentRef,
}: {
  sessionId: string
  contentVersion: string
  scrollRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
}) => {
  const t = useTranslate()
  const follow = useScrollFollow()
  const { useChatFind, closeChatFind } = useConversations()
  const open = useChatFind((state) => state.open)
  const focusNonce = useChatFind((state) => state.focusNonce)
  const stepNonce = useChatFind((state) => state.stepNonce)
  const stepDirection = useChatFind((state) => state.stepDirection)

  const [query, setQuery] = useState('')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)

  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const activeIndexRef = useRef(0)
  const highlightRef = useRef<TranscriptHighlightSession | null>(null)
  const lastStepNonceRef = useRef(stepNonce)
  const lastScrolledQueryRef = useRef('')

  const getHighlighter = useCallback(() => {
    highlightRef.current ??= createTranscriptHighlightSession()
    return highlightRef.current
  }, [])

  const clearHighlights = useCallback(() => {
    rangesRef.current = []
    activeIndexRef.current = 0
    lastScrolledQueryRef.current = ''
    setMatchCount(0)
    setActiveIndex(0)
    highlightRef.current?.clear()
  }, [])

  const focusMatch = useCallback(
    (nextIndex: number, scrollToMatch: boolean) => {
      const ranges = rangesRef.current
      if (ranges.length === 0) {
        activeIndexRef.current = 0
        setActiveIndex(0)
        getHighlighter().clear()
        return
      }
      const wrapped = ((nextIndex % ranges.length) + ranges.length) % ranges.length
      activeIndexRef.current = wrapped
      setActiveIndex(wrapped)
      getHighlighter().apply(ranges, wrapped)
      const target = ranges[wrapped]
      const scroll = scrollRef.current
      if (scrollToMatch && target && scroll) {
        follow.stop()
        scrollMatchIntoView(scroll, target)
      }
    },
    [follow, getHighlighter, scrollRef]
  )

  // Focus & select the input whenever Cmd+F is triggered.
  useEffect(() => {
    if (!open) {
      return
    }
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open, focusNonce])

  // Clear highlights whenever closed, unmounted, or switching sessions.
  useEffect(() => {
    if (!open) {
      clearHighlights()
    }
  }, [open, clearHighlights])

  useEffect(() => {
    clearHighlights()
  }, [sessionId, clearHighlights])

  useEffect(() => () => highlightRef.current?.clear(), [])

  // Re-collect ranges whenever the query or visible transcript content changes.
  useEffect(() => {
    if (!open) {
      return
    }
    const trimmed = query.trim()
    if (!trimmed) {
      clearHighlights()
      return
    }
    const queryKey = `${sessionId}\0${trimmed}`
    const frame = requestAnimationFrame(() => {
      const content = contentRef.current
      if (!content) {
        return
      }
      const nextRanges = collectTranscriptMatches(content, trimmed)
      rangesRef.current = nextRanges
      setMatchCount(nextRanges.length)
      if (nextRanges.length === 0) {
        activeIndexRef.current = 0
        setActiveIndex(0)
        getHighlighter().clear()
        return
      }
      const shouldScroll = lastScrolledQueryRef.current !== queryKey
      lastScrolledQueryRef.current = queryKey
      const nextIndex = Math.min(activeIndexRef.current, nextRanges.length - 1)
      focusMatch(nextIndex, shouldScroll)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    open,
    query,
    sessionId,
    contentVersion,
    contentRef,
    clearHighlights,
    focusMatch,
    getHighlighter,
  ])

  // Dismiss find bar on Escape even if focus moved into the transcript.
  useEffect(() => {
    if (!open) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('dialog[open]')
      ) {
        return
      }
      event.preventDefault()
      closeChatFind()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, closeChatFind])

  // Respond to global Cmd+G / Cmd+Shift+G and macOS Edit -> Find Next / Previous commands.
  useEffect(() => {
    if (stepNonce === lastStepNonceRef.current) {
      return
    }
    lastStepNonceRef.current = stepNonce
    if (!open || rangesRef.current.length === 0) {
      return
    }
    focusMatch(activeIndexRef.current + stepDirection, true)
  }, [open, stepNonce, stepDirection, focusMatch])

  if (!open) {
    return null
  }

  const hasQuery = query.trim().length > 0
  const statusLabel = !hasQuery
    ? ''
    : matchCount > 0
      ? t('findInChatMatchCount', { current: activeIndex + 1, total: matchCount })
      : t('findInChatNoMatches')

  return (
    <div className={styles.bar} role="search" aria-label={t('findInChatLabel')} data-find-ignore="">
      <span className={styles.searchIcon} aria-hidden="true">
        <IconSearchOutline16 />
      </span>
      <input
        ref={inputRef}
        type="search"
        className={styles.input}
        aria-label={t('findInChatLabel')}
        placeholder={t('findInChatPlaceholder')}
        value={query}
        onChange={(event) => {
          activeIndexRef.current = 0
          setQuery(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeChatFind()
          } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (rangesRef.current.length > 0) {
              focusMatch(activeIndexRef.current + (event.shiftKey ? -1 : 1), true)
            }
          }
        }}
      />
      <span
        className={styles.count}
        data-empty={hasQuery && matchCount === 0 ? '' : undefined}
        role="status"
        aria-live="polite"
      >
        {statusLabel}
      </span>
      <span className={styles.divider} aria-hidden="true" />
      <div className={styles.controls}>
        <IconButton
          size="xs"
          tone="tertiary"
          icon={<IconChevronUpOutline14 />}
          tooltip={t('findInChatPrevious')}
          tooltipPlacement="bottom"
          disabled={matchCount === 0}
          onClick={() => focusMatch(activeIndexRef.current - 1, true)}
        />
        <IconButton
          size="xs"
          tone="tertiary"
          icon={<IconChevronDownOutline14 />}
          tooltip={t('findInChatNext')}
          tooltipPlacement="bottom"
          disabled={matchCount === 0}
          onClick={() => focusMatch(activeIndexRef.current + 1, true)}
        />
        <IconButton
          size="xs"
          tone="tertiary"
          icon={<IconCloseOutline16 />}
          tooltip={t('findInChatClose')}
          tooltipPlacement="bottom"
          onClick={closeChatFind}
        />
      </div>
    </div>
  )
}
