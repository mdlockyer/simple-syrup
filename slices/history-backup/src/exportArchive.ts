import {
  EXPORT_FORMAT_VERSION,
  type Manifest,
  type SessionIndexEntry,
  type SnapshotBlobEntry,
  type SnapshotIndex,
} from './format.js'
import {
  INDEX_PATH,
  MANIFEST_PATH,
  SNAPSHOT_INDEX_PATH,
  imagePath,
  sessionPath,
  snapshotBlobPath,
  snapshotSessionPath,
} from './paths.js'
import { sanitizeMimeType, sanitizeSessionForSnapshot } from './snapshotSchema.js'
import { toIndexEntry, toSessionFile, type ToSessionFileOptions } from './toArchive.js'
import type { BackupCustomInstructions, BackupSession } from './types.js'
import { writeArchive } from './zipWriter.js'

export type ExportArchiveOptions = ToSessionFileOptions & {
  readonly customInstructions?: BackupCustomInstructions | null
}

const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' })

const allocateUniquePath = (candidate: string, used: Set<string>): string => {
  const normalized = candidate.normalize('NFC')
  if (!used.has(normalized)) {
    used.add(normalized)
    return normalized
  }
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? normalized.slice(0, slash + 1) : ''
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  let n = 2
  while (true) {
    const next = `${dir}${stem}_${n}${ext}`.normalize('NFC')
    if (!used.has(next)) {
      used.add(next)
      return next
    }
    n += 1
  }
}

export const exportArchive = async (
  sessions: Iterable<BackupSession> | AsyncIterable<BackupSession>,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  options: ExportArchiveOptions = {}
): Promise<Blob> => {
  const manifest: Manifest = { export_format_version: EXPORT_FORMAT_VERSION }
  const v3SessionEntries: { name: string; blob: Blob }[] = []
  const snapshotSessionEntries: { name: string; blob: Blob }[] = []
  const imageEntries: { name: string; blob: Blob }[] = []
  const snapshotBlobEntries: { name: string; blob: Blob }[] = []
  const index: SessionIndexEntry[] = []
  const snapshotSessionIds: string[] = []
  const snapshotBlobs = new Map<string, SnapshotBlobEntry>()
  const usedPaths = new Set<string>([MANIFEST_PATH, INDEX_PATH, SNAPSHOT_INDEX_PATH])
  const blobCache = new Map<string, Blob | undefined>()

  const getBlob = async (id: string): Promise<Blob | undefined> => {
    if (!blobCache.has(id)) {
      blobCache.set(id, await loadBlob(id))
    }
    return blobCache.get(id)
  }

  for await (const session of sessions) {
    const userMimeById = new Map<string, string>()
    for (const message of session.messages) {
      if (message.role === 'user') {
        for (const file of message.files) {
          if (!userMimeById.has(file.id)) {
            userMimeById.set(file.id, sanitizeMimeType(file.mimeType))
          }
          await getBlob(file.id)
        }
      } else {
        for (const block of message.blocks) {
          if (block.type === 'tool_result' && block.files) {
            for (const file of block.files) {
              await getBlob(file.id)
            }
          }
        }
      }
    }

    const sessionImages = new Map<string, { blob: Blob; id: string }>()
    const data = toSessionFile(
      session,
      ({ id, name, isImage }) => {
        const blob = blobCache.get(id)
        if (!blob || !isImage) {
          return null
        }
        const path = imagePath(session.id, id, name)
        if (usedPaths.has(path)) {
          // Duplicate image reference inside the same session reuses the already written entry.
          return sessionImages.has(path) ? path : null
        }
        usedPaths.add(path)
        sessionImages.set(path, { blob, id })
        if (!snapshotBlobs.has(id)) {
          snapshotBlobs.set(id, {
            id,
            path,
            mimeType: userMimeById.get(id) || sanitizeMimeType(blob.type),
            isImage: true,
          })
        }
        return path
      },
      options
    )

    const v3Path = sessionPath(session.id)
    usedPaths.add(v3Path)
    v3SessionEntries.push({ name: v3Path, blob: json(data) })
    index.push(toIndexEntry(data))

    const snapPath = snapshotSessionPath(session.id)
    usedPaths.add(snapPath)
    snapshotSessionEntries.push({
      name: snapPath,
      blob: json(sanitizeSessionForSnapshot(session)),
    })
    snapshotSessionIds.push(session.id)

    for (const [path, { blob }] of sessionImages) {
      imageEntries.push({ name: path, blob })
    }

    // Collect non-image user uploads and all tool-delivered file blobs without duplicating images.
    for (const message of session.messages) {
      if (message.role === 'user') {
        for (const file of message.files) {
          if (snapshotBlobs.has(file.id)) {
            continue
          }
          const blob = blobCache.get(file.id)
          if (!blob) {
            continue
          }
          const path = allocateUniquePath(snapshotBlobPath(file.id, file.name), usedPaths)
          snapshotBlobs.set(file.id, {
            id: file.id,
            path,
            mimeType: sanitizeMimeType(file.mimeType) || sanitizeMimeType(blob.type),
            isImage: file.isImage,
          })
          snapshotBlobEntries.push({ name: path, blob })
        }
      } else {
        for (const block of message.blocks) {
          if (block.type !== 'tool_result' || !block.files) {
            continue
          }
          for (const file of block.files) {
            if (snapshotBlobs.has(file.id)) {
              continue
            }
            const blob = blobCache.get(file.id)
            if (!blob) {
              continue
            }
            const mimeType = sanitizeMimeType(file.mimeType) || sanitizeMimeType(blob.type)
            const path = allocateUniquePath(snapshotBlobPath(file.id, file.name), usedPaths)
            snapshotBlobs.set(file.id, {
              id: file.id,
              path,
              mimeType,
              isImage: mimeType.startsWith('image/'),
            })
            snapshotBlobEntries.push({ name: path, blob })
          }
        }
      }
    }
  }

  const snapshotIndex: SnapshotIndex = {
    sessions: snapshotSessionIds,
    blobs: [...snapshotBlobs.values()],
    ...(options.customInstructions ? { customInstructions: options.customInstructions } : {}),
  }

  // Order puts `snapshot/index.json` ahead of all binary blob entries so v4 streaming import
  // knows every expected blob path and MIME type before reading a single binary entry.
  return writeArchive([
    { name: MANIFEST_PATH, blob: json(manifest) },
    ...v3SessionEntries,
    { name: INDEX_PATH, blob: json(index) },
    ...snapshotSessionEntries,
    { name: SNAPSHOT_INDEX_PATH, blob: json(snapshotIndex) },
    ...imageEntries,
    ...snapshotBlobEntries,
  ])
}
