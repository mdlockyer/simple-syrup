import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import {
  extractSessionSearchEntry,
  toSessionSummary,
  type Session,
  type SessionSearchEntry,
  type SessionSummary,
} from '../../kernel/index.js'

/** Storage port owned by `slices/conversations`. Blobs live separately in Spine `BlobStore`. */
export type SessionStore = {
  loadSummaries(): Promise<SessionSummary[]>
  loadSession(id: string): Promise<Session | undefined>
  loadSearchIndex?(): Promise<SessionSearchEntry[]>
  saveSession(session: Session): Promise<void>
  renameSession(id: string, title: string, titleLocked?: boolean): Promise<void>
  pinSession?(id: string, pinned: boolean): Promise<void>
  archiveSession?(
    id: string,
    archived: boolean,
    options?: { readonly archivedAt?: number; readonly pinned?: boolean }
  ): Promise<void>
  archiveAllActive?(archivedAt: number): Promise<void>
  unarchiveAllArchived?(): Promise<void>
  /** Deletes a session and returns blob IDs no longer referenced by any remaining session. */
  deleteSession(id: string): Promise<string[]>
  /** Atomically replaces every stored session and returns the new summaries. */
  replaceAll(sessions: readonly Session[]): Promise<SessionSummary[]>
  /** Releases any open underlying storage handle. */
  close?(): void
}

type StoredSessionSummary = SessionSummary & { fileIds: string[] }

interface SessionsDB extends DBSchema {
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  searchIndex: {
    key: string
    value: SessionSearchEntry
  }
}

const collectSessionFileIds = (session: Session): string[] => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user'
        ? message.files.map((file) => file.id)
        : message.blocks.flatMap((block) =>
            block.type === 'tool_result' ? (block.files ?? []).map((file) => file.id) : []
          )
    )
  ),
]

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: collectSessionFileIds(session),
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // Transaction already aborted.
  }
}

/**
 * Factory-scoped IndexedDB `SessionStore` (v2 schema: `sessions` + `sessionSummaries` + `searchIndex`).
 * Holds its connection inside the returned closure so multiple slice instances stay isolated.
 */
