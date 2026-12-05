/** ZIP entry names for v4 archives (`manifest.json` -> `snapshot/sessions/*` -> `snapshot/index.json` -> `snapshot/blobs/*`). */

export const MANIFEST_PATH = 'manifest.json'
export const SNAPSHOT_INDEX_PATH = 'snapshot/index.json'
export const SNAPSHOT_BLOBS_DIR = 'snapshot/blobs/'

/** Legacy dual-layer v4 entry paths skipped gracefully when importing older Simple Syrup v4 ZIPs. */
export const LEGACY_USER_PATH = 'user.json'
export const LEGACY_INDEX_PATH = 'chat_session_index.json'

export const parseLegacySessionPath = (path: string): string | null =>
  /^chat_sessions\/([^/]+)\.json$/.exec(path)?.[1] ?? null

export const parseLegacySessionFileOwner = (path: string): string | null =>
  /^chat_sessions\/([^/]+)_files\//.exec(path)?.[1] ?? null

/** Lossless snapshot session JSON path (`snapshot/sessions/{sessionId}.json`). */
export const snapshotSessionPath = (sessionId: string) => `snapshot/sessions/${sessionId}.json`

/** Returns the session ID for a snapshot session JSON path, or `null` for any other entry. */
export const parseSnapshotSessionPath = (path: string): string | null =>
  /^snapshot\/sessions\/([^/]+)\.json$/.exec(path)?.[1] ?? null

const safeName = (name: string) => {
  const result = name.replace(/[/\\]/g, '_')
  return result === '' || result === '.' || result === '..' ? 'unnamed' : result
}

/** `snapshot/blobs/{blob_id}_{file_name}`, NFC-normalized to match the ZIP reader/writer. */
export const snapshotBlobPath = (blobId: string, fileName: string) =>
  `${SNAPSHOT_BLOBS_DIR}${safeName(blobId)}_${safeName(fileName)}`.normalize('NFC')
