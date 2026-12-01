import type { ToolRegistry } from '@deepseek-chat/lib-tools'
import {
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline16,
  useIsMobile,
} from '@deepseek-chat/lib-ui'
import { useLocale } from '@deepseek-chat/spine/i18n'
import clsx from 'clsx'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ACCEPT,
  EMPTY_DRAFT,
  getCachedSession,
  getContextRounds,
  getVisibleMessages,
  isHistoryReplacing,
  isSessionCompacting,
  isSessionStreaming,
  prepareDraftMessage,
  useTranslate,
} from '../../../../kernel/index.js'
import type {
  ComposerActionSlot,
  ComposerDraftBridge,
  ComposerSwitchSlot,
  SlashCommandItem,
  SlashCommandSource,
} from '../../views.js'
import { useConversations } from '../../context.js'
import styles from './ChatInput.module.css'
import {
  ComposerMenu,
  isUploadShortcut,
  type ComposerMenuExtraAction,
  type ComposerToolSwitch,
} from './ComposerMenu.js'
import { DraftAttachments } from './DraftAttachments.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { MarkdownComposer, type MarkdownComposerHandle } from './MarkdownComposer.js'
import { ToolsMenu } from './ToolsMenu.js'

const NO_VOICE = {
  status: 'idle' as const,
  seconds: 0,
  available: false,
  getAnalyser: () => null,
  toggle: () => {},
  cancel: () => {},
}

const useNoVoiceInput = () => NO_VOICE

const useCapabilityToggles = (tools: ToolRegistry): ComposerToolSwitch[] => {
  const locale = useLocale()
  const [, setVersion] = useState(0)
  useEffect(() => {
    const unsubs = tools.toggles.map((toggle) => toggle.subscribe(() => setVersion((v) => v + 1)))
    return () => {
      for (const unsub of unsubs) {
        unsub()
      }
    }
  }, [tools])

  return tools.toggles
    .filter((toggle) => toggle.visible?.() ?? true)
    .map((toggle) => ({
      key: toggle.id,
      label: toggle.label(locale),
      icon: toggle.icon,
      checked: toggle.isEnabled(),
      onToggle: () => toggle.setEnabled(!toggle.isEnabled()),
    }))
}

const useComposerExtraActions = (
  slots: readonly ComposerActionSlot[] | undefined,
  draftBridge: ComposerDraftBridge
): ComposerMenuExtraAction[] => {
  const locale = useLocale()
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (!slots?.length) {
      return
    }
    const unsubs = slots.map((slot) => slot.subscribe(() => setVersion((v) => v + 1)))
    return () => {
      for (const unsub of unsubs) {
        unsub()
      }
    }
  }, [slots])

  if (!slots?.length) {
    return []
  }
  return slots
    .filter((slot) => slot.isVisible())
    .map((slot) => ({
      id: slot.id,
      icon: slot.icon,
      label: slot.label(locale),
      onSelect: () => slot.onSelect(draftBridge),
    }))
}

const useComposerExtraSwitches = (
  slots: readonly ComposerSwitchSlot[] | undefined
): ComposerToolSwitch[] => {
  const locale = useLocale()
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (!slots?.length) {
      return
    }
    const unsubs = slots.map((slot) => slot.subscribe(() => setVersion((v) => v + 1)))
    return () => {
      for (const unsub of unsubs) {
        unsub()
      }
    }
  }, [slots])

  if (!slots?.length) {
    return []
  }
  return slots
    .filter((slot) => slot.isVisible())
    .map((slot) => ({
      key: slot.id,
      icon: slot.icon,
      label: slot.label(locale),
      checked: slot.isChecked(),
      onToggle: slot.onToggle,
    }))
}

const extractSlashQuery = (text: string): string | null => {
  if (!text.startsWith('/') || /\s/.test(text)) {
    return null
  }
  return text.slice(1)
}

