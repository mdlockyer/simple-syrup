import type { BlobEntry } from '@deepseek-chat/spine/ports'
import { BackupError, fail } from './errors.js'
import {
  EXPORT_FORMAT_VERSION,
  LEGACY_EXPORT_FORMAT_VERSION,
  type SessionIndexEntry,
  type SnapshotBlobEntry,
  type SnapshotIndex,
  type SupportedExportFormatVersion,
} from './format.js'
import {
  INDEX_PATH,
  MANIFEST_PATH,
  SNAPSHOT_BLOBS_DIR,
  SNAPSHOT_INDEX_PATH,
  USER_PATH,
  parseSessionPath,
  parseSnapshotSessionPath,
  sessionFilesDir,
} from './paths.js'
import { checkManifest, readSessionFile, readSessionIndex } from './schema.js'
import { readSnapshotIndex, readSnapshotSession } from './snapshotSchema.js'
import { toLocalSession } from './toLocal.js'
import type { BackupCustomInstructions, BackupSession } from './types.js'
import {
  ArchiveError,
  isZipFile,
  readArchive,
  readEntry,
  skipEntry,
  type ArchiveEntry,
} from './zipReader.js'

const imageType = (bytes: Uint8Array): string => {
  const startsWith = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte)
  const header = new TextDecoder('ascii').decode(bytes.subarray(0, 12))
  if (startsWith(0xff, 0xd8, 0xff)) {
    return 'image/jpeg'
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return 'image/png'
  }
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) {
    return 'image/gif'
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (startsWith(0x42, 0x4d)) {
    return 'image/bmp'
  }
  if (startsWith(0x49, 0x49, 0x2a, 0) || startsWith(0x4d, 0x4d, 0, 0x2a)) {
    return 'image/tiff'
  }
  if (header.slice(4, 8) === 'ftyp' && ['avif', 'avis'].includes(header.slice(8, 12))) {
    return 'image/avif'
  }
  return ''
}

const MAX_JSON_ENTRY_BYTES = 64 * 1024 * 1024

const readJson = async (entry: ArchiveEntry): Promise<unknown> => {
  if (entry.size > MAX_JSON_ENTRY_BYTES) {
    fail('backupIncomplete')
  }
  const text = await (await readEntry(entry)).text()
  try {
    return JSON.parse(text)
  } catch {
    return fail('backupInvalidJson')
  }
}

