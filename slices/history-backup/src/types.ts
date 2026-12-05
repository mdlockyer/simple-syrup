import type {
  ArchiveAssistantMessage,
  ArchiveFileAttachment,
  ArchiveMessage,
  ArchiveReplyBlock,
  ArchiveReplyStatus,
  ArchiveSession,
  ArchiveSessionSummary,
  ArchiveTextPart,
  ArchiveThinkingPart,
  ArchiveToolCallPart,
  ArchiveToolResultPart,
  ArchiveUserMessage,
  ChatArchiveSessionsPort,
} from '@simple-syrup/lib-chat-archive-contract'
import type { BlobStore, NoticePort } from '@simple-syrup/spine/ports'

export type BackupFileAttachment = ArchiveFileAttachment
export type BackupUserMessage = ArchiveUserMessage
export type BackupThinkingPart = ArchiveThinkingPart
export type BackupTextPart = ArchiveTextPart
export type BackupToolCallPart = ArchiveToolCallPart
export type BackupToolResultPart = ArchiveToolResultPart
export type BackupReplyBlock = ArchiveReplyBlock
export type BackupReplyStatus = ArchiveReplyStatus
export type BackupAssistantMessage = ArchiveAssistantMessage
export type BackupMessage = ArchiveMessage
export type BackupSession = ArchiveSession
export type BackupSessionSummary = ArchiveSessionSummary
export type HistorySessionsPort = ChatArchiveSessionsPort

export type BackupCustomInstructions = {
  readonly text: string
  readonly enabled: boolean
}

export type HistoryPreferencesPort = {
  readonly snapshotForExport: () => BackupCustomInstructions | null
  readonly restoreFromImport: (value: BackupCustomInstructions) => void
}

export type HistoryBackupDeps = {
  readonly blobs: BlobStore
  readonly sessions: HistorySessionsPort
  readonly preferences?: HistoryPreferencesPort
  readonly notify?: NoticePort
  readonly saveFile?: (name: string, blob: Blob) => Promise<void>
  readonly now?: () => Date
}
