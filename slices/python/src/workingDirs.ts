import type { KeyValueStore } from '@simple-syrup/spine/ports'

export const PYTHON_HOST_CWD_KEY = 'simple-syrup:python-host-cwd'
export const PYTHON_REMEMBER_LAST_CWD_KEY = 'simple-syrup:python-remember-last-cwd'
export const PYTHON_RECENT_CWDS_KEY = 'simple-syrup:python-recent-cwds'
export const PYTHON_SESSION_CWDS_KEY = 'simple-syrup:python-session-cwds'
export const PYTHON_LAST_CWD_KEY = 'simple-syrup:python-last-cwd'

const MAX_RECENT_DIRS = 20

/** Trims whitespace and strips redundant trailing slashes (preserving `/` and `C:\`). */
export const normalizeDirPath = (raw: string): string => {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  if (/^[/\\]+$/.test(trimmed)) {
    return trimmed[0] ?? '/'
  }
  if (/^[a-zA-Z]:[/\\]+$/.test(trimmed)) {
    return trimmed.slice(0, 3)
  }
  return trimmed.replace(/[/\\]+$/, '')
}

/** Short display label for a path (`null` for the empty Home sentinel). */
export const folderNameOf = (dir: string): string | null => {
  const normalized = normalizeDirPath(dir)
  if (!normalized) {
    return null
  }
  if (normalized === '/' || normalized === '\\' || /^[a-zA-Z]:[/\\]?$/.test(normalized)) {
    return normalized
  }
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  return parts.at(-1) ?? normalized
}

/** Abbreviates `/Users/<name>/...` and `/home/<name>/...` to `~/...` for menu descriptions. */
export const compactPathOf = (dir: string): string => {
  const normalized = normalizeDirPath(dir)
  if (!normalized) {
    return '~'
  }
  const homeMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(normalized)
  if (homeMatch) {
    return homeMatch[1] ? `~${homeMatch[1]}` : '~'
  }
  return normalized
}

/** Compact parent path shown under a folder's basename (null for root or Home). */
export const parentPathOf = (dir: string): string | null => {
  const normalized = normalizeDirPath(dir)
  if (
    !normalized ||
    normalized === '/' ||
    normalized === '\\' ||
    /^[a-zA-Z]:[/\\]?$/.test(normalized)
  ) {
    return null
  }
  const sepIndex = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (sepIndex < 0) {
    return null
  }
  if (sepIndex === 0) {
    return normalized[0] ?? '/'
  }
  const parent = normalized.slice(0, sepIndex)
  if (/^[a-zA-Z]:$/.test(parent)) {
    return `${parent}${normalized[sepIndex] ?? '\\'}`
  }
  return compactPathOf(parent)
}

const parseRecentDirs = (raw: string | null): string[] => {
  if (!raw) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') {
        continue
      }
      const normalized = normalizeDirPath(item)
      if (!normalized || seen.has(normalized)) {
        continue
      }
      seen.add(normalized)
      result.push(normalized)
      if (result.length >= MAX_RECENT_DIRS) {
        break
      }
    }
    return result
  } catch {
    return []
  }
}

const parseSessionDirs = (raw: string | null): Map<string, string> => {
  const map = new Map<string, string>()
  if (!raw) {
    return map
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return map
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        map.set(key, normalizeDirPath(value))
      }
    }
  } catch {
    return map
  }
  return map
}

const parseLastDir = (raw: string | null): string | null => {
  if (raw === null) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { dir?: unknown }).dir === 'string'
    ) {
      return normalizeDirPath((parsed as { dir: string }).dir)
    }
  } catch {
    // Ignore corrupt values; treat as unset.
  }
  return null
}

export type WorkingDirStore = {
  readonly getDefaultDir: () => string
  readonly setDefaultDir: (dir: string) => void
  readonly getRememberLastDir: () => boolean
  readonly setRememberLastDir: (next: boolean) => void
  readonly getActiveSessionId: () => string | null
  readonly getWorkingDir: (sessionId: string | null) => string
  readonly setWorkingDir: (sessionId: string | null, dir: string) => void
  readonly getRecentDirs: (sessionId: string | null) => readonly string[]
  readonly removeRecentDir: (dir: string) => void
  readonly onActiveSessionChanged: (nextSessionId: string | null) => void
  readonly onSessionCreated: (sessionId: string, isSandboxed: boolean) => void
  readonly onSessionDeleted: (sessionId: string) => void
  readonly onHistoryReplaced: () => void
}