export const checkArchiveFormat = async (file: File): Promise<SupportedExportFormatVersion> => {
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  try {
    for await (const entry of readArchive(file)) {
      if (entry.path !== MANIFEST_PATH) {
        fail('backupUnrecognized')
      }
      return checkManifest(await readJson(entry))
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
  return fail('backupUnrecognized')
}

export const importArchive = async (
  file: File
): Promise<{
  readonly sessions: BackupSession[]
  readonly blobs: BlobEntry[]
  readonly customInstructions?: BackupCustomInstructions
}> => {
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  let version: SupportedExportFormatVersion | null = null

  // Shared state
  const imported = new Set<string>()
  const sessions: BackupSession[] = []
  const blobs: BlobEntry[] = []
  const storedTypes = new Map<string, string>()

  // v3 state
  const images = new Map<string, string>()
  let index: SessionIndexEntry[] | undefined
  let currentSessionId: string | undefined

  // v4 state
  let snapshotIndex: SnapshotIndex | undefined
  const expectedBlobsByPath = new Map<string, SnapshotBlobEntry>()
  const loadedBlobIds = new Set<string>()

  const saveV3Image = async (entry: ArchiveEntry, id: string) => {
    if (storedTypes.has(id)) {
      await skipEntry(entry)
      return
    }
    const data = await readEntry(entry)
    const type = imageType(new Uint8Array(await data.slice(0, 16).arrayBuffer()))
    blobs.push({ id, blob: new Blob([data], { type }) })
    storedTypes.set(id, type)
  }

  const saveV4Blob = async (entry: ArchiveEntry, meta: SnapshotBlobEntry) => {
    if (loadedBlobIds.has(meta.id)) {
      await skipEntry(entry)
      return
    }
    const data = await readEntry(entry)
    const sniffed = meta.isImage
      ? imageType(new Uint8Array(await data.slice(0, 16).arrayBuffer()))
      : ''
    const type = sniffed || meta.mimeType
    blobs.push({ id: meta.id, blob: new Blob([data], { type }) })
    storedTypes.set(meta.id, type)
    loadedBlobIds.add(meta.id)
  }

  try {
    for await (const entry of readArchive(file)) {
      const { path } = entry
      if (version === null) {
        if (path !== MANIFEST_PATH) {
          fail('backupUnrecognized')
        }
        version = checkManifest(await readJson(entry))
        continue
      }

      if (version === LEGACY_EXPORT_FORMAT_VERSION) {
        const sessionId = parseSessionPath(path)
        if (path === USER_PATH && !index && imported.size === 0) {
          await skipEntry(entry)
        } else if (sessionId !== null && !index) {
          const local = toLocalSession(readSessionFile(await readJson(entry)))
          if (local.session.id !== sessionId || imported.has(sessionId)) {
            fail('backupIncomplete')
          }
          imported.add(sessionId)
          currentSessionId = sessionId
          for (const [imgPath, id] of local.images) {
            images.set(imgPath, id)
          }
          sessions.push(local.session)
        } else if (path === INDEX_PATH && !index) {
          index = readSessionIndex(await readJson(entry))
        } else if (
          index
            ? imported.has(/^chat_sessions\/([^/]+)_files\//.exec(path)?.[1] ?? '')
            : currentSessionId && path.startsWith(sessionFilesDir(currentSessionId))
        ) {
          const id = images.get(path)
          await (id === undefined ? skipEntry(entry) : saveV3Image(entry, id))
        } else {
          fail('backupIncomplete')
        }
        continue
      }

      if (version === EXPORT_FORMAT_VERSION) {
        const v3SessionId = parseSessionPath(path)
        const snapSessionId = parseSnapshotSessionPath(path)
        if (path === USER_PATH && !snapshotIndex) {
          await skipEntry(entry)
        } else if (v3SessionId !== null && !snapshotIndex) {
          await skipEntry(entry)
        } else if (path === INDEX_PATH && !snapshotIndex) {
          await skipEntry(entry)
        } else if (snapSessionId !== null && !snapshotIndex) {
          const session = readSnapshotSession(await readJson(entry))
          if (session.id !== snapSessionId || imported.has(snapSessionId)) {
            fail('backupIncomplete')
          }
          imported.add(snapSessionId)
          sessions.push(session)
        } else if (path === SNAPSHOT_INDEX_PATH && !snapshotIndex) {
          snapshotIndex = readSnapshotIndex(await readJson(entry))
          for (const blobEntry of snapshotIndex.blobs) {
            expectedBlobsByPath.set(blobEntry.path, blobEntry)
          }
        } else if (
          snapshotIndex &&
          (path.startsWith(SNAPSHOT_BLOBS_DIR) ||
            imported.has(/^chat_sessions\/([^/]+)_files\//.exec(path)?.[1] ?? ''))
        ) {
          const meta = expectedBlobsByPath.get(path)
          await (meta === undefined ? skipEntry(entry) : saveV4Blob(entry, meta))
        } else {
          fail('backupIncomplete')
        }
      }
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }

  if (version === null) {
    fail('backupUnrecognized')
  }

  if (version === LEGACY_EXPORT_FORMAT_VERSION) {
    const listed = new Set(index?.map((entry) => entry.id))
    if (
      !index ||
      listed.size !== index.length ||
      listed.size !== imported.size ||
      [...imported].some((id) => !listed.has(id))
    ) {
      fail('backupIncomplete')
    }
    for (const session of sessions) {
      for (const message of session.messages) {
        if (message.role !== 'user') {
          continue
        }
        for (const attachment of message.files) {
          attachment.mimeType = storedTypes.get(attachment.id) ?? ''
        }
      }
    }
    return { sessions, blobs }
  }

  if (!snapshotIndex) {
    return fail('backupIncomplete')
  }
  const listed = new Set(snapshotIndex.sessions)
  if (
    listed.size !== snapshotIndex.sessions.length ||
    listed.size !== imported.size ||
    [...imported].some((id) => !listed.has(id))
  ) {
    fail('backupIncomplete')
  }
  if (loadedBlobIds.size !== snapshotIndex.blobs.length) {
    fail('backupIncomplete')
  }
  for (const session of sessions) {
    for (const message of session.messages) {
      if (message.role === 'user') {
        for (const attachment of message.files) {
          const restoredType = storedTypes.get(attachment.id)
          if (restoredType) {
            attachment.mimeType = restoredType
          }
        }
      } else {
        for (const block of message.blocks) {
          if (block.type !== 'tool_result' || !block.files) {
            continue
          }
          block.files = block.files.map((file) => {
            const restoredType = storedTypes.get(file.id)
            return restoredType ? { ...file, mimeType: restoredType } : file
          })
        }
      }
    }
  }
  return {
    sessions,
    blobs,
    ...(snapshotIndex.customInstructions !== undefined
      ? { customInstructions: snapshotIndex.customInstructions }
      : {}),
  }
}
