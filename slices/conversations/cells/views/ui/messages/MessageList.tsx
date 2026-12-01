import { createAutoFollowScroll, useIsMobile, type AutoFollowScroll } from '@deepseek-chat/lib-ui'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  buildMessageVersions,
  getVisibleMessages,
  type CompactionCheckpoint,
  type Message,
  type MessageVersions,
  type Session,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ChatFindBar } from './ChatFindBar.js'
import { CompactionDivider } from './CompactionDivider.js'
import styles from './MessageList.module.css'
import { ScrollFollowContext, ScrollToBottomContext, type ScrollFollow } from './scrollContext.js'
import { TranscriptChapters, buildTranscriptTurns, turnStartIds } from './TranscriptChapters.js'
import { UserMessage } from './UserMessage.js'

const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}

const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  compacting = false,
  footer,
}: {
  session: Session
  streaming: boolean
  compacting?: boolean
  /** Rendered under the scroll area; the session stage places the composer itself. */
  footer?: React.ReactNode
}) => {
  const { selectMessageVersion, reading } = useConversations()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const autoFollowRef = useRef<AutoFollowScroll | null>(null)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const initialSessionRef = useRef<{ id: string; ids: ReadonlySet<string> } | null>(null)
  if (initialSessionRef.current?.id !== session.id) {
    initialSessionRef.current = {
      id: session.id,
      ids: new Set(messages.map((message) => message.id)),
    }
  }
  const initialIds = initialSessionRef.current.ids
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    autoFollowRef.current?.followToBottom()
  }, [])

  const follow = useMemo<ScrollFollow>(
    () => ({
      stop: () => {
        autoFollowRef.current?.pause()
      },
      sync: () => {
        autoFollowRef.current?.sync()
      },
    }),
    []
  )

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const autoFollow = createAutoFollowScroll(el)
    autoFollowRef.current = autoFollow
    autoFollow.followToBottom()
    return () => {
      autoFollow.dispose()
      if (autoFollowRef.current === autoFollow) {
        autoFollowRef.current = null
      }
    }
  }, [])

  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    let lastContentHeight = content.offsetHeight
    let lastScrollHeight = scroll.clientHeight
    const observer = new ResizeObserver(() => {
      const nextContentHeight = content.offsetHeight
      const nextScrollHeight = scroll.clientHeight
      const grew = nextContentHeight > lastContentHeight
      const viewportChanged = nextScrollHeight !== lastScrollHeight
      lastContentHeight = nextContentHeight
      lastScrollHeight = nextScrollHeight
      if (grew || viewportChanged) {
        scrollToBottom()
      }
    })
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [scrollToBottom, session.id])

  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      autoFollowRef.current?.pause()
      restoreScrollRef.current = null
      return
    }
    autoFollowRef.current?.reset(true)
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  const busy = streaming || compacting
  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (busy) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      autoFollowRef.current?.pause()
      selectMessageVersion(session.id, messageId)
    },
    [busy, selectMessageVersion, session.id]
  )

  const checkpointsByAnchor = useMemo(() => {
    const map = new Map<string, CompactionCheckpoint[]>()
    const visibleIds = new Set(messages.map((item) => item.id))
    for (const checkpoint of session.checkpoints ?? []) {
      if (!visibleIds.has(checkpoint.anchorMessageId)) {
        continue
      }
      const list = map.get(checkpoint.anchorMessageId)
      if (list) {
        list.push(checkpoint)
      } else {
        map.set(checkpoint.anchorMessageId, [checkpoint])
      }
    }
    return map
  }, [messages, session.checkpoints])

  const isMobile = useIsMobile()
  const turns = useMemo(
    () => buildTranscriptTurns(getVisibleMessages(session), session.checkpoints ?? []),
    [session]
  )
  const turnStarts = useMemo(() => turnStartIds(getVisibleMessages(session)), [session])
  const hasChapters = turns.length >= 2 && !isMobile

  // When TranscriptChapters is not mounted (1-turn chat or mobile), still honor revealTurn requests.
  const reveal = reading.useReadingState((state) => state.reveal)
  const handledRevealNonceRef = useRef(reveal?.nonce ?? 0)
  useEffect(() => {
    if (!reveal || reveal.nonce === handledRevealNonceRef.current) {
      return
    }
    handledRevealNonceRef.current = reveal.nonce
    if (hasChapters || reveal.sessionId !== session.id) {
      return
    }
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) {
      return
    }
    const anchor = content.querySelector<HTMLElement>(
      `[data-turn-anchor="${CSS.escape(reveal.messageId)}"]`
    )
    if (!anchor) {
      return
    }
    autoFollowRef.current?.pause()
    const top =
      anchor.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top +
      scroll.scrollTop -
      24
    scroll.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    const bubble = anchor.nextElementSibling?.querySelector<HTMLElement>('[data-turn-bubble]')
    if (bubble) {
      bubble.removeAttribute('data-landing')
      void bubble.offsetWidth
      bubble.setAttribute('data-landing', '')
    }
  }, [hasChapters, reveal, session.id])

  const lastIndex = messages.length - 1
  const archived = Boolean(session.archived)
  const uploadRetryId = archived ? null : getUploadRetryId(messages, busy)
  const contentVersion = useMemo(
    () =>
      messages
        .map((message) =>
          message.role === 'user'
            ? `${message.id}:${message.content.length}`
            : `${message.id}:${message.status}:${message.blocks.reduce(
                (count, block) => count + (block.type === 'text' ? block.text.length : 1),
                0
              )}`
        )
        .join('|'),
    [messages]
  )
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <ScrollFollowContext.Provider value={follow}>
        <div className={styles.container}>
          <div className={styles.scrollArea}>
            <ChatFindBar
              sessionId={session.id}
              contentVersion={contentVersion}
              scrollRef={scrollRef}
              contentRef={contentRef}
            />
            <div ref={scrollRef} className={styles.scroll} data-message-scroll>
              <div
                key={session.id}
                ref={contentRef}
                className={styles.column}
                data-stage-enter="messages"
              >
                {messages.map((message, index) => {
                  const anchoredCheckpoints = checkpointsByAnchor.get(message.id)
                  const startsTurn = turnStarts.get(message.id)
                  const animateEnter = !initialIds.has(message.id)
                  return (
                    <Fragment key={message.id}>
                      {startsTurn ? <div data-turn-anchor={startsTurn} /> : null}
                      {message.role === 'user' ? (
                        <UserMessage
                          sessionId={session.id}
                          message={message}
                          retryUploadId={uploadRetryId}
                          isFirst={index === 0}
                          isLast={index === lastIndex || index === lastIndex - 1}
                          busy={busy}
                          archived={archived}
                          animateEnter={animateEnter}
                          versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                          onSelectVersion={selectVersion}
                        />
                      ) : (
                        <AssistantMessage
                          sessionId={session.id}
                          message={message}
                          isLast={index === lastIndex}
                          streaming={streaming && index === lastIndex}
                          compacting={compacting && index === lastIndex}
                          busy={busy}
                          archived={archived}
                          animateEnter={animateEnter}
                          versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                          onSelectVersion={selectVersion}
                        />
                      )}
                      {anchoredCheckpoints?.map((checkpoint) => (
                        <CompactionDivider key={checkpoint.id} checkpoint={checkpoint} />
                      ))}
                    </Fragment>
                  )
                })}
              </div>
            </div>
            {hasChapters ? (
              <TranscriptChapters
                sessionId={session.id}
                turns={turns}
                scrollRef={scrollRef}
                contentRef={contentRef}
              />
            ) : null}
          </div>
          {footer}
        </div>
      </ScrollFollowContext.Provider>
    </ScrollToBottomContext.Provider>
  )
}