export const createIndexedDbSessionStore = (dbName = 'simple-syrup-sessions'): SessionStore => {
  let dbPromise: Promise<IDBPDatabase<SessionsDB>> | null = null

  const getDB = () =>
    (dbPromise ??= openDB<SessionsDB>(dbName, 2, {
      upgrade(db, _oldVersion, _newVersion, tx) {
        if (!db.objectStoreNames.contains('sessions')) {
          db.createObjectStore('sessions', { keyPath: 'id' })
        }
        const summaries = db.objectStoreNames.contains('sessionSummaries')
          ? tx.objectStore('sessionSummaries')
          : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
        if (!summaries.indexNames.contains('fileIds')) {
          summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
        }
        if (!db.objectStoreNames.contains('searchIndex')) {
          db.createObjectStore('searchIndex', { keyPath: 'id' })
        }
      },
    }).catch((error: unknown) => {
      dbPromise = null
      throw error
    }))

  return {
    loadSummaries: async () =>
      (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary),

    loadSession: async (id) => (await getDB()).get('sessions', id),

    loadSearchIndex: async () => {
      const db = await getDB()
      const [summaries, existing] = await Promise.all([
        db.getAll('sessionSummaries'),
        db.getAll('searchIndex'),
      ])
      const byId = new Map(existing.map((entry) => [entry.id, entry]))
      const missingIds = summaries.map((summary) => summary.id).filter((id) => !byId.has(id))
      if (missingIds.length === 0) {
        return existing
      }
      // One-time lazy backfill for sessions created before v2 searchIndex existed.
      const loadedMissing = await Promise.all(missingIds.map((id) => db.get('sessions', id)))
      const backfilled = loadedMissing
        .filter((session): session is Session => session !== undefined)
        .map(extractSessionSearchEntry)
      if (backfilled.length > 0) {
        const tx = db.transaction('searchIndex', 'readwrite')
        await Promise.all([
          (async () => {
            try {
              for (const entry of backfilled) {
                await tx.objectStore('searchIndex').put(entry)
                byId.set(entry.id, entry)
              }
            } catch (error) {
              abortTransaction(tx)
              throw error
            }
          })(),
          tx.done,
        ])
      }
      return [...byId.values()]
    },

    saveSession: async (session) => {
      const summary = storedSummary(session)
      const searchEntry = extractSessionSearchEntry(session)
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            await tx.objectStore('sessions').put(session)
            await tx.objectStore('sessionSummaries').put(summary)
            await tx.objectStore('searchIndex').put(searchEntry)
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    renameSession: async (id, title, titleLocked) => {
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessions = tx.objectStore('sessions')
            const session = await sessions.get(id)
            if (session) {
              session.title = title
              if (titleLocked !== undefined) {
                session.titleLocked = titleLocked
              }
              await sessions.put(session)
              await tx.objectStore('sessionSummaries').put(storedSummary(session))
              await tx.objectStore('searchIndex').put(extractSessionSearchEntry(session))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    pinSession: async (id, pinned) => {
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessions = tx.objectStore('sessions')
            const session = await sessions.get(id)
            if (session) {
              if (pinned) {
                session.pinned = true
              } else {
                delete session.pinned
              }
              await sessions.put(session)
              await tx.objectStore('sessionSummaries').put(storedSummary(session))
              await tx.objectStore('searchIndex').put(extractSessionSearchEntry(session))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    archiveSession: async (id, archived, options) => {
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessions = tx.objectStore('sessions')
            const session = await sessions.get(id)
            if (session) {
              if (archived) {
                session.archived = true
                session.archivedAt = options?.archivedAt ?? Date.now()
                delete session.pinned
              } else {
                delete session.archived
                delete session.archivedAt
                if (options?.pinned) {
                  session.pinned = true
                }
              }
              await sessions.put(session)
              await tx.objectStore('sessionSummaries').put(storedSummary(session))
              await tx.objectStore('searchIndex').put(extractSessionSearchEntry(session))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    archiveAllActive: async (archivedAt) => {
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessionsStore = tx.objectStore('sessions')
            const summariesStore = tx.objectStore('sessionSummaries')
            const searchStore = tx.objectStore('searchIndex')
            const all = await sessionsStore.getAll()
            for (const session of all) {
              if (session.archived) {
                continue
              }
              session.archived = true
              session.archivedAt = archivedAt
              delete session.pinned
              await sessionsStore.put(session)
              await summariesStore.put(storedSummary(session))
              await searchStore.put(extractSessionSearchEntry(session))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    unarchiveAllArchived: async () => {
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessionsStore = tx.objectStore('sessions')
            const summariesStore = tx.objectStore('sessionSummaries')
            const searchStore = tx.objectStore('searchIndex')
            const all = await sessionsStore.getAll()
            for (const session of all) {
              if (!session.archived) {
                continue
              }
              delete session.archived
              delete session.archivedAt
              await sessionsStore.put(session)
              await summariesStore.put(storedSummary(session))
              await searchStore.put(extractSessionSearchEntry(session))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
    },

    deleteSession: async (sessionId) => {
      const orphaned: string[] = []
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const summaries = tx.objectStore('sessionSummaries')
            const summary = await summaries.get(sessionId)
            await tx.objectStore('sessions').delete(sessionId)
            await summaries.delete(sessionId)
            await tx.objectStore('searchIndex').delete(sessionId)
            for (const fileId of summary?.fileIds ?? []) {
              if ((await summaries.index('fileIds').count(fileId)) === 0) {
                orphaned.push(fileId)
              }
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
      return orphaned
    },

    replaceAll: async (nextSessions) => {
      const summaries: SessionSummary[] = []
      const tx = (await getDB()).transaction(
        ['sessions', 'sessionSummaries', 'searchIndex'],
        'readwrite'
      )
      await Promise.all([
        (async () => {
          try {
            const sessionsStore = tx.objectStore('sessions')
            const summariesStore = tx.objectStore('sessionSummaries')
            const searchStore = tx.objectStore('searchIndex')
            await sessionsStore.clear()
            await summariesStore.clear()
            await searchStore.clear()
            for (const session of nextSessions) {
              const summary = storedSummary(session)
              await sessionsStore.put(session)
              await summariesStore.put(summary)
              await searchStore.put(extractSessionSearchEntry(session))
              summaries.push(toSessionSummary(summary))
            }
          } catch (error) {
            abortTransaction(tx)
            throw error
          }
        })(),
        tx.done,
      ])
      return summaries
    },

    close: () => {
      const current = dbPromise
      dbPromise = null
      if (current) {
        void current.then((db) => db.close()).catch(() => {})
      }
    },
  }
}

export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
