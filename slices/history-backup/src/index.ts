import { noopNoticePort } from '@deepseek-chat/spine/ports'
import {
  createDataSettingsViews,
  type DataSettingsActions,
  type DataSettingsController,
} from './DataSettings.js'
import { BackupError } from './errors.js'
import { exportArchive } from './exportArchive.js'
import { checkArchiveFormat, importArchive } from './importArchive.js'
import { historyBackupMessages, type HistoryBackupMessageKey } from './messages.js'
import type {
  BackupCustomInstructions,
  BackupSession,
  HistoryBackupDeps,
  HistoryPreferencesPort,
} from './types.js'

export { BackupError, createDataSettingsViews }
export type {
  BackupCustomInstructions,
  BackupSession,
  DataSettingsActions,
  DataSettingsController,
  HistoryBackupDeps,
  HistoryBackupMessageKey,
  HistoryPreferencesPort,
}

const formatDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

const backupFileName = (date: Date) => `simple_syrup_data-${formatDate(date)}.zip`

export const createHistoryBackupSlice = (deps: HistoryBackupDeps) => {
  const notify = deps.notify ?? noopNoticePort
  const now = deps.now ?? (() => new Date())
  let backupQueue: Promise<unknown> = Promise.resolve()

  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const task = backupQueue.then(run)
    backupQueue = task.catch(() => {})
    return task
  }

  const exportHistory = (): Promise<{ name: string; blob: Blob }> =>
    enqueue(async () => {
      const { summaries, loadSession } = deps.sessions.snapshotForExport()
      async function* readSessions(): AsyncGenerator<BackupSession> {
        for (const summary of summaries) {
          const session = await loadSession(summary.id)
          if (!session) {
            throw new Error(`History session disappeared during export: ${summary.id}`)
          }
          yield { ...session, ...summary }
        }
      }
      const blob = await exportArchive(readSessions(), (id) => deps.blobs.get(id), {
        serializeToolBlock: deps.serializeToolBlock,
        describeReplyNotice: deps.sessions.describeReplyNotice,
        customInstructions: deps.preferences?.snapshotForExport() ?? null,
      })
      return { name: backupFileName(now()), blob }
    })

  const importHistory = (file: File): Promise<number> =>
    enqueue(async () => {
      await checkArchiveFormat(file)
      let importedCustomInstructions: BackupCustomInstructions | undefined
      const count = await deps.sessions.replaceHistory(async () => {
        const imported = await importArchive(file)
        importedCustomInstructions = imported.customInstructions
        return { sessions: imported.sessions, blobs: imported.blobs }
      })
      if (importedCustomInstructions !== undefined) {
        deps.preferences?.restoreFromImport(importedCustomInstructions)
      }
      return count
    })

  const clearHistory = (): Promise<void> =>
    enqueue(async () => {
      await deps.sessions.replaceHistory(async () => ({ sessions: [], blobs: [] }))
    })

  const historyErrorText = (error: unknown) =>
    error instanceof BackupError ? historyBackupMessages.lazy(error.key) : null

  const views = createDataSettingsViews({
    exportHistory,
    importHistory,
    clearHistory,
    useSessionState: deps.sessions.useState,
    notify,
    saveFile: deps.saveFile,
  })

  return {
    exportHistory,
    importHistory,
    clearHistory,
    historyErrorText,
    ...views,
    dispose: () => {
      // Queue is scoped to this instance; no external subscriptions to detach.
    },
  }
}

export type HistoryBackupSlice = ReturnType<typeof createHistoryBackupSlice>