const useSlashMatches = (
  source: SlashCommandSource | undefined,
  query: string | null
): readonly SlashCommandItem[] => {
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (!source) {
      return
    }
    return source.subscribe(() => setVersion((v) => v + 1))
  }, [source])

  if (!source || query === null) {
    return []
  }
  return source.getMatches(query)
}

/**
 * Composer. The box holds only the draft: attachments, the auto-growing text field and
 * send / stop. The row under it holds "+" (files, compact) and voice on the left, the AI caveat
 * centred, and the tools pill (DeepThink and tool switches) on the right.
 */
export const ChatInput = memo(function ChatInput({
  sessionId,
  caveat = false,
  instanceKey,
  onSent,
}: {
  sessionId: string | null
  /** Show the AI caveat centred under the box (conversation view). */
  caveat?: boolean
  /**
   * Identity of the composer instance. Defaults to one instance per session; a caller can keep
   * the same instance across a session change (the new-chat composer becoming the first chat's
   * composer) so focus and the element itself carry over.
   */
  instanceKey?: string
  /** Called after a message is accepted for sending, before the next render. */
  onSent?: (fromSessionId: string | null) => void
}) {
  return (
    <Input
      key={instanceKey ?? (sessionId === null ? 'new' : `session:${sessionId}`)}
      sessionId={sessionId}
      caveat={caveat}
      onSent={onSent}
    />
  )
})

