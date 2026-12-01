import {
  Button,
  IconButton,
  IconCopyOutline16,
  IconEditOutline16,
  copyText,
  getSelectionWithin,
  useContextMenu,
  useIsMobile,
  type MenuOption,
} from '@deepseek-chat/lib-ui'
import clsx from 'clsx'
import { memo, useState } from 'react'
import { useTranslate, type UserMessage as UserMessageType } from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import { MarkdownComposer } from '../chatInput/MarkdownComposer.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import { ChatMarkdown } from './ChatMarkdown.js'
import { CopyButton } from './CopyButton.js'
import { MessageFile } from './MessageFile.js'
import styles from './UserMessage.module.css'

export const UserMessage = memo(function UserMessage({
  sessionId,
  message,
  retryUploadId,
  isFirst,
  isLast,
  busy,
  archived = false,
  animateEnter = false,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: UserMessageType
  /** 回答因补传附件失败可重试时为该回答 id */
  retryUploadId: string | null
  isFirst: boolean
  isLast: boolean
  busy: boolean
  archived?: boolean
  animateEnter?: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const contextMenu = useContextMenu()
  const { editMessage, retryUpload, ensureApiKey, showNotice } = useConversations()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const isMobile = useIsMobile()
  const canSend = !busy && !archived && (draft.trim() !== '' || message.files.length > 0)

  const copyWithNotice = (text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) {
        showNotice({ key: 'copyFailed' })
      }
    })
  }

  const sendEdit = () => {
    if (canSend && ensureApiKey() && editMessage(sessionId, message.id, draft.trim())) {
      setEditing(false)
    }
  }

  return (
    <div
      className={clsx(styles.container, isFirst && styles.isFirst, animateEnter && styles.entering)}
      data-stage-message={isFirst ? 'first' : 'rest'}
    >
      {message.files.length > 0 ? (
        <div
          className={clsx(
            styles.files,
            message.files.some((file) => !file.isImage) && styles.filesWithDocuments
          )}
        >
          {message.files.map((file) => (
            <MessageFile
              key={file.id}
              sessionId={sessionId}
              file={file}
              onRetry={retryUploadId ? () => retryUpload(sessionId, retryUploadId) : null}
            />
          ))}
        </div>
      ) : null}
      {editing && !archived ? (
        <div className={styles.editor}>
          <MarkdownComposer
            value={draft}
            onChange={setDraft}
            ariaLabel={t('editMessage')}
            autoFocus
            disabled={busy}
            submitOnEnter={!isMobile}
            onSubmit={sendEdit}
            onEscape={() => setEditing(false)}
            className={styles.editComposer}
            editorClassName={styles.editField}
          />
          <div className={styles.editorActions}>
            <Button size="s" variant="outlined" onClick={() => setEditing(false)}>
              {t('cancel')}
            </Button>
            <Button size="s" disabled={!canSend} onClick={sendEdit}>
              {t('send')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {message.content ? (
            <div
              className={styles.bubble}
              data-turn-bubble=""
              onContextMenu={(event) => {
                if (
                  event.defaultPrevented ||
                  (event.target instanceof Element &&
                    event.target.closest('a[href], [data-context-href], button'))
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
                  {
                    key: 'copy-message',
                    label: t('copyMessage'),
                    icon: <IconCopyOutline16 />,
                    onSelect: () => copyWithNotice(message.content),
                  },
                  ...(!archived
                    ? [
                        { type: 'separator' as const, key: 'user-msg-sep' },
                        {
                          key: 'edit-message',
                          label: t('editMessage'),
                          icon: <IconEditOutline16 />,
                          disabled: busy,
                          onSelect: () => {
                            setDraft(message.content)
                            setEditing(true)
                          },
                        },
                      ]
                    : []),
                ]
                contextMenu.open(event, options)
              }}
            >
              <ChatMarkdown
                className={styles.markdown}
                content={message.content}
                loading={false}
                cacheKey={`user-${message.id}`}
                disableLink={false}
              />
            </div>
          ) : null}
          <div className={styles.bottom}>
            <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
              {message.content ? <CopyButton text={message.content} /> : null}
              {archived ? null : (
                <IconButton
                  icon={<IconEditOutline16 />}
                  tooltip={t('editMessage')}
                  tooltipPlacement="bottom"
                  disabled={busy}
                  onClick={() => {
                    setDraft(message.content)
                    setEditing(true)
                  }}
                />
              )}
            </div>
            <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          </div>
        </>
      )}
    </div>
  )
})
