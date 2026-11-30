import {
  Button,
  Dialog,
  EmptyState,
  HoverGlide,
  IconArchiveOutline16,
  IconButton,
  IconCloseFill14,
  IconSearchOutline16,
  IconTrashOutline16,
  IconUnarchiveOutline16,
  SettingRow,
  hoverGlideItem,
} from '@deepseek-chat/lib-ui'
import { useLocale, type Locale } from '@deepseek-chat/spine/i18n'
import type { NoticePort } from '@deepseek-chat/spine/ports'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  lazyTranslate,
  sessionTitle,
  useTranslate,
  type SessionSummary,
} from '../../../../kernel/index.js'
import styles from './ArchivedChatsSettings.module.css'

export type ArchivedChatsSettingsState = {
  readonly replacing: boolean
  readonly activeCount: number
  readonly archived: readonly SessionSummary[]
}

export type ArchivedChatsSettingsPort = {
  readonly useState: () => ArchivedChatsSettingsState
  readonly openSession: (id: string) => void | Promise<void>
  readonly unarchiveSession: (id: string) => Promise<boolean>
  readonly deleteSession: (id: string) => Promise<boolean>
  readonly archiveAllActive: () => Promise<number>
  readonly notify: NoticePort
}

export type ArchivedChatsSettingsController = {
  readonly busy: boolean
  readonly state: ArchivedChatsSettingsState
  readonly manageState: {
    readonly opened: boolean
    readonly open: () => void
    readonly close: () => void
    readonly openSession: (id: string) => void
    readonly unarchiveSession: (id: string) => Promise<void>
    readonly unarchivingId: string | null
  }
  readonly deleteState: {
    readonly target: SessionSummary | null
    readonly shown: SessionSummary | null
    readonly busy: boolean
    readonly request: (session: SessionSummary) => void
    readonly cancel: () => void
    readonly confirm: () => Promise<void>
  }
  readonly archiveAllState: {
    readonly opened: boolean
    readonly count: number
    readonly busy: boolean
    readonly open: () => void
    readonly cancel: () => void
    readonly confirm: () => Promise<void>
  }
}