export const createWorkingDirStore = (deps: {
  readonly store: KeyValueStore
  readonly onChange: () => void
  readonly onSessionDirChanged?: (sessionId: string) => void
}): WorkingDirStore => {
  const { store, onChange, onSessionDirChanged } = deps

  let defaultDir = normalizeDirPath(store.get(PYTHON_HOST_CWD_KEY) ?? '')
  let rememberLastDir = store.get(PYTHON_REMEMBER_LAST_CWD_KEY) === 'true'
  let recentDirs = parseRecentDirs(store.get(PYTHON_RECENT_CWDS_KEY))
  const sessionDirs = parseSessionDirs(store.get(PYTHON_SESSION_CWDS_KEY))
  let lastUsedDir = parseLastDir(store.get(PYTHON_LAST_CWD_KEY))

  let activeSessionId: string | null | undefined = undefined
  let draftDir: string | null = null
  let draftExplicit = false

  const persistRecentDirs = () => {
    store.set(PYTHON_RECENT_CWDS_KEY, recentDirs.length > 0 ? JSON.stringify(recentDirs) : null)
  }

  const persistSessionDirs = () => {
    if (sessionDirs.size === 0) {
      store.set(PYTHON_SESSION_CWDS_KEY, null)
      return
    }
    const obj: Record<string, string> = {}
    for (const [id, dir] of sessionDirs) {
      obj[id] = dir
    }
    store.set(PYTHON_SESSION_CWDS_KEY, JSON.stringify(obj))
  }

  const recordLastUsed = (dir: string) => {
    if (lastUsedDir === dir) {
      return
    }
    lastUsedDir = dir
    store.set(PYTHON_LAST_CWD_KEY, JSON.stringify({ dir }))
  }

  const touchRecentDir = (dir: string) => {
    if (!dir) {
      return
    }
    const next = [dir, ...recentDirs.filter((item) => item !== dir)].slice(0, MAX_RECENT_DIRS)
    const unchanged =
      next.length === recentDirs.length && next.every((item, idx) => item === recentDirs[idx])
    if (unchanged) {
      return
    }
    recentDirs = next
    persistRecentDirs()
  }

  const getInitialNewChatDir = (): string =>
    rememberLastDir && lastUsedDir !== null ? lastUsedDir : defaultDir

  const getWorkingDir = (sessionId: string | null): string => {
    if (sessionId === null) {
      return draftDir !== null ? draftDir : getInitialNewChatDir()
    }
    return sessionDirs.get(sessionId) ?? defaultDir
  }

  const setDefaultDir = (raw: string) => {
    const dir = normalizeDirPath(raw)
    if (defaultDir === dir) {
      return
    }
    defaultDir = dir
    store.set(PYTHON_HOST_CWD_KEY, dir || null)
    touchRecentDir(dir)
    onChange()
  }

  const setRememberLastDir = (next: boolean) => {
    if (rememberLastDir === next) {
      return
    }
    rememberLastDir = next
    store.set(PYTHON_REMEMBER_LAST_CWD_KEY, String(next))
    if (!draftExplicit) {
      draftDir = null
    }
    onChange()
  }

  const setWorkingDir = (sessionId: string | null, raw: string) => {
    const dir = normalizeDirPath(raw)
    const previous = getWorkingDir(sessionId)
    recordLastUsed(dir)
    touchRecentDir(dir)
    if (sessionId === null) {
      draftDir = dir
      draftExplicit = true
      onChange()
      return
    }
    sessionDirs.set(sessionId, dir)
    persistSessionDirs()
    if (previous !== dir) {
      onSessionDirChanged?.(sessionId)
    }
    onChange()
  }

  const getRecentDirs = (sessionId: string | null): readonly string[] => {
    const current = getWorkingDir(sessionId)
    const result: string[] = []
    const seen = new Set<string>()
    const add = (dir: string) => {
      if (!dir || seen.has(dir)) {
        return
      }
      seen.add(dir)
      result.push(dir)
    }
    for (const dir of recentDirs) {
      add(dir)
    }
    add(current)
    add(defaultDir)
    return result
  }

  const removeRecentDir = (raw: string) => {
    const dir = normalizeDirPath(raw)
    if (!dir) {
      return
    }
    const next = recentDirs.filter((item) => item !== dir)
    if (next.length === recentDirs.length) {
      return
    }
    recentDirs = next
    persistRecentDirs()
    onChange()
  }

  const onActiveSessionChanged = (nextSessionId: string | null) => {
    const prev = activeSessionId
    if (prev === nextSessionId) {
      return
    }
    if (nextSessionId === null) {
      if (prev !== undefined && prev !== null) {
        recordLastUsed(getWorkingDir(prev))
      }
      draftDir = null
      draftExplicit = false
      activeSessionId = null
      onChange()
      return
    }
    activeSessionId = nextSessionId
    recordLastUsed(getWorkingDir(nextSessionId))
    onChange()
  }

  const onSessionCreated = (sessionId: string, isSandboxed: boolean) => {
    const resolved = getWorkingDir(null)
    if (!isSandboxed || draftExplicit) {
      sessionDirs.set(sessionId, resolved)
      persistSessionDirs()
      recordLastUsed(resolved)
      touchRecentDir(resolved)
    }
    draftDir = null
    draftExplicit = false
    onChange()
  }

  const onSessionDeleted = (sessionId: string) => {
    if (activeSessionId === sessionId) {
      activeSessionId = null
    }
    if (sessionDirs.delete(sessionId)) {
      persistSessionDirs()
      onChange()
    }
  }

  const onHistoryReplaced = () => {
    activeSessionId = null
    if (sessionDirs.size > 0) {
      sessionDirs.clear()
      persistSessionDirs()
      onChange()
    }
  }

  return {
    getDefaultDir: () => defaultDir,
    setDefaultDir,
    getRememberLastDir: () => rememberLastDir,
    setRememberLastDir,
    getActiveSessionId: () => activeSessionId ?? null,
    getWorkingDir,
    setWorkingDir,
    getRecentDirs,
    removeRecentDir,
    onActiveSessionChanged,
    onSessionCreated,
    onSessionDeleted,
    onHistoryReplaced,
  }
}
