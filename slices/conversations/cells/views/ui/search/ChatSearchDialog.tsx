import {
  Button,
  Dialog,
  EmptyState,
  IconArchiveOutline16,
  IconCloseFill14,
  IconPaperclipOutline16,
  IconPinOutline16,
  IconSearchOutline16,
} from '@deepseek-chat/lib-ui'
import { useLocale, type Locale } from '@deepseek-chat/spine/i18n'
import clsx from 'clsx'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  searchSessions,
  sessionTitle,
  splitHighlightSegments,
  useTranslate,
  type SessionSearchEntry,
  type SessionSearchHit,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import styles from './ChatSearchDialog.module.css'

const EMPTY_INDEX: ReadonlyMap<string, SessionSearchEntry> = new Map()

const formatHitTime = (updatedAt: number, now: number, locale: Locale): string => {
  const date = new Date(updatedAt)
  const today = new Date(now)
  const sameYear = date.getFullYear() === today.getFullYear()
  const sameDay =
    sameYear && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  if (sameDay) {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(date)
  }
  if (sameYear) {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
  }
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

const HighlightedText = ({ text, terms }: { text: string; terms: readonly string[] }) => {
  const segments = splitHighlightSegments(text, terms)
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <mark key={index} className={styles.mark}>
            {segment.text}
          </mark>
        ) : (
          segment.text
        )
      )}
    </>
  )
}

type HitSection = {
  readonly key: 'pinned' | 'recent' | 'results' | 'archived'
  readonly label: string
  readonly items: readonly { readonly hit: SessionSearchHit; readonly flatIndex: number }[]
}

/**
 * Focused Chat Switcher & Search dialog (`Cmd+K` / sidebar Search pill).
 * Searches titles, visible messages, and file names via IndexedDB v2 `searchIndex`
 * without hydrating the 5-session LRU cache, and jumps directly to matched turns.
 */
