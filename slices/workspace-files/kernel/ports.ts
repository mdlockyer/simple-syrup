import { inferMimeType } from './fileKinds.js'
import { normalizeWorkspacePath } from './workspace.js'

export type WorkspaceDiskEntry = {
  readonly path: string
  readonly size: number
  readonly mimeType: string
  readonly modifiedMs?: number
}

/** Per-session `outputs/` filesystem port backed by `<app_data_dir>/sessions/<id>/outputs/`. */
export type SessionWorkspaceHost = {
  list(sessionId: string): Promise<readonly WorkspaceDiskEntry[]>
  read(
    sessionId: string,
    path: string,
    fallbackDirs?: readonly string[]
  ): Promise<Uint8Array | null>
  write(sessionId: string, path: string, bytes: Uint8Array): Promise<WorkspaceDiskEntry>
  deleteSession(sessionId?: string): Promise<void>
}

export type PreviewCaptureRequest = {
  readonly sessionId: string
  readonly entryPath: string
  readonly bytesBase64?: string
  readonly mimeType: string
  readonly width?: number
  readonly height?: number
  readonly scrollY?: number
  readonly waitMs?: number
  readonly maxWidth?: number
}

export type PreviewCaptureResult = {
  readonly dataUrl: string
  readonly width: number
  readonly height: number
  readonly pixelWidth?: number
  readonly pixelHeight?: number
  readonly scrollWidth?: number
  readonly scrollHeight?: number
  readonly consoleErrors: readonly string[]
}

/** Factory-scoped in-memory `SessionWorkspaceHost` used when no desktop filesystem port is injected. */
export const createMemorySessionWorkspace = (): SessionWorkspaceHost => {
  const bySession = new Map<string, Map<string, { bytes: Uint8Array; modifiedMs: number }>>()

  return {
    list: async (sessionId) => {
      const files = bySession.get(sessionId)
      if (!files) {
        return []
      }
      return [...files.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, entry]) => ({
          path,
          size: entry.bytes.byteLength,
          mimeType: inferMimeType(path),
          modifiedMs: entry.modifiedMs,
        }))
    },
    read: async (sessionId, rawPath) => {
      const path = normalizeWorkspacePath(rawPath)
      if (!path) {
        return null
      }
      const entry = bySession.get(sessionId)?.get(path)
      return entry ? new Uint8Array(entry.bytes) : null
    },
    write: async (sessionId, rawPath, bytes) => {
      const path = normalizeWorkspacePath(rawPath)
      if (!path) {
        throw new Error('path must be a non-empty relative file path')
      }
      let files = bySession.get(sessionId)
      if (!files) {
        files = new Map()
        bySession.set(sessionId, files)
      }
      const copy = new Uint8Array(bytes)
      const modifiedMs = Date.now()
      files.set(path, { bytes: copy, modifiedMs })
      return {
        path,
        size: copy.byteLength,
        mimeType: inferMimeType(path),
        modifiedMs,
      }
    },
    deleteSession: async (sessionId) => {
      if (sessionId) {
        bySession.delete(sessionId)
      } else {
        bySession.clear()
      }
    },
  }
}