const Input = ({
  sessionId,
  caveat,
  onSent,
}: {
  sessionId: string | null
  caveat: boolean
  onSent?: (fromSessionId: string | null) => void
}) => {
  const t = useTranslate()
  const {
    deps,
    tools,
    provider,
    useChatState,
    getChatState,
    subscribeChatState,
    useThinking,
    setThinking,
    drafts,
    uploads,
    sendMessage,
    stopReply,
    compactSession,
    ensureApiKey,
    showNotice,
  } = useConversations()

  const voiceViews = deps.ui.voice
  const useVoiceInput = voiceViews ? voiceViews.useVoiceInput : useNoVoiceInput
  const draft = drafts.useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => drafts.setDraftText(sessionId, value)
  const draftReady = uploads.useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const session = useChatState((state) => getCachedSession(state, sessionId))
  const streaming = useChatState((state) => isSessionStreaming(state, sessionId))
  const compacting = useChatState((state) => isSessionCompacting(state, sessionId))
  const thinking = useThinking((state) => state.thinking)
  const importingHistory = useChatState(isHistoryReplacing)
  const isMobile = useIsMobile()
  const capabilitySwitches = useCapabilityToggles(tools)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const composerRef = useRef<MarkdownComposerHandle>(null)

  const visibleMessages = useMemo(() => (session ? getVisibleMessages(session) : []), [session])
  const hasCompactableTurns = useMemo(
    () => getContextRounds(visibleMessages).length > 0,
    [visibleMessages]
  )
  const canCompact = !importingHistory && !streaming && !compacting && hasCompactableTurns

  const openFilePicker = useCallback(() => {
    if (!isHistoryReplacing(getChatState()) && ensureApiKey()) {
      fileInputRef.current?.click()
    }
  }, [ensureApiKey, getChatState])

  const acceptFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0 || isHistoryReplacing(getChatState()) || !ensureApiKey()) {
        return
      }
      const error = drafts.addDraftFiles(sessionId, files)
      if (error) {
        showNotice(error)
      }
    },
    [drafts, ensureApiKey, getChatState, sessionId, showNotice]
  )
  const draftBridge = useMemo<ComposerDraftBridge>(
    () => ({
      sessionId,
      replaceText: (nextText: string) => {
        drafts.setDraftText(sessionId, nextText)
        composerRef.current?.focus({ preventScroll: true })
      },
      insertText: (chunk: string) => {
        const composer = composerRef.current
        if (composer) {
          composer.insertText(chunk)
          return
        }
        const current = drafts.getDraft(sessionId).text
        drafts.setDraftText(sessionId, current ? `${current}\n${chunk}` : chunk)
      },
      attachFiles: (files: File[]) => {
        if (files.length === 0 || isHistoryReplacing(getChatState())) {
          return
        }
        const error = drafts.addDraftFiles(sessionId, files)
        if (error) {
          showNotice(error)
        }
      },
    }),
    [drafts, getChatState, sessionId, showNotice]
  )
  const extraComposerActions = useComposerExtraActions(deps.ui.composerActions, draftBridge)
  const extraComposerSwitches = useComposerExtraSwitches(deps.ui.composerSwitches)
  const slashQuery = extractSlashQuery(text)
  const slashMatches = useSlashMatches(deps.ui.slashCommands, slashQuery)
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const slashOpen =
    slashQuery !== null &&
    slashDismissedFor !== text &&
    slashMatches.length > 0 &&
    !importingHistory
  const clampedSlashIndex =
    slashMatches.length > 0 ? Math.min(slashIndex, slashMatches.length - 1) : 0

  useEffect(() => {
    setSlashIndex(0)
    if (slashQuery === null) {
      setSlashDismissedFor(null)
    }
  }, [slashQuery])

  const selectSlashCommand = useCallback(
    (item: SlashCommandItem) => {
      drafts.setDraftText(sessionId, '')
      setSlashDismissedFor(null)
      deps.ui.slashCommands?.onSelect(item, draftBridge)
    },
    [deps.ui.slashCommands, draftBridge, drafts, sessionId]
  )

  const handleComposerKeyIntercept = useCallback(
    (event: KeyboardEvent): boolean => {
      if (!slashOpen) {
        return false
      }
      if (event.key === 'ArrowDown') {
        setSlashIndex((idx) => (idx + 1) % slashMatches.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        setSlashIndex((idx) => (idx - 1 + slashMatches.length) % slashMatches.length)
        return true
      }
      if (event.key === 'Escape') {
        setSlashDismissedFor(text)
        return true
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        const picked = slashMatches[clampedSlashIndex]
        if (picked) {
          selectSlashCommand(picked)
          return true
        }
      }
      return false
    },
    [clampedSlashIndex, selectSlashCommand, slashMatches, slashOpen, text]
  )
  const retryFile = useCallback(
    (id: string) => {
      if (!isHistoryReplacing(getChatState()) && ensureApiKey()) {
        drafts.retryDraftAttachment(sessionId, id)
      }
    },
    [drafts, ensureApiKey, getChatState, sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!isHistoryReplacing(getChatState())) {
        drafts.removeDraftAttachment(sessionId, id)
      }
    },
    [drafts, getChatState, sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  const voice = useVoiceInput((transcript) => {
    const composer = composerRef.current
    if (composer) {
      composer.insertText(transcript)
      return
    }
    const current = drafts.getDraft(sessionId).text
    setText(current + transcript)
  })

  const cancelVoice = voice.cancel
  useEffect(
    () =>
      subscribeChatState((state, previous) => {
        if (isHistoryReplacing(state) && !isHistoryReplacing(previous)) {
          cancelVoice()
        }
      }),
    [cancelVoice, subscribeChatState]
  )

  const recording = voice.status === 'recording'
  const busy = streaming || compacting
  const canSend = !importingHistory && !busy && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      isHistoryReplacing(getChatState()) ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(drafts.getDraft(sessionId), uploads.getTasks())
    ) {
      return
    }
    if (!ensureApiKey() || !sendMessage(sessionId)) {
      return
    }
    onSent?.(sessionId)
    if (isMobile) {
      composerRef.current?.blur()
    } else {
      composerRef.current?.focus()
    }
  }

  const [, setModelVersion] = useState(0)
  const subscribeModelChange = deps.ui.subscribeModelChange
  useEffect(() => {
    if (!subscribeModelChange) {
      return
    }
    return subscribeModelChange(() => setModelVersion((v) => v + 1))
  }, [subscribeModelChange])

  const supportsThinking = provider.modelSpec(provider.defaultModel).capabilities.thinking
  const composerTools: ComposerToolSwitch[] = [
    ...(supportsThinking
      ? [
          {
            key: 'thinking',
            label: t('thinkingSwitch'),
            icon: <IconThinkOutline16 />,
            checked: thinking,
            onToggle: () => setThinking(!thinking),
          },
        ]
      : []),
    ...capabilitySwitches,
    ...extraComposerSwitches,
  ]
  const ComposerModelPicker = deps.ui.composerModelPicker

  return (
    <div className={styles.composer}>
      {slashOpen ? (
        <div className={styles.slashMenu} role="listbox" aria-label="Commands">
          {slashMatches.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === clampedSlashIndex}
              className={clsx(
                styles.slashOption,
                idx === clampedSlashIndex && styles.slashOptionActive
              )}
              onMouseEnter={() => setSlashIndex(idx)}
              onMouseDown={(event) => {
                event.preventDefault()
                selectSlashCommand(item)
              }}
            >
              <span className={styles.slashTop}>
                <span className={styles.slashName}>/{item.name}</span>
                {item.group ? <span className={styles.slashGroup}>{item.group}</span> : null}
              </span>
              {item.description ? (
                <span className={styles.slashDesc}>{item.description}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      <div
        className={styles.wrapper}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            composerRef.current?.focus({ preventScroll: true })
          }
        }}
        onKeyDown={(event) => {
          if (isUploadShortcut(event.nativeEvent)) {
            event.preventDefault()
            openFilePicker()
          }
        }}
      >
        <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
        <div className={styles.inputRow}>
          <div className={styles.textareaWrapper}>
            <MarkdownComposer
              ref={composerRef}
              value={text}
              onChange={setText}
              placeholder={t(
                sessionId === null ? 'chatInputPlaceholderChat' : 'chatInputPlaceholderReply'
              )}
              autoFocus={!isMobile}
              disabled={importingHistory}
              hidden={recording && isMobile}
              onSubmit={send}
              onKeyDownIntercept={handleComposerKeyIntercept}
              onPasteFiles={acceptFiles}
            />
            {recording && isMobile && voiceViews ? (
              <voiceViews.Spectrum getAnalyser={voice.getAnalyser} />
            ) : null}
          </div>
          {busy && sessionId ? (
            <button
              type="button"
              className={clsx(styles.sendButton, styles.stopButton)}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => stopReply(sessionId)}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
        {dragging ? <DragMask /> : null}
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        accept={ACCEPT}
        onChange={(event) => {
          acceptFiles(Array.from(event.target.files ?? []))
          event.target.value = ''
        }}
      />
      <div className={styles.toolbar}>
        <div className={styles.left}>
          <ComposerMenu
            disabled={importingHistory || compacting}
            canCompact={canCompact}
            extraActions={extraComposerActions}
            onUploadFiles={openFilePicker}
            onCompact={sessionId ? () => void compactSession(sessionId) : undefined}
          />
          {voiceViews ? (
            <voiceViews.VoiceButton
              status={voice.status}
              disabled={!voice.available}
              seconds={voice.seconds}
              onClick={() => {
                if (
                  voice.status !== 'idle' ||
                  (!isHistoryReplacing(getChatState()) && ensureApiKey())
                ) {
                  void voice.toggle()
                }
              }}
            />
          ) : null}
          {compacting && !streaming ? (
            <span className={styles.compactingStatus} role="status" aria-live="polite">
              {t('compactingConversation')}
            </span>
          ) : null}
        </div>
        {caveat ? (
          <p className={styles.caveat} data-stage-enter="caveat">
            {t('contentCaveat')}
          </p>
        ) : (
          <span />
        )}
        <div className={styles.right}>
          {ComposerModelPicker ? <ComposerModelPicker /> : null}
          <ToolsMenu tools={composerTools} disabled={importingHistory} />
        </div>
      </div>
      {deps.ui.composerActions?.map((slot) =>
        slot.Overlay ? <slot.Overlay key={slot.id} draft={draftBridge} /> : null
      )}
    </div>
  )
}