const formatArchivedDate = (timestamp: number, now: number, locale: Locale): string => {
  const date = new Date(timestamp)
  const today = new Date(now)
  const sameYear = date.getFullYear() === today.getFullYear()
  if (sameYear) {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
  }
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

/**
 * Factory for the Settings → Data archived-chats rows and management modals.
 * Portable across the web `SettingsDialog` and the separate native macOS `SettingsWindow`
 * without instantiating a second conversations store or IndexedDB connection.
 */
export const createArchivedChatsViews = (port: ArchivedChatsSettingsPort) => {
  const useArchivedChatsSettings = ({
    onOpenChat,
  }: {
    readonly onOpenChat?: (id: string) => void
  } = {}): ArchivedChatsSettingsController => {
    const state = port.useState()
    const [manageOpened, setManageOpened] = useState(false)
    const [unarchivingId, setUnarchivingId] = useState<string | null>(null)

    const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
    const lastDeleteRef = useRef(deleteTarget)
    if (deleteTarget) {
      lastDeleteRef.current = deleteTarget
    }
    const [deleteBusy, setDeleteBusy] = useState(false)
    const deletingRef = useRef(false)

    const [archiveAllOpened, setArchiveAllOpened] = useState(false)
    const [archiveAllCount, setArchiveAllCount] = useState(0)
    const [archiveAllBusy, setArchiveAllBusy] = useState(false)
    const archivingAllRef = useRef(false)

    const openSession = (id: string) => {
      setManageOpened(false)
      if (onOpenChat) {
        onOpenChat(id)
      } else {
        void port.openSession(id)
      }
    }

    const unarchiveSession = async (id: string) => {
      if (unarchivingId !== null || deletingRef.current) {
        return
      }
      setUnarchivingId(id)
      try {
        const ok = await port.unarchiveSession(id)
        if (ok) {
          port.notify.show({ text: lazyTranslate('sessionUnarchived') })
        } else {
          port.notify.show({ text: lazyTranslate('sessionArchiveFailed'), tone: 'error' })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('sessionArchiveFailed'), tone: 'error' })
      } finally {
        setUnarchivingId(null)
      }
    }

    const confirmDelete = async () => {
      const target = deleteTarget ?? lastDeleteRef.current
      if (!target || deletingRef.current) {
        return
      }
      deletingRef.current = true
      setDeleteBusy(true)
      try {
        if (await port.deleteSession(target.id)) {
          setDeleteTarget(null)
        } else {
          port.notify.show({ text: lazyTranslate('sessionDeleteFailed'), tone: 'error' })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('sessionDeleteFailed'), tone: 'error' })
      } finally {
        deletingRef.current = false
        setDeleteBusy(false)
      }
    }

    const confirmArchiveAll = async () => {
      if (archivingAllRef.current) {
        return
      }
      archivingAllRef.current = true
      setArchiveAllBusy(true)
      try {
        const archivedCount = await port.archiveAllActive()
        setArchiveAllOpened(false)
        if (archivedCount > 0) {
          port.notify.show({
            text: lazyTranslate(
              archivedCount === 1 ? 'archiveAllSessionsDoneOne' : 'archiveAllSessionsDoneMany',
              { count: archivedCount }
            ),
          })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('archiveAllSessionsFailed'), tone: 'error' })
      } finally {
        archivingAllRef.current = false
        setArchiveAllBusy(false)
      }
    }

    const busy = state.replacing || unarchivingId !== null || deleteBusy || archiveAllBusy

    return {
      busy,
      state,
      manageState: {
        opened: manageOpened,
        open: () => setManageOpened(true),
        close: () => {
          if (!deletingRef.current) {
            setManageOpened(false)
          }
        },
        openSession,
        unarchiveSession,
        unarchivingId,
      },
      deleteState: {
        target: deleteTarget,
        shown: deleteTarget ?? lastDeleteRef.current,
        busy: deleteBusy,
        request: setDeleteTarget,
        cancel: () => {
          if (!deletingRef.current) {
            setDeleteTarget(null)
          }
        },
        confirm: confirmDelete,
      },
      archiveAllState: {
        opened: archiveAllOpened,
        count: archiveAllCount,
        busy: archiveAllBusy,
        open: () => {
          setArchiveAllCount(state.activeCount)
          setArchiveAllOpened(true)
        },
        cancel: () => {
          if (!archivingAllRef.current) {
            setArchiveAllOpened(false)
          }
        },
        confirm: confirmArchiveAll,
      },
    }
  }

  const ArchivedChatsSettings = ({
    controller,
  }: {
    readonly controller: ArchivedChatsSettingsController
  }) => {
    const t = useTranslate()
    const { busy, state, manageState, archiveAllState } = controller
    const archivedCount = state.archived.length
    const description =
      archivedCount === 0
        ? t('archivedChatsDescriptionEmpty')
        : archivedCount === 1
          ? t('archivedChatsDescriptionOne')
          : t('archivedChatsDescriptionMany', { count: archivedCount })

    return (
      <>
        <SettingRow
          label={t('archivedChatsLabel')}
          description={description}
          action={
            <Button variant="outlined" size="m" disabled={busy} onClick={manageState.open}>
              {t('archivedChatsManage')}
            </Button>
          }
        />
        <SettingRow
          label={t('archiveAllSessions')}
          description={t('archiveAllSessionsDescription')}
          action={
            <Button
              variant="outlined"
              size="m"
              disabled={busy || state.activeCount === 0}
              onClick={archiveAllState.open}
            >
              {t('archiveAllSessionsAction')}
            </Button>
          }
        />
      </>
    )
  }

  const ArchivedChatsModals = ({
    controller,
  }: {
    readonly controller: ArchivedChatsSettingsController
  }) => {
    const t = useTranslate()
    const locale = useLocale()
    const { busy, state, manageState, deleteState, archiveAllState } = controller
    const [filter, setFilter] = useState('')
    const [openedAt, setOpenedAt] = useState(Date.now)
    const filterRef = useRef<HTMLInputElement>(null)

    useEffect(() => {
      if (!manageState.opened) {
        return
      }
      setFilter('')
      setOpenedAt(Date.now())
    }, [manageState.opened])

    const trimmedFilter = filter.trim().toLowerCase()
    const filtered = useMemo(() => {
      if (!trimmedFilter) {
        return state.archived
      }
      const fallback = t('untitledChat')
      return state.archived.filter((session) =>
        sessionTitle(session, fallback).toLowerCase().includes(trimmedFilter)
      )
    }, [state.archived, trimmedFilter, t])

    return (
      <>
        <Dialog
          open={manageState.opened}
          title={t('archivedChatsDialogTitle')}
          size="md"
          closable
          sheetOnMobile
          dismissible={!deleteState.busy}
          className={styles.dialog}
          mainClassName={styles.dialogMain}
          onClose={manageState.close}
        >
          {state.archived.length > 0 ? (
            <div className={styles.filterWrap}>
              <span className={styles.filterIcon} aria-hidden="true">
                <IconSearchOutline16 />
              </span>
              <input
                ref={filterRef}
                type="search"
                className={styles.filterInput}
                aria-label={t('archivedChatsFilterPlaceholder')}
                placeholder={t('archivedChatsFilterPlaceholder')}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              {filter ? (
                <button
                  type="button"
                  className={styles.clearButton}
                  aria-label={t('archivedChatsFilterClear')}
                  onClick={() => {
                    setFilter('')
                    filterRef.current?.focus()
                  }}
                >
                  <IconCloseFill14 />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className={styles.listWrap}>
            {filtered.length > 0 ? (
              <HoverGlide className={styles.list}>
                {filtered.map((session) => {
                  const title = sessionTitle(session, t('untitledChat'))
                  const dateLabel = formatArchivedDate(
                    session.archivedAt ?? session.updatedAt,
                    openedAt,
                    locale
                  )
                  const rowBusy = manageState.unarchivingId === session.id
                  return (
                    <div key={session.id} className={styles.row} {...hoverGlideItem()}>
                      <button
                        type="button"
                        className={styles.rowMain}
                        aria-label={t('archivedChatsOpenLabel', { title })}
                        disabled={busy}
                        onClick={() => manageState.openSession(session.id)}
                      >
                        <span className={styles.rowTitle}>{title}</span>
                        <span className={styles.rowDate}>
                          {t('archivedChatsDateLabel', { date: dateLabel })}
                        </span>
                      </button>
                      <div className={styles.rowActions}>
                        <IconButton
                          size="sm"
                          icon={<IconUnarchiveOutline16 />}
                          tooltip={t('sessionItemMenuUnarchiveOption')}
                          aria-label={t('archivedChatsUnarchiveLabel', { title })}
                          disabled={busy || rowBusy}
                          onClick={() => void manageState.unarchiveSession(session.id)}
                        />
                        <IconButton
                          size="sm"
                          icon={<IconTrashOutline16 />}
                          tooltip={t('delete')}
                          aria-label={t('archivedChatsDeleteLabel', { title })}
                          disabled={busy || rowBusy}
                          onClick={() => deleteState.request(session)}
                        />
                      </div>
                    </div>
                  )
                })}
              </HoverGlide>
            ) : state.archived.length === 0 ? (
              <EmptyState
                className={styles.empty}
                icon={<IconArchiveOutline16 />}
                title={t('archivedChatsEmptyTitle')}
                description={t('archivedChatsEmptyDescription')}
              />
            ) : (
              <EmptyState
                className={styles.empty}
                title={t('archivedChatsNoMatchesTitle')}
                action={
                  <Button
                    variant="outlined"
                    size="s"
                    onClick={() => {
                      setFilter('')
                      filterRef.current?.focus()
                    }}
                  >
                    {t('archivedChatsFilterClear')}
                  </Button>
                }
              />
            )}
          </div>
        </Dialog>

        <Dialog
          open={deleteState.target !== null}
          title={t('deleteSessionModalContentTitle')}
          dismissible={!deleteState.busy}
          onClose={deleteState.cancel}
          footer={
            <>
              <Button
                variant="outlined"
                autoFocus
                disabled={deleteState.busy}
                onClick={deleteState.cancel}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                loading={deleteState.busy}
                disabled={deleteState.busy}
                onClick={() => void deleteState.confirm()}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Dialog>

        <Dialog
          open={archiveAllState.opened}
          title={t('archiveAllSessionsConfirmTitle')}
          dismissible={!archiveAllState.busy}
          onClose={archiveAllState.cancel}
          footer={
            <>
              <Button
                variant="outlined"
                autoFocus
                disabled={archiveAllState.busy}
                onClick={archiveAllState.cancel}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                loading={archiveAllState.busy}
                disabled={archiveAllState.busy}
                onClick={() => void archiveAllState.confirm()}
              >
                {t('archiveAllSessionsConfirmAction')}
              </Button>
            </>
          }
        >
          {t(
            archiveAllState.count === 1
              ? 'archiveAllSessionsConfirmDescriptionOne'
              : 'archiveAllSessionsConfirmDescriptionMany',
            { count: archiveAllState.count }
          )}
        </Dialog>
      </>
    )
  }

  return { useArchivedChatsSettings, ArchivedChatsSettings, ArchivedChatsModals }
}