export const ChatSearchDialog = () => {
  const t = useTranslate()
  const locale = useLocale()
  const listboxId = useId()
  const {
    useChatState,
    useChatSearch,
    closeChatSearch,
    loadSearchIndex,
    selectSearchHit,
    newChat,
  } = useConversations()

  const open = useChatSearch((state) => state.open)
  const sessions = useChatState((state) => state.sessions)
  const activeSessionId = useChatState((state) => state.activeId)

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [entriesById, setEntriesById] = useState<ReadonlyMap<string, SessionSearchEntry>>(
    () => EMPTY_INDEX
  )
  const [openedAt, setOpenedAt] = useState(Date.now)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) {
      return
    }
    let cancelled = false
    setQuery('')
    setActiveIndex(0)
    setOpenedAt(Date.now())
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    void loadSearchIndex().then((loaded) => {
      if (!cancelled) {
        setEntriesById(loaded)
      }
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [open, loadSearchIndex])

  const hits = useMemo(
    () => searchSessions(sessions, entriesById, query),
    [sessions, entriesById, query]
  )

  const clampedIndex = hits.length > 0 ? Math.min(activeIndex, hits.length - 1) : -1
  const activeOptionId = clampedIndex >= 0 ? `${listboxId}-opt-${clampedIndex}` : undefined
  const trimmedQuery = query.trim()

  useEffect(() => {
    if (!open || clampedIndex < 0) {
      return
    }
    const option = listRef.current?.querySelector<HTMLElement>(
      `[data-search-index="${clampedIndex}"]`
    )
    option?.scrollIntoView({ block: 'nearest' })
  }, [open, clampedIndex])

  const sections = useMemo<HitSection[]>(() => {
    const map = new Map<HitSection['key'], HitSection['items'][number][]>()
    hits.forEach((hit, flatIndex) => {
      const list = map.get(hit.section)
      if (list) {
        list.push({ hit, flatIndex })
      } else {
        map.set(hit.section, [{ hit, flatIndex }])
      }
    })
    const labelFor = (key: HitSection['key']) => {
      if (key === 'pinned') {
        return t('sessionHistoryTimelineLabelPinned')
      }
      if (key === 'recent') {
        return t('searchChatsRecentHeading')
      }
      if (key === 'archived') {
        return t('searchChatsArchivedHeading')
      }
      return t('searchChatsResultsHeading')
    }
    const out: HitSection[] = []
    for (const key of ['pinned', 'recent', 'results', 'archived'] as const) {
      const items = map.get(key)
      if (items && items.length > 0) {
        out.push({ key, label: labelFor(key), items })
      }
    }
    return out
  }, [hits, t])

  const statusText = useMemo(() => {
    if (!trimmedQuery) {
      return ''
    }
    if (hits.length === 0) {
      return t('searchChatsEmptyTitle')
    }
    return hits.length === 1
      ? t('searchChatsCountOne')
      : t('searchChatsCountMany', { count: hits.length })
  }, [trimmedQuery, hits.length, t])

  const openHit = (hit: SessionSearchHit) => {
    selectSearchHit(hit.session.id, hit.matchedTurnId)
  }

  return (
    <Dialog
      open={open}
      title={t('searchChats')}
      size="md"
      closable
      sheetOnMobile
      className={styles.panel}
      mainClassName={styles.main}
      onClose={closeChatSearch}
    >
      <div className={styles.inputWrap}>
        <span className={styles.searchIcon} aria-hidden="true">
          <IconSearchOutline16 />
        </span>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          aria-label={t('searchChats')}
          className={styles.input}
          placeholder={t('searchChatsPlaceholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActiveIndex(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              if (hits.length === 0) {
                return
              }
              event.preventDefault()
              setActiveIndex((prev) => (prev + 1) % hits.length)
            } else if (event.key === 'ArrowUp') {
              if (hits.length === 0) {
                return
              }
              event.preventDefault()
              setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length)
            } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              const target = clampedIndex >= 0 ? hits[clampedIndex] : undefined
              if (target) {
                event.preventDefault()
                openHit(target)
              }
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className={styles.clearButton}
            aria-label={t('searchChatsClear')}
            onClick={() => {
              setQuery('')
              setActiveIndex(0)
              inputRef.current?.focus()
            }}
          >
            <IconCloseFill14 />
          </button>
        ) : null}
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">
        {statusText}
      </span>

      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={t('searchChats')}
        className={styles.results}
      >
        {sections.length > 0 ? (
          sections.map((section) => (
            <div key={section.key} className={styles.section}>
              <div className={styles.sectionHeader}>
                <span>{section.label}</span>
                {trimmedQuery &&
                (section.key === 'results' ||
                  (section.key === 'archived' && !sections.some((s) => s.key === 'results'))) &&
                statusText ? (
                  <span className={styles.resultCount}>{statusText}</span>
                ) : null}
              </div>
              {section.items.map(({ hit, flatIndex }) => {
                const isSelected = flatIndex === clampedIndex
                const isCurrent = hit.session.id === activeSessionId
                const title = sessionTitle(hit.session, t('untitledChat'))
                const timeLabel = formatHitTime(hit.session.updatedAt, openedAt, locale)
                return (
                  <div
                    key={hit.session.id}
                    id={`${listboxId}-opt-${flatIndex}`}
                    role="option"
                    aria-selected={isSelected}
                    data-search-index={flatIndex}
                    className={clsx(
                      styles.option,
                      isSelected && styles.optionActive,
                      isCurrent && styles.optionCurrent
                    )}
                    onMouseMove={() => {
                      if (activeIndex !== flatIndex) {
                        setActiveIndex(flatIndex)
                      }
                    }}
                    onClick={() => openHit(hit)}
                  >
                    <div className={styles.hitHeader}>
                      <span className={styles.hitTitleWrap}>
                        {hit.session.archived ? (
                          <span className={styles.hitPin} aria-hidden="true">
                            <IconArchiveOutline16 />
                          </span>
                        ) : hit.session.pinned ? (
                          <span className={styles.hitPin} aria-hidden="true">
                            <IconPinOutline16 />
                          </span>
                        ) : null}
                        <span className={styles.hitTitle}>
                          {hit.matchKind === 'title' ? (
                            <HighlightedText text={title} terms={hit.highlightTerms} />
                          ) : (
                            title
                          )}
                        </span>
                      </span>
                      <span className={styles.hitTime}>{timeLabel}</span>
                    </div>
                    {hit.snippet ? (
                      <div className={styles.hitSnippet}>
                        {hit.matchKind === 'file' ? (
                          <span className={styles.hitFileIcon} aria-hidden="true">
                            <IconPaperclipOutline16 />
                          </span>
                        ) : null}
                        <span className={styles.hitSnippetText}>
                          <HighlightedText text={hit.snippet} terms={hit.highlightTerms} />
                        </span>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))
        ) : trimmedQuery ? (
          <EmptyState
            className={styles.empty}
            title={t('searchChatsEmptyTitle')}
            description={t('searchChatsEmptyDescription')}
            action={
              <Button
                variant="outlined"
                size="s"
                onClick={() => {
                  setQuery('')
                  setActiveIndex(0)
                  inputRef.current?.focus()
                }}
              >
                {t('searchChatsClear')}
              </Button>
            }
          />
        ) : (
          <EmptyState
            className={styles.empty}
            title={t('searchChatsEmptyTitle')}
            action={
              <Button
                variant="outlined"
                size="s"
                onClick={() => {
                  closeChatSearch()
                  newChat()
                }}
              >
                {t('newChat')}
              </Button>
            }
          />
        )}
      </div>
    </Dialog>
  )
}
