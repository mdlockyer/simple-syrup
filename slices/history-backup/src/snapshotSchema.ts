import type {
  ArchiveAssistantMessage,
  ArchiveCompactionCheckpoint,
  ArchiveCompactionTrigger,
  ArchiveFileAttachment,
  ArchiveMessage,
  ArchiveReplyBlock,
  ArchiveReplyError,
  ArchiveReplyStatus,
  ArchiveSession,
  ArchiveToolCallPart,
  ArchiveToolResultPart,
  ArchiveUserMessage,
} from '@simple-syrup/lib-chat-archive-contract'
import type { ApiErrorKind, MessageUsage, StopDetails, StopReason } from '@simple-syrup/lib-agent'
import type {
  CitedSourceMeta,
  DeliveredFileRef,
  FrontStageNote,
  FrontStageNoteItem,
} from '@simple-syrup/lib-tools'
import { fail } from './errors.js'
import {
  EXPORT_FORMAT_VERSION,
  type SnapshotBlobEntry,
  type SnapshotCustomInstructions,
  type SnapshotIndex,
} from './format.js'
import { SNAPSHOT_BLOBS_DIR } from './paths.js'
import type { BackupSession } from './types.js'

type Read<T> = (value: unknown) => T

const invalid = (): never => fail('backupIncomplete')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : invalid())

const string: Read<string> = (value) => (typeof value === 'string' ? value : invalid())

const nonEmptyString: Read<string> = (value) => {
  const text = string(value)
  return text.length > 0 ? text : invalid()
}

const boolean: Read<boolean> = (value) => (typeof value === 'boolean' ? value : invalid())

const finiteNumber: Read<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : invalid()

const nonNegInt: Read<number> = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : invalid()

const nullable =
  <T>(read: Read<T>): Read<T | null> =>
  (value) =>
    value === null ? null : read(value)

const optional =
  <T>(read: Read<T>): Read<T | undefined> =>
  (value) =>
    value === undefined ? undefined : read(value)

const list =
  <T>(read: Read<T>): Read<T[]> =>
  (value) =>
    Array.isArray(value) ? value.map(read) : invalid()

const oneOf =
  <const T extends string>(...values: T[]): Read<T> =>
  (value) =>
    values.includes(value as T) ? (value as T) : invalid()

const sessionId: Read<string> = (value) => {
  const id = nonEmptyString(value)
  return !/[/\\]/.test(id) && id !== '.' && id !== '..' ? id : invalid()
}

/** Rejects control characters and overlong values in persisted MIME types. */
/** Validates `manifest.json` and rejects unsupported or newer archive versions. */
export const checkManifest = (value: unknown): typeof EXPORT_FORMAT_VERSION => {
  const version = record(value).export_format_version
  if (typeof version === 'number' && version > EXPORT_FORMAT_VERSION) {
    fail('backupNewerVersion')
  }
  if (version === EXPORT_FORMAT_VERSION) {
    return version
  }
  return fail('backupInvalidVersion')
}

export const sanitizeMimeType = (raw: string): string => {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 256) {
    return ''
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return ''
    }
  }
  return trimmed
}

const readMimeType: Read<string> = (value) => sanitizeMimeType(string(value))

const readBooleanRecord: Read<Record<string, boolean>> = (value) => {
  const raw = record(value)
  const out: Record<string, boolean> = {}
  for (const [key, entry] of Object.entries(raw)) {
    out[key] = boolean(entry)
  }
  return out
}

const readStringOrNumberRecord: Read<Record<string, string | number>> = (value) => {
  const raw = record(value)
  const out: Record<string, string | number> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (typeof entry === 'string' || (typeof entry === 'number' && Number.isFinite(entry))) {
      out[key] = entry
    } else {
      invalid()
    }
  }
  return out
}

const readUsage: Read<MessageUsage> = (value) => {
  const raw = record(value)
  return {
    input_tokens: nonNegInt(raw.input_tokens),
    cache_creation_input_tokens: nonNegInt(raw.cache_creation_input_tokens),
    cache_read_input_tokens: nonNegInt(raw.cache_read_input_tokens),
    output_tokens: nonNegInt(raw.output_tokens),
  }
}

