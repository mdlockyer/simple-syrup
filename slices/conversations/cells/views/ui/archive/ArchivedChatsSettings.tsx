import {
  Button,
  Dialog,
  DrillInPage,
  EmptyState,
  GroupedList,
  HoverGlide,
  IconArchiveOutline16,
  IconButton,
  IconChevronRightOutline14,
  IconCloseFill14,
  IconSearchOutline16,
  IconTrashOutline16,
  SettingLinkRow,
  SettingRow,
  hoverGlideItem,
} from '@simple-syrup/lib-ui'
import { useLocale, type Locale } from '@simple-syrup/spine/i18n'
import type { NoticePort } from '@simple-syrup/spine/ports'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  lazyTranslate,
  sessionTitle,
  useTranslate,
  type SessionSummary,
} from '../../../../kernel/index.js'
import styles from './ArchivedChatsSettings.module.css'

const FILTER_THRESHOLD = 5

export type ArchivedChatsSettingsState = {
  readonly replacing: boolean
  readonly activeCount: number
  readonly archived: readonly SessionSummary[]
}

export type ArchivedChatsSettingsPort = {
  readonly useState: () => ArchivedChatsSettingsState
  readonly openSession: (id: string) => void | Promise<void>
  readonly archiveSession: (id: string, archivedAt?: number) => Promise<boolean>
  readonly unarchiveSession: (id: string) => Promise<boolean>
  readonly deleteSession: (id: string) => Promise<boolean>
  readonly archiveAllActive: () => Promise<number>
  readonly unarchiveAllArchived: () => Promise<number>
  readonly notify: NoticePort
}

