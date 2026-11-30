import { Button, IconArchiveOutline16 } from '@deepseek-chat/lib-ui'
import { useState } from 'react'
import { useTranslate } from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import styles from './ArchivedChatBar.module.css'

/**
 * Calm read-only footer replacing the composer when viewing an archived chat.
 * Offers a single primary action to unarchive the conversation and resume immediately.
 */
export const ArchivedChatBar = ({ sessionId }: { readonly sessionId: string }) => {
  const t = useTranslate()
  const { archiveSession } = useConversations()
  const [busy, setBusy] = useState(false)

  const handleUnarchive = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await archiveSession(sessionId, false, { silent: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.bar} role="region" aria-label={t('archivedBadge')}>
      <div className={styles.copy}>
        <span className={styles.icon} aria-hidden="true">
          <IconArchiveOutline16 />
        </span>
        <span className={styles.text}>{t('archivedChatBannerText')}</span>
      </div>
      <Button
        variant="primary"
        size="m"
        loading={busy}
        disabled={busy}
        className={styles.button}
        onClick={() => void handleUnarchive()}
      >
        {t('sessionItemMenuUnarchiveOption')}
      </Button>
    </div>
  )
}