const readStopReason: Read<StopReason> = oneOf('end_turn', 'max_tokens', 'tool_use', 'refusal')

const readStopDetails: Read<StopDetails> = (value) => {
  const raw = record(value)
  if (raw.type !== 'refusal' || raw.category !== null || raw.explanation !== null) {
    invalid()
  }
  return { type: 'refusal', category: null, explanation: null }
}

const readApiErrorKind: Read<ApiErrorKind | 'upload'> = oneOf(
  'http',
  'stream',
  'network',
  'interrupted',
  'protocol',
  'upload'
)

const readReplyError: Read<ArchiveReplyError> = (value) => {
  const raw = record(value)
  let localMessage: ArchiveReplyError['localMessage']
  if (raw.localMessage !== undefined) {
    const local = record(raw.localMessage)
    const params = optional(readStringOrNumberRecord)(local.params)
    localMessage = {
      key: nonEmptyString(local.key),
      ...(params !== undefined ? { params } : {}),
    }
  }
  const status = optional(nonNegInt)(raw.status)
  const retryable = optional(boolean)(raw.retryable)
  return {
    kind: readApiErrorKind(raw.kind),
    message: string(raw.message),
    ...(status !== undefined ? { status } : {}),
    ...(localMessage !== undefined ? { localMessage } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  }
}

const readFileAttachment: Read<ArchiveFileAttachment> = (value) => {
  const raw = record(value)
  return {
    id: nonEmptyString(raw.id),
    // Remote file IDs are account-scoped and always scrubbed on backup/restore.
    serverId: null,
    name: string(raw.name),
    size: nonNegInt(raw.size),
    isImage: boolean(raw.isImage),
    mimeType: readMimeType(raw.mimeType),
  }
}

const readDeliveredFileRef: Read<DeliveredFileRef> = (value) => {
  const raw = record(value)
  const path = optional(string)(raw.path)
  const title = optional(string)(raw.title)
  const version = optional(nonNegInt)(raw.version)
  const producer = optional(string)(raw.producer)
  return {
    id: nonEmptyString(raw.id),
    name: string(raw.name),
    size: nonNegInt(raw.size),
    mimeType: readMimeType(raw.mimeType),
    ...(path !== undefined ? { path } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(producer !== undefined ? { producer } : {}),
  }
}

const readCitedSourceMeta: Read<CitedSourceMeta> = (value) => {
  const raw = record(value)
  return {
    url: string(raw.url),
    title: string(raw.title),
    snippet: string(raw.snippet),
    siteName: nullable(string)(raw.siteName),
    publishedAt: nullable(string)(raw.publishedAt),
  }
}

const readFrontStageNoteItem: Read<FrontStageNoteItem> = (value) => {
  const raw = record(value)
  const question = optional(string)(raw.question)
  let itemValue: string | string[] | undefined
  if (raw.value !== undefined) {
    itemValue = typeof raw.value === 'string' ? raw.value : list(string)(raw.value)
  }
  return {
    id: string(raw.id),
    label: string(raw.label),
    ...(question !== undefined ? { question } : {}),
    ...(itemValue !== undefined ? { value: itemValue } : {}),
  }
}

const readFrontStageNote: Read<FrontStageNote> = (value) => {
  const raw = record(value)
  return {
    status: oneOf('done', 'skipped', 'waiting')(raw.status),
    items: list(readFrontStageNoteItem)(raw.items),
  }
}

const readReplyBlock: Read<ArchiveReplyBlock> = (value) => {
  const raw = record(value)
  const type = string(raw.type)
  switch (type) {
    case 'thinking': {
      const signature = optional(string)(raw.signature)
      const startedAt = optional(finiteNumber)(raw.startedAt)
      const endedAt = optional(finiteNumber)(raw.endedAt)
      const elapsedSeconds = optional(finiteNumber)(raw.elapsedSeconds)
      return {
        type: 'thinking',
        thinking: string(raw.thinking),
        ...(signature !== undefined ? { signature } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
      }
    }
    case 'text': {
      const isTemplate = optional(boolean)(raw.isTemplate)
      return {
        type: 'text',
        text: string(raw.text),
        ...(isTemplate !== undefined ? { isTemplate } : {}),
      }
    }
    case 'tool_use': {
      const inputJson = optional(string)(raw.inputJson)
      const block: ArchiveToolCallPart = {
        type: 'tool_use',
        id: nonEmptyString(raw.id),
        name: nonEmptyString(raw.name),
        input: raw.input,
        ...(inputJson !== undefined ? { inputJson } : {}),
      }
      return block
    }
    case 'tool_result': {
      const capability = optional(string)(raw.capability)
      const startedAt = optional(finiteNumber)(raw.startedAt)
      const durationMs = optional(finiteNumber)(raw.durationMs)
      const images = optional(list(string))(raw.images)
      const previewImages = optional(list(string))(raw.previewImages)
      const frontStageNote = optional(readFrontStageNote)(raw.frontStageNote)
      const files = optional(list(readDeliveredFileRef))(raw.files)
      const sources = optional(list(readCitedSourceMeta))(raw.sources)
      const searchResults = optional(list(readCitedSourceMeta))(raw.searchResults)
      const loadedTools = optional(list(string))(raw.loadedTools)
      // Remote `imageFileIds` and transient `progress` are intentionally omitted on restore.
      const block: ArchiveToolResultPart = {
        type: 'tool_result',
        tool_use_id: nonEmptyString(raw.tool_use_id),
        ...(capability !== undefined ? { capability } : {}),
        content: string(raw.content),
        status: oneOf('running', 'ok', 'error', 'aborted')(raw.status),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(images !== undefined ? { images } : {}),
        ...(previewImages !== undefined ? { previewImages } : {}),
        ...(frontStageNote !== undefined ? { frontStageNote } : {}),
        ...(files !== undefined ? { files } : {}),
        ...(sources !== undefined ? { sources } : {}),
        ...(searchResults !== undefined ? { searchResults } : {}),
        ...(loadedTools !== undefined ? { loadedTools } : {}),
        ...(raw.payload !== undefined ? { payload: raw.payload } : {}),
      }
      return block
    }
    default:
      return invalid()
  }
}

const readReplyStatus: Read<ArchiveReplyStatus> = oneOf(
  'pending',
  'streaming',
  'done',
  'stopped',
  'error'
)

const readMessage: Read<ArchiveMessage> = (value) => {
  const raw = record(value)
  const id = nonEmptyString(raw.id)
  const parentId = raw.parentId === undefined ? undefined : nullable(nonEmptyString)(raw.parentId)
  const selectedChildId = optional(nonEmptyString)(raw.selectedChildId)
  const role = oneOf('user', 'assistant')(raw.role)
  const createdAt = finiteNumber(raw.createdAt)

  if (role === 'user') {
    const message: ArchiveUserMessage = {
      id,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(selectedChildId !== undefined ? { selectedChildId } : {}),
      role: 'user',
      content: string(raw.content),
      files: list(readFileAttachment)(raw.files),
      createdAt,
    }
    return message
  }

  const provider = raw.provider === undefined ? undefined : nullable(string)(raw.provider)
  const thinking = optional(boolean)(raw.thinking)
  const search = optional(boolean)(raw.search)
  const enabledCapabilities = optional(readBooleanRecord)(raw.enabledCapabilities)
  const prefix = optional(boolean)(raw.prefix)
  const capabilityState =
    raw.capabilityState === undefined ? undefined : record(raw.capabilityState)
  const environmentContext = optional(string)(raw.environmentContext)
  const deferredToolsContext = optional(string)(raw.deferredToolsContext)
  const latestReminder = optional(string)(raw.latestReminder)
  const stopReason = optional(readStopReason)(raw.stopReason)
  const stopDetails = optional(readStopDetails)(raw.stopDetails)
  const usage = optional(readUsage)(raw.usage)
  const error = optional(readReplyError)(raw.error)

  const message: ArchiveAssistantMessage = {
    id,
    ...(parentId !== undefined ? { parentId } : {}),
    ...(selectedChildId !== undefined ? { selectedChildId } : {}),
    role: 'assistant',
    createdAt,
    model: nullable(string)(raw.model),
    ...(provider !== undefined ? { provider } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(enabledCapabilities !== undefined ? { enabledCapabilities } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
    status: readReplyStatus(raw.status),
    ...(capabilityState !== undefined ? { capabilityState } : {}),
    ...(environmentContext !== undefined ? { environmentContext } : {}),
    ...(deferredToolsContext !== undefined ? { deferredToolsContext } : {}),
    ...(latestReminder !== undefined ? { latestReminder } : {}),
    blocks: list(readReplyBlock)(raw.blocks),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(stopDetails !== undefined ? { stopDetails } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(error !== undefined ? { error } : {}),
  }
  return message
}

const readCompactionTrigger: Read<ArchiveCompactionTrigger> = oneOf(
  'turnStart',
  'betweenRounds',
  'manual',
  'fit',
  'overflow'
)

const readCheckpoint: Read<ArchiveCompactionCheckpoint> = (value) => {
  const raw = record(value)
  const afterBlockIndex = optional(nonNegInt)(raw.afterBlockIndex)
  return {
    id: nonEmptyString(raw.id),
    anchorMessageId: nonEmptyString(raw.anchorMessageId),
    ...(afterBlockIndex !== undefined ? { afterBlockIndex } : {}),
    trigger: readCompactionTrigger(raw.trigger),
    createdAt: finiteNumber(raw.createdAt),
    renderedWireText: string(raw.renderedWireText),
    summary: string(raw.summary),
    keptMessagesCount: nonNegInt(raw.keptMessagesCount),
    droppedMessagesCount: nonNegInt(raw.droppedMessagesCount),
    droppedReasoning: boolean(raw.droppedReasoning),
    tokensBefore: nonNegInt(raw.tokensBefore),
    tokensAfter: nonNegInt(raw.tokensAfter),
  }
}

const validateBranchTree = (
  messages: readonly ArchiveMessage[],
  rootMessageId: string | null | undefined
): void => {
  const byId = new Map<string, ArchiveMessage>()
  for (const message of messages) {
    if (byId.has(message.id)) {
      fail('backupInvalidBranches')
    }
    byId.set(message.id, message)
  }

  if (messages.length === 0) {
    if (rootMessageId !== undefined && rootMessageId !== null) {
      fail('backupInvalidBranches')
    }
    return
  }

  // Linear legacy sessions omit `rootMessageId`; branched sessions declare it explicitly.
  if (rootMessageId !== undefined && rootMessageId !== null) {
    const root = byId.get(rootMessageId)
    if (!root || (root.parentId !== undefined && root.parentId !== null)) {
      fail('backupInvalidBranches')
    }
  }

  for (const message of messages) {
    if (message.parentId !== undefined && message.parentId !== null) {
      if (!byId.has(message.parentId)) {
        fail('backupInvalidBranches')
      }
    }
    if (message.selectedChildId !== undefined) {
      const child = byId.get(message.selectedChildId)
      if (!child || child.parentId !== message.id) {
        fail('backupInvalidBranches')
      }
    }
  }

  // Reject any cycle in `parentId` links.
  const state = new Map<string, 1 | 2>()
  for (const message of messages) {
    let cursor: ArchiveMessage | undefined = message
    const pathIds: string[] = []
    while (cursor) {
      const mark = state.get(cursor.id)
      if (mark === 2) {
        break
      }
      if (mark === 1) {
        fail('backupInvalidBranches')
      }
      state.set(cursor.id, 1)
      pathIds.push(cursor.id)
      cursor =
        cursor.parentId !== undefined && cursor.parentId !== null
          ? byId.get(cursor.parentId)
          : undefined
    }
    for (const id of pathIds) {
      state.set(id, 2)
    }
  }
}

export const readSnapshotSession = (value: unknown): ArchiveSession => {
  const raw = record(value)
  const id = sessionId(raw.id)
  const title = string(raw.title)
  const titleLocked = optional(boolean)(raw.titleLocked)
  const pinned = optional(boolean)(raw.pinned)
  const archived = optional(boolean)(raw.archived)
  const archivedAt = optional(finiteNumber)(raw.archivedAt)
  const createdAt = finiteNumber(raw.createdAt)
  const updatedAt = finiteNumber(raw.updatedAt)
  const messages = list(readMessage)(raw.messages)
  const rootMessageId =
    raw.rootMessageId === undefined ? undefined : nullable(nonEmptyString)(raw.rootMessageId)
  const checkpoints = optional(list(readCheckpoint))(raw.checkpoints)

  validateBranchTree(messages, rootMessageId)

  if (checkpoints) {
    const messageIds = new Set(messages.map((message) => message.id))
    for (const checkpoint of checkpoints) {
      if (!messageIds.has(checkpoint.anchorMessageId)) {
        fail('backupInvalidBranches')
      }
    }
  }

  return {
    id,
    title,
    ...(titleLocked !== undefined ? { titleLocked } : {}),
    ...(pinned && !archived ? { pinned: true } : {}),
    ...(archived ? { archived: true } : {}),
    ...(archived && archivedAt !== undefined ? { archivedAt } : {}),
    createdAt,
    updatedAt,
    messages,
    ...(rootMessageId !== undefined ? { rootMessageId } : {}),
    ...(checkpoints !== undefined && checkpoints.length > 0 ? { checkpoints } : {}),
  }
}

const isAllowedBlobPath = (path: string, knownSessions: ReadonlySet<string>): boolean => {
  if (!path || path.includes('\\') || path.includes('\0')) {
    return false
  }
  const parts = path.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    return false
  }
  if (path.startsWith(SNAPSHOT_BLOBS_DIR)) {
    return parts.length === 3
  }
  const match = /^chat_sessions\/([^/]+)_files\/[^/]+$/.exec(path)
  return match !== null && knownSessions.has(match[1] ?? '')
}

export const readSnapshotIndex = (value: unknown): SnapshotIndex => {
  const raw = record(value)
  const sessions = list(sessionId)(raw.sessions)
  const sessionSet = new Set(sessions)
  if (sessionSet.size !== sessions.length) {
    fail('backupIncomplete')
  }
  const seenIds = new Set<string>()
  const seenPaths = new Set<string>()
  const blobs = list((entry): SnapshotBlobEntry => {
    const item = record(entry)
    const id = nonEmptyString(item.id)
    const path = nonEmptyString(item.path).normalize('NFC')
    const mimeType = readMimeType(item.mimeType)
    const isImage = boolean(item.isImage)
    if (seenIds.has(id) || seenPaths.has(path) || !isAllowedBlobPath(path, sessionSet)) {
      fail('backupInvalidFiles')
    }
    seenIds.add(id)
    seenPaths.add(path)
    return { id, path, mimeType, isImage }
  })(raw.blobs)
  const customInstructions = optional((entry): SnapshotCustomInstructions => {
    const item = record(entry)
    return {
      text: string(item.text),
      enabled: boolean(item.enabled),
    }
  })(raw.customInstructions)
  return {
    sessions,
    blobs,
    ...(customInstructions !== undefined ? { customInstructions } : {}),
  }
}

/**
 * Produces a clean export copy of a session for `snapshot/sessions/{id}.json`:
 * keeps every persisted local field (branches, checkpoints, structured tool blocks, files,
 * sources, inline plots/screenshots, `capabilityState`, citations) while scrubbing remote
 * account-scoped file IDs (`serverId`, `serverProvider`, `imageFileIds`) and transient `progress`.
 */
export const sanitizeSessionForSnapshot = (session: BackupSession): BackupSession => ({
  id: session.id,
  title: session.title,
  ...(session.titleLocked !== undefined ? { titleLocked: session.titleLocked } : {}),
  ...(session.pinned && !session.archived ? { pinned: true } : {}),
  ...(session.archived ? { archived: true } : {}),
  ...(session.archived && session.archivedAt !== undefined
    ? { archivedAt: session.archivedAt }
    : {}),
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  ...(session.rootMessageId !== undefined ? { rootMessageId: session.rootMessageId } : {}),
  ...(session.checkpoints && session.checkpoints.length > 0
    ? { checkpoints: session.checkpoints }
    : {}),
  messages: session.messages.map((message): ArchiveMessage => {
    if (message.role === 'user') {
      return {
        id: message.id,
        ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
        ...(message.selectedChildId !== undefined
          ? { selectedChildId: message.selectedChildId }
          : {}),
        role: 'user',
        content: message.content,
        createdAt: message.createdAt,
        files: message.files.map((file) => ({
          id: file.id,
          serverId: null,
          name: file.name,
          size: file.size,
          isImage: file.isImage,
          mimeType: sanitizeMimeType(file.mimeType),
        })),
      }
    }
    return {
      id: message.id,
      ...(message.parentId !== undefined ? { parentId: message.parentId } : {}),
      ...(message.selectedChildId !== undefined
        ? { selectedChildId: message.selectedChildId }
        : {}),
      role: 'assistant',
      createdAt: message.createdAt,
      model: message.model,
      ...(message.provider !== undefined ? { provider: message.provider } : {}),
      ...(message.thinking !== undefined ? { thinking: message.thinking } : {}),
      ...(message.search !== undefined ? { search: message.search } : {}),
      ...(message.enabledCapabilities !== undefined
        ? { enabledCapabilities: message.enabledCapabilities }
        : {}),
      ...(message.prefix !== undefined ? { prefix: message.prefix } : {}),
      status: message.status,
      ...(message.capabilityState !== undefined
        ? { capabilityState: message.capabilityState }
        : {}),
      ...(message.environmentContext !== undefined
        ? { environmentContext: message.environmentContext }
        : {}),
      ...(message.deferredToolsContext !== undefined
        ? { deferredToolsContext: message.deferredToolsContext }
        : {}),
      ...(message.latestReminder !== undefined ? { latestReminder: message.latestReminder } : {}),
      ...(message.stopReason !== undefined ? { stopReason: message.stopReason } : {}),
      ...(message.stopDetails !== undefined ? { stopDetails: message.stopDetails } : {}),
      ...(message.usage !== undefined ? { usage: message.usage } : {}),
      ...(message.error !== undefined ? { error: message.error } : {}),
      blocks: message.blocks.map((block): ArchiveReplyBlock => {
        if (block.type !== 'tool_result') {
          return block
        }
        return {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          ...(block.capability !== undefined ? { capability: block.capability } : {}),
          content: block.content,
          status: block.status,
          ...(block.startedAt !== undefined ? { startedAt: block.startedAt } : {}),
          ...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}),
          ...(block.images !== undefined ? { images: block.images } : {}),
          ...(block.previewImages !== undefined ? { previewImages: block.previewImages } : {}),
          ...(block.frontStageNote !== undefined ? { frontStageNote: block.frontStageNote } : {}),
          ...(block.files !== undefined
            ? {
                files: block.files.map((file) => ({
                  ...file,
                  mimeType: sanitizeMimeType(file.mimeType),
                })),
              }
            : {}),
          ...(block.sources !== undefined ? { sources: block.sources } : {}),
          ...(block.searchResults !== undefined ? { searchResults: block.searchResults } : {}),
          ...(block.loadedTools !== undefined ? { loadedTools: block.loadedTools } : {}),
          ...(block.payload !== undefined ? { payload: block.payload } : {}),
        }
      }),
    }
  }),
})