export type ArchivedChatsSettingsController = {
  readonly busy: boolean
  readonly state: ArchivedChatsSettingsState
  readonly manageState: {
    readonly opened: boolean
    readonly manageButtonRef: RefObject<HTMLButtonElement>
    readonly open: () => void
    readonly close: (options?: { readonly restoreFocus?: boolean }) => void
    readonly openSession: (id: string) => void
    readonly unarchiveSession: (session: SessionSummary) => Promise<void>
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
  readonly unarchiveAllState: {
    readonly opened: boolean
    readonly count: number
    readonly busy: boolean
    readonly open: () => void
    readonly cancel: () => void
    readonly confirm: () => Promise<void>
  }
}

const formatArchivedDate = (
  timestamp: number,
  now: number,
  locale: Locale,
  t: ReturnType<typeof useTranslate>
): string => {
  const date = new Date(timestamp)
  const today = new Date(now)
  const sameYear = date.getFullYear() === today.getFullYear()
  const sameDay =
    sameYear && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  if (sameDay) {
    const time = new Intl.DateTimeFormat(locale, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(date)
    return t('archivedChatsDateTodayLabel', { time })
  }
  const formatted = sameYear
    ? new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
    : new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(date)
  return t('archivedChatsDateLabel', { date: formatted })
}

/**
 * Factory for the Settings → Data archived-chats rows, inline drill-in view, and confirmation modals.
 * Drives the native `SettingsWindow` without instantiating a second conversations store or IndexedDB connection.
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
    const manageButtonRef = useRef<HTMLButtonElement>(null)
    const unarchivingRef = useRef(false)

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

    const [unarchiveAllOpened, setUnarchiveAllOpened] = useState(false)
    const [unarchiveAllCount, setUnarchiveAllCount] = useState(0)
    const [unarchiveAllBusy, setUnarchiveAllBusy] = useState(false)
    const unarchivingAllRef = useRef(false)

    const openSession = (id: string) => {
      if (onOpenChat) {
        setManageOpened(false)
        onOpenChat(id)
      } else {
        void port.openSession(id)
      }
    }

    const rearchiveSession = async (id: string, archivedAt?: number) => {
      if (unarchivingRef.current || deletingRef.current || unarchivingAllRef.current) {
        return
      }
      try {
        const ok = await port.archiveSession(id, archivedAt)
        if (!ok) {
          port.notify.show({ text: lazyTranslate('sessionArchiveFailed'), tone: 'error' })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('sessionArchiveFailed'), tone: 'error' })
      }
    }

    const unarchiveSession = async (session: SessionSummary) => {
      if (unarchivingRef.current || deletingRef.current || unarchivingAllRef.current) {
        return
      }
      unarchivingRef.current = true
      setUnarchivingId(session.id)
      try {
        const ok = await port.unarchiveSession(session.id)
        if (ok) {
          port.notify.show({
            text: lazyTranslate('sessionUnarchived'),
            action: {
              label: lazyTranslate('undo'),
              onAction: () => {
                void rearchiveSession(session.id, session.archivedAt)
              },
            },
          })
        } else {
          port.notify.show({ text: lazyTranslate('sessionUnarchiveFailed'), tone: 'error' })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('sessionUnarchiveFailed'), tone: 'error' })
      } finally {
        unarchivingRef.current = false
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

    const confirmUnarchiveAll = async () => {
      if (unarchivingAllRef.current) {
        return
      }
      unarchivingAllRef.current = true
      setUnarchiveAllBusy(true)
      try {
        const restoredCount = await port.unarchiveAllArchived()
        setUnarchiveAllOpened(false)
        if (restoredCount > 0) {
          port.notify.show({
            text: lazyTranslate(
              restoredCount === 1 ? 'unarchiveAllSessionsDoneOne' : 'unarchiveAllSessionsDoneMany',
              { count: restoredCount }
            ),
          })
        }
      } catch {
        port.notify.show({ text: lazyTranslate('unarchiveAllSessionsFailed'), tone: 'error' })
      } finally {
        unarchivingAllRef.current = false
        setUnarchiveAllBusy(false)
      }
    }

    const openManage = useCallback(() => {
      setManageOpened(true)
    }, [])

    const closeManage = useCallback((options?: { readonly restoreFocus?: boolean }) => {
      if (deletingRef.current || unarchivingRef.current || unarchivingAllRef.current) {
        return
      }
      setManageOpened(false)
      if (options?.restoreFocus) {
        requestAnimationFrame(() => {
          manageButtonRef.current?.focus()
        })
      }
    }, [])

    const busy =
      state.replacing || unarchivingId !== null || deleteBusy || archiveAllBusy || unarchiveAllBusy

    return {
      busy,
      state,
      manageState: {
        opened: manageOpened,
        manageButtonRef,
        open: openManage,
        close: closeManage,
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
      unarchiveAllState: {
        opened: unarchiveAllOpened,
        count: unarchiveAllCount,
        busy: unarchiveAllBusy,
        open: () => {
          setUnarchiveAllCount(state.archived.length)
          setUnarchiveAllOpened(true)
        },
        cancel: () => {
          if (!unarchivingAllRef.current) {
            setUnarchiveAllOpened(false)
          }
        },
        confirm: confirmUnarchiveAll,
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
        <SettingLinkRow
          ref={manageState.manageButtonRef}
          label={t('archivedChatsLabel')}
          description={description}
          trailing={archivedCount > 0 ? String(archivedCount) : undefined}
          disabled={busy}
          onClick={manageState.open}
        />
        <SettingRow
          label={t('archiveAllSessions')}
          description={t('archiveAllSessionsDescription')}
          action={
            <Button
              variant="outlined"
              size="s"
              shape="rounded"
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

  const ArchivedChatsView = ({
    controller,
  }: {
    readonly controller: ArchivedChatsSettingsController
  }) => {
    const t = useTranslate()
    const locale = useLocale()
    const { busy, state, manageState, deleteState, archiveAllState, unarchiveAllState } = controller
    const [filter, setFilter] = useState('')
    const [openedAt] = useState(Date.now)
    const filterRef = useRef<HTMLInputElement>(null)

    const archivedCount = state.archived.length
    const showFilter = archivedCount >= FILTER_THRESHOLD || filter.length > 0
    const initialShowFilterRef = useRef(showFilter)

    useEffect(() => {
      if (!initialShowFilterRef.current) {
        return
      }
      const frame = requestAnimationFrame(() => {
        filterRef.current?.focus()
      })
      return () => cancelAnimationFrame(frame)
    }, [])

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

    const countLabel =
      archivedCount === 0
        ? null
        : archivedCount === 1
          ? t('archivedChatsCountOne')
          : t('archivedChatsCountMany', { count: archivedCount })

    const liveStatusText = useMemo(() => {
      if (!trimmedFilter) {
        return ''
      }
      if (filtered.length === 0) {
        return t('archivedChatsNoMatchesTitle')
      }
      return filtered.length === 1
        ? t('archivedChatsMatchCountOne')
        : t('archivedChatsMatchCountMany', { count: filtered.length })
    }, [trimmedFilter, filtered.length, t])

    const modalOpen =
      deleteState.target !== null || archiveAllState.opened || unarchiveAllState.opened

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Escape' || modalOpen) {
        return
      }
      if (filter && event.target === filterRef.current) {
        event.preventDefault()
        event.stopPropagation()
        setFilter('')
        return
      }
      event.preventDefault()
      event.stopPropagation()
      manageState.close({ restoreFocus: true })
    }

    const headerDescription =
      countLabel || archivedCount >= 2 ? (
        <span className={styles.viewDescRow}>
          <span className={styles.viewCount}>{countLabel}</span>
          {archivedCount >= 2 ? (
            <Button
              variant="outlined"
              size="s"
              shape="rounded"
              disabled={busy}
              onClick={unarchiveAllState.open}
            >
              {t('unarchiveAllSessionsAction')}
            </Button>
          ) : null}
        </span>
      ) : undefined

    return (
      <div className={styles.root} onKeyDown={handleKeyDown}>
        <DrillInPage
          variant="inline"
          backLabel={t('archivedChatsBackToData')}
          backDisabled={busy}
          onBack={() => manageState.close({ restoreFocus: true })}
          title={t('archivedChatsDialogTitle')}
          description={headerDescription}
          focusHeading={!initialShowFilterRef.current}
        >
          <div className={styles.viewBody}>
            {showFilter ? (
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

            <span className={styles.srOnly} role="status" aria-live="polite">
              {liveStatusText}
            </span>

            {filtered.length > 0 ? (
              <GroupedList>
                <HoverGlide className={styles.list}>
                  {filtered.map((session) => {
                    const title = sessionTitle(session, t('untitledChat'))
                    const dateLabel = formatArchivedDate(
                      session.archivedAt ?? session.updatedAt,
                      openedAt,
                      locale,
                      t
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
                          <span className={styles.rowText}>
                            <span className={styles.rowTitle}>{title}</span>
                            <span className={styles.rowDate}>{dateLabel}</span>
                          </span>
                          <span className={styles.rowChevron} aria-hidden="true">
                            <IconChevronRightOutline14 />
                          </span>
                        </button>
                        <div className={styles.rowActions}>
                          <Button
                            variant="outlined"
                            size="s"
                            shape="rounded"
                            loading={rowBusy}
                            disabled={busy || rowBusy}
                            aria-label={t('archivedChatsUnarchiveLabel', { title })}
                            onClick={() => void manageState.unarchiveSession(session)}
                          >
                            {t('sessionItemMenuUnarchiveOption')}
                          </Button>
                          <IconButton
                            size="sm"
                            className={styles.deleteButton}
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
              </GroupedList>
            ) : archivedCount === 0 ? (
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
        </DrillInPage>
      </div>
    )
  }

  const ArchivedChatsModals = ({
    controller,
  }: {
    readonly controller: ArchivedChatsSettingsController
  }) => {
    const t = useTranslate()
    const { deleteState, archiveAllState, unarchiveAllState } = controller
    const deleteTitle = deleteState.shown ? sessionTitle(deleteState.shown, t('untitledChat')) : ''

    return (
      <>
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
          {deleteTitle
            ? t('deleteSessionNamedDescription', { title: deleteTitle })
            : t('deleteSessionWithFilesDescription')}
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

        <Dialog
          open={unarchiveAllState.opened}
          title={t('unarchiveAllSessionsConfirmTitle')}
          dismissible={!unarchiveAllState.busy}
          onClose={unarchiveAllState.cancel}
          footer={
            <>
              <Button
                variant="outlined"
                autoFocus
                disabled={unarchiveAllState.busy}
                onClick={unarchiveAllState.cancel}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                loading={unarchiveAllState.busy}
                disabled={unarchiveAllState.busy}
                onClick={() => void unarchiveAllState.confirm()}
              >
                {t('unarchiveAllSessionsConfirmAction')}
              </Button>
            </>
          }
        >
          {t('unarchiveAllSessionsConfirmDescription', { count: unarchiveAllState.count })}
        </Dialog>
      </>
    )
  }

  return { useArchivedChatsSettings, ArchivedChatsSettings, ArchivedChatsView, ArchivedChatsModals }
}
