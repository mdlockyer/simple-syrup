import {
  Button,
  IconActivityOutline16,
  IconButton,
  IconCopyOutline16,
  IconDownloadOutline16,
  IconGlobeLanguageOutline16,
  IconRefreshOutline16,
  copyImageFromSrc,
  copyText as writeClipboardText,
  getSelectionWithin,
  useContextMenu,
  type MenuOption,
} from '@simple-syrup/lib-ui'
import { useLocale } from '@simple-syrup/spine/i18n'
import clsx from 'clsx'
import { memo, useEffect, useState } from 'react'
import {
  canContinueReply,
  useTranslate,
  type AssistantMessage as AssistantMessageType,
} from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { describeReply } from '../../describe.js'
import { needsWorkingIndicator } from '../../view.js'
import styles from './AssistantMessage.module.css'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import { ChatMarkdown as Markdown } from './ChatMarkdown.js'
import { CopyButton } from './CopyButton.js'
import { DeliveredFileCard, ReplyArea } from './ReplyArea.js'
import { useHeldAnswer } from './useHeldAnswer.js'
import { useReplyView } from './useReplyView.js'
import { DropLoader } from './DropLoader.js'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'
const STALL_DELAY_MS = 1500
const useNoInspection = () => null
const useStalled = (message: object, streaming: boolean, delay: number) => {
  const [stalledAt, setStalledAt] = useState<object | null>(null)
  useEffect(() => {
    if (!streaming) {
      return
    }
    const timer = setTimeout(() => setStalledAt(message), delay)
    return () => clearTimeout(timer)
  }, [message, streaming, delay])
  return streaming && stalledAt === message
}

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  compacting = false,
  busy,
  archived = false,
  animateEnter = false,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  compacting?: boolean
  busy: boolean
  archived?: boolean
  animateEnter?: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const locale = useLocale()
  const t = useTranslate()
  const contextMenu = useContextMenu()
  const {
    deps,
    tools,
    activity,
    requestTurnInspection,
    regenerateReply,
    continueReply,
    showNotice,
  } = useConversations()
  const ReadAloudButton = deps.ui.voice?.ReadAloudButton ?? null
  const view = useReplyView(message, streaming)
  const useActiveInspection = activity?.useActiveTarget ?? useNoInspection
  const panelTarget = useActiveInspection()
  const notice = streaming ? null : describeReply(message, locale)
  const refused = message.stopReason === 'refusal'
  const shownAnswer = useHeldAnswer(message.id, view, streaming)
  const answer = refused ? null : shownAnswer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const stalled = useStalled(message, streaming, STALL_DELAY_MS)
  const midAnswerStalled = Boolean(answer) && stalled && !refused && needsWorkingIndicator(view)

  const totalSources = view.sources.length
  const citedCount = view.citedSourceIndexes.length
  const sourcesLabel =
    citedCount > 0 && totalSources > citedCount
      ? t('activitySourcesCitedSummary', { cited: citedCount, total: totalSources })
      : t(totalSources === 1 ? 'activityCountSourceOne' : 'activityCountSourceMany', {
          count: totalSources,
        })
  const isSourcesOpen =
    panelTarget !== null &&
    panelTarget.sessionId === sessionId &&
    panelTarget.messageId === message.id &&
    panelTarget.tab === 'sources'

  const hasActivity = !refused && view.steps.length > 0

  const copyWithNotice = (text: string) => {
    void writeClipboardText(text).then((ok) => {
      if (!ok) {
        showNotice({ key: 'copyFailed' })
      }
    })
  }

  const saveImageFromSrc = async (src: string, index: number) => {
    try {
      const response = await fetch(src)
      const blob = await response.blob()
      const ext = blob.type.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') || 'png'
      await deps.ui.saveFile(`chart-${index + 1}.${ext}`, blob)
    } catch (error) {
      void error
      showNotice({ key: 'fileUnavailable', type: 'error' })
    }
  }

  return (
    <div
      className={clsx(styles.message, animateEnter && styles.entering)}
      data-stage-message="rest"
      onContextMenu={(event) => {
        if (
          event.defaultPrevented ||
          (event.target instanceof Element &&
            event.target.closest('a[href], [data-context-href], button, input, textarea'))
        ) {
          return
        }
        const selected = getSelectionWithin(event.currentTarget)
        const options: MenuOption[] = [
          ...(selected.trim()
            ? [
                {
                  key: 'copy-selection',
                  label: t('copySelection'),
                  icon: <IconCopyOutline16 />,
                  onSelect: () => copyWithNotice(selected),
                },
              ]
            : []),
          ...(copyText
            ? [
                {
                  key: 'copy-response',
                  label: t('copyResponse'),
                  icon: <IconCopyOutline16 />,
                  onSelect: () => copyWithNotice(copyText),
                },
              ]
            : []),
          { type: 'separator', key: 'assistant-actions-sep' },
          ...(!streaming && !refused && !archived
            ? [
                {
                  key: 'regenerate',
                  label: t('regenerate'),
                  icon: <IconRefreshOutline16 />,
                  disabled: busy,
                  onSelect: () => regenerateReply(sessionId, message.id),
                },
              ]
            : []),
          ...(!streaming && !archived && isLast && canContinueReply(message)
            ? [
                {
                  key: 'continue',
                  label: t('continueGenerating'),
                  disabled: busy,
                  onSelect: () => continueReply(sessionId, message.id),
                },
              ]
            : []),
          ...(hasActivity
            ? [
                {
                  key: 'view-activity',
                  label: t('viewActivity'),
                  icon: <IconActivityOutline16 />,
                  onSelect: () => requestTurnInspection(sessionId, message.id, 'activity'),
                },
              ]
            : []),
          ...(!streaming && !refused && totalSources > 0
            ? [
                {
                  key: 'view-sources',
                  label: t('viewSources'),
                  icon: <IconGlobeLanguageOutline16 />,
                  onSelect: () => requestTurnInspection(sessionId, message.id, 'sources'),
                },
              ]
            : []),
        ]
        if (options.length > 0) {
          contextMenu.open(event, options)
        }
      }}
    >
      {refused ? null : (
        <ReplyArea
          sessionId={sessionId}
          message={message}
          view={view}
          streaming={streaming}
          compacting={compacting}
          stalled={stalled}
          hasResponse={!!responseText}
        />
      )}
      {answer ? (
        <Markdown
          className="syrup-assistant-message-main-content"
          content={answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
      {!refused && view.images.length > 0 ? (
        <div className={styles.images}>
          {view.images.map((src, index) => (
            <img
              key={src}
              src={src}
              alt={t('activityOutputImageAlt', { index: index + 1 })}
              className={styles.outputImage}
              onContextMenu={(event) => {
                contextMenu.open(event, [
                  {
                    key: 'copy-image',
                    label: t('copyImage'),
                    icon: <IconCopyOutline16 />,
                    onSelect: () => {
                      void copyImageFromSrc(src).then((ok) => {
                        showNotice({ key: ok ? 'imageCopied' : 'copyImageFailed' })
                      })
                    },
                  },
                  {
                    key: 'save-image',
                    label: t('saveImage'),
                    icon: <IconDownloadOutline16 />,
                    onSelect: () => {
                      void saveImageFromSrc(src, index)
                    },
                  },
                ])
              }}
            />
          ))}
        </div>
      ) : null}
      {view.files.length > 0 ? (
        <div className={styles.files}>
          {view.files.map((file) => (
            <DeliveredFileCard key={file.path ?? file.name} sessionId={sessionId} file={file} />
          ))}
        </div>
      ) : null}
      {!refused
        ? view.steps.flatMap((step) => {
            if (step.type !== 'tool' || !step.result) {
              return []
            }
            const Embed = tools.presenterFor(
              step.result.capability,
              step.call.name
            )?.renderMessageEmbed
            if (!Embed) {
              return []
            }
            return [
              <Embed
                key={`embed-${step.call.id}`}
                sessionId={sessionId}
                messageId={message.id}
                call={step.call}
                result={step.result}
                streaming={streaming}
              />,
            ]
          })
        : null}
      {midAnswerStalled ? (
        <div className={styles.working} role="status" aria-live="polite">
          <DropLoader state="working" />
          <span className={styles.workingText}>{t('replyWorking')}</span>
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="syrup-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice}>
          <span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => deps.ui.openSettings('apiKey')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {!streaming && !refused && totalSources > 0 ? (
        <button
          type="button"
          className={clsx(styles.summary, isSourcesOpen && styles.summaryActive)}
          aria-pressed={isSourcesOpen}
          aria-label={t('activitySourcesLabel')}
          onClick={() => requestTurnInspection(sessionId, message.id, 'sources')}
        >
          <span className={styles.sourcesIcon} aria-hidden="true">
            <IconGlobeLanguageOutline16 />
          </span>
          <span className={styles.sourcesLabel}>{sourcesLabel}</span>
        </button>
      ) : null}
      {streaming ? null : (
        <div className={styles.bottom}>
          <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {responseText && !refused && ReadAloudButton ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            {archived ? null : (
              <IconButton
                icon={<IconRefreshOutline16 />}
                tooltip={t('regenerate')}
                tooltipPlacement="bottom"
                disabled={busy || refused}
                onClick={() => regenerateReply(sessionId, message.id)}
              />
            )}
          </div>
          {!archived && isLast && canContinueReply(message) ? (
            <Button
              variant="outlined"
              size="s"
              className={styles.continueButton}
              disabled={busy}
              onClick={() => continueReply(sessionId, message.id)}
            >
              {t('continueGenerating')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
})
