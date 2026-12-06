import type { KeyValueStore } from '@simple-syrup/spine/ports'

export const PYTHON_HOST_CWD_KEY = 'simple-syrup:python-host-cwd'
export const PYTHON_REMEMBER_LAST_CWD_KEY = 'simple-syrup:python-remember-last-cwd'
export const PYTHON_RECENT_CWDS_KEY = 'simple-syrup:python-recent-cwds'
export const PYTHON_SESSION_CWDS_KEY = 'simple-syrup:python-session-cwds'
export const PYTHON_LAST_CWD_KEY = 'simple-syrup:python-last-cwd'

const MAX_RECENT_DIRS = 20

export type ProjectSummary = {
  readonly id: string
  readonly name: string
  readonly dirs: readonly string[]
}

export type ProjectsPort = {
  readonly list: () => readonly ProjectSummary[]
  readonly get: (id: string) => ProjectSummary | undefined
  readonly subscribe: (listener: () => void) => () => void
}

export type WorkspaceTarget =
  | { readonly kind: 'dir'; readonly dir: string }
  | { readonly kind: 'project'; readonly projectId: string; readonly fallbackDir: string }

export type ResolvedWorkspace =
  | {
      readonly kind: 'dir'
      /** Primary host working directory (`''` = Home). */
      readonly dir: string
      readonly dirs: readonly string[]
    }
  | {
      readonly kind: 'project'
      readonly projectId: string
      readonly projectName: string
      /** Primary host working directory (`dirs[0]`). */
      readonly dir: string
      readonly dirs: readonly string[]
    }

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

const sameWorkspaceDirs = (a: ResolvedWorkspace, b: ResolvedWorkspace): boolean =>
  a.dir === b.dir &&
  a.dirs.length === b.dirs.length &&
  a.dirs.every((dir, idx) => dir === b.dirs[idx])

const sameTarget = (a: WorkspaceTarget | null, b: WorkspaceTarget | null): boolean => {
  if (a === b) {
    return true
  }
  if (!a || !b || a.kind !== b.kind) {
    return false
  }
  if (a.kind === 'dir' && b.kind === 'dir') {
    return a.dir === b.dir
  }
  if (a.kind === 'project' && b.kind === 'project') {
    return a.projectId === b.projectId && a.fallbackDir === b.fallbackDir
  }
  return false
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

const parseTargetValue = (value: unknown): WorkspaceTarget | null => {
  if (typeof value === 'string') {
    return { kind: 'dir', dir: normalizeDirPath(value) }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { projectId?: unknown; fallbackDir?: unknown; dir?: unknown }
    if (typeof obj.projectId === 'string' && obj.projectId.trim()) {
      return {
        kind: 'project',
        projectId: obj.projectId,
        fallbackDir: typeof obj.fallbackDir === 'string' ? normalizeDirPath(obj.fallbackDir) : '',
      }
    }
    if (typeof obj.dir === 'string') {
      return { kind: 'dir', dir: normalizeDirPath(obj.dir) }
    }
  }
  return null
}

const serializeTargetValue = (
  target: WorkspaceTarget
): string | { readonly projectId: string; readonly fallbackDir: string } =>
  target.kind === 'dir'
    ? target.dir
    : { projectId: target.projectId, fallbackDir: target.fallbackDir }

const parseSessionTargets = (raw: string | null): Map<string, WorkspaceTarget> => {
  const map = new Map<string, WorkspaceTarget>()
  if (!raw) {
    return map
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return map
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const target = parseTargetValue(value)
      if (target) {
        map.set(key, target)
      }
    }
  } catch {
    return map
  }
  return map
}

const parseLastTarget = (raw: string | null): WorkspaceTarget | null => {
  if (raw === null) {
    return null
  }
  try {
    return parseTargetValue(JSON.parse(raw))
  } catch {
    return null
  }
}

export type WorkingDirStore = {
  readonly getDefaultDir: () => string
  readonly setDefaultDir: (dir: string) => void
  readonly getRememberLastDir: () => boolean
  readonly setRememberLastDir: (next: boolean) => void
  readonly getActiveSessionId: () => string | null
  readonly getProjects: () => readonly ProjectSummary[]
  readonly getWorkspace: (sessionId: string | null) => ResolvedWorkspace
  readonly getWorkingDir: (sessionId: string | null) => string
  readonly setWorkingDir: (sessionId: string | null, dir: string) => void
  readonly setProject: (sessionId: string | null, projectId: string) => void
  readonly getRecentDirs: (sessionId: string | null) => readonly string[]
  readonly removeRecentDir: (dir: string) => void
  readonly onActiveSessionChanged: (nextSessionId: string | null) => void
  readonly onSessionCreated: (sessionId: string, isSandboxed: boolean) => void
  readonly onSessionDeleted: (sessionId: string) => void
  readonly onHistoryReplaced: () => void
  readonly dispose: () => void
}

export const createWorkingDirStore = (deps: {
  readonly store: KeyValueStore
  readonly projects?: ProjectsPort
  readonly onChange: () => void
  readonly onSessionDirChanged?: (sessionId: string) => void
}): WorkingDirStore => {
  const { store, projects, onChange, onSessionDirChanged } = deps

  let defaultDir = normalizeDirPath(store.get(PYTHON_HOST_CWD_KEY) ?? '')
  let rememberLastDir = store.get(PYTHON_REMEMBER_LAST_CWD_KEY) === 'true'
  let recentDirs = parseRecentDirs(store.get(PYTHON_RECENT_CWDS_KEY))
  const sessionTargets = parseSessionTargets(store.get(PYTHON_SESSION_CWDS_KEY))
  let lastUsedTarget = parseLastTarget(store.get(PYTHON_LAST_CWD_KEY))

  let activeSessionId: string | null | undefined = undefined
  let draftTarget: WorkspaceTarget | null = null
  let draftExplicit = false

  const resolveTarget = (target: WorkspaceTarget): ResolvedWorkspace => {
    if (target.kind === 'project') {
      const project = projects?.get(target.projectId)
      const normalizedDirs = (project?.dirs ?? [])
        .map(normalizeDirPath)
        .filter((dir) => dir.length > 0)
      const primary = normalizedDirs[0]
      if (project && primary) {
        return {
          kind: 'project',
          projectId: project.id,
          projectName: project.name,
          dir: primary,
          dirs: normalizedDirs,
        }
      }
      return {
        kind: 'dir',
        dir: target.fallbackDir,
        dirs: target.fallbackDir ? [target.fallbackDir] : [],
      }
    }
    return {
      kind: 'dir',
      dir: target.dir,
      dirs: target.dir ? [target.dir] : [],
    }
  }

  /** Tracks last resolved dirs per bound session so editing a project triggers worker respawn. */
  const resolvedBySession = new Map<string, ResolvedWorkspace>()
  for (const [sid, target] of sessionTargets) {
    resolvedBySession.set(sid, resolveTarget(target))
  }

  const persistRecentDirs = () => {
    store.set(PYTHON_RECENT_CWDS_KEY, recentDirs.length > 0 ? JSON.stringify(recentDirs) : null)
  }

  const persistSessionTargets = () => {
    if (sessionTargets.size === 0) {
      store.set(PYTHON_SESSION_CWDS_KEY, null)
      return
    }
    const obj: Record<
      string,
      string | { readonly projectId: string; readonly fallbackDir: string }
    > = {}
    for (const [id, target] of sessionTargets) {
      obj[id] = serializeTargetValue(target)
    }
    store.set(PYTHON_SESSION_CWDS_KEY, JSON.stringify(obj))
  }

  const recordLastUsed = (target: WorkspaceTarget) => {
    if (sameTarget(lastUsedTarget, target)) {
      return
    }
    lastUsedTarget = target
    const payload =
      target.kind === 'dir'
        ? { dir: target.dir }
        : { projectId: target.projectId, fallbackDir: target.fallbackDir }
    store.set(PYTHON_LAST_CWD_KEY, JSON.stringify(payload))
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

  const getInitialNewChatTarget = (): WorkspaceTarget =>
    rememberLastDir && lastUsedTarget !== null ? lastUsedTarget : { kind: 'dir', dir: defaultDir }

  const getTarget = (sessionId: string | null): WorkspaceTarget => {
    if (sessionId === null) {
      return draftTarget !== null ? draftTarget : getInitialNewChatTarget()
    }
    return sessionTargets.get(sessionId) ?? { kind: 'dir', dir: defaultDir }
  }

  const getWorkspace = (sessionId: string | null): ResolvedWorkspace =>
    resolveTarget(getTarget(sessionId))

  const getWorkingDir = (sessionId: string | null): string => getWorkspace(sessionId).dir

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
      draftTarget = null
    }
    onChange()
  }

  const setWorkingDir = (sessionId: string | null, raw: string) => {
    const dir = normalizeDirPath(raw)
    const previous = getWorkspace(sessionId)
    const nextTarget: WorkspaceTarget = { kind: 'dir', dir }
    recordLastUsed(nextTarget)
    touchRecentDir(dir)
    if (sessionId === null) {
      draftTarget = nextTarget
      draftExplicit = true
      onChange()
      return
    }
    sessionTargets.set(sessionId, nextTarget)
    const nextResolved = resolveTarget(nextTarget)
    resolvedBySession.set(sessionId, nextResolved)
    persistSessionTargets()
    if (!sameWorkspaceDirs(previous, nextResolved)) {
      onSessionDirChanged?.(sessionId)
    }
    onChange()
  }

  const setProject = (sessionId: string | null, projectId: string) => {
    const project = projects?.get(projectId)
    const primary = project?.dirs[0] ? normalizeDirPath(project.dirs[0]) : ''
    if (!project || !primary) {
      return
    }
    const previous = getWorkspace(sessionId)
    const nextTarget: WorkspaceTarget = {
      kind: 'project',
      projectId: project.id,
      fallbackDir: primary,
    }
    recordLastUsed(nextTarget)
    if (sessionId === null) {
      draftTarget = nextTarget
      draftExplicit = true
      onChange()
      return
    }
    sessionTargets.set(sessionId, nextTarget)
    const nextResolved = resolveTarget(nextTarget)
    resolvedBySession.set(sessionId, nextResolved)
    persistSessionTargets()
    if (!sameWorkspaceDirs(previous, nextResolved)) {
      onSessionDirChanged?.(sessionId)
    }
    onChange()
  }

  const getRecentDirs = (sessionId: string | null): readonly string[] => {
    const current = getWorkspace(sessionId)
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
    if (current.kind === 'dir') {
      add(current.dir)
    }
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
        recordLastUsed(getTarget(prev))
      }
      draftTarget = null
      draftExplicit = false
      activeSessionId = null
      onChange()
      return
    }
    activeSessionId = nextSessionId
    recordLastUsed(getTarget(nextSessionId))
    onChange()
  }

  const onSessionCreated = (sessionId: string, isSandboxed: boolean) => {
    const target = getTarget(null)
    if (!isSandboxed || draftExplicit) {
      sessionTargets.set(sessionId, target)
      resolvedBySession.set(sessionId, resolveTarget(target))
      persistSessionTargets()
      recordLastUsed(target)
      if (target.kind === 'dir') {
        touchRecentDir(target.dir)
      }
    }
    draftTarget = null
    draftExplicit = false
    onChange()
  }

  const onSessionDeleted = (sessionId: string) => {
    if (activeSessionId === sessionId) {
      activeSessionId = null
    }
    resolvedBySession.delete(sessionId)
    if (sessionTargets.delete(sessionId)) {
      persistSessionTargets()
      onChange()
    }
  }

  const onHistoryReplaced = () => {
    activeSessionId = null
    resolvedBySession.clear()
    if (sessionTargets.size > 0) {
      sessionTargets.clear()
      persistSessionTargets()
      onChange()
    }
  }

  const unsubProjects =
    projects?.subscribe(() => {
      let targetsDirty = false
      const changedSessions: string[] = []
      for (const [sid, target] of sessionTargets) {
        if (target.kind !== 'project') {
          continue
        }
        const prevResolved = resolvedBySession.get(sid)
        const nextResolved = resolveTarget(target)
        if (nextResolved.kind === 'project' && target.fallbackDir !== nextResolved.dir) {
          sessionTargets.set(sid, {
            kind: 'project',
            projectId: target.projectId,
            fallbackDir: nextResolved.dir,
          })
          targetsDirty = true
        } else if (nextResolved.kind === 'dir') {
          // Project was deleted: persist its fallback dir cleanly so it doesn't linger as a dangling id.
          sessionTargets.set(sid, { kind: 'dir', dir: nextResolved.dir })
          targetsDirty = true
        }
        resolvedBySession.set(sid, nextResolved)
        if (!prevResolved || !sameWorkspaceDirs(prevResolved, nextResolved)) {
          changedSessions.push(sid)
        }
      }
      if (lastUsedTarget?.kind === 'project') {
        const resolvedLast = resolveTarget(lastUsedTarget)
        if (resolvedLast.kind === 'dir') {
          recordLastUsed({ kind: 'dir', dir: resolvedLast.dir })
        } else if (resolvedLast.dir !== lastUsedTarget.fallbackDir) {
          recordLastUsed({
            kind: 'project',
            projectId: lastUsedTarget.projectId,
            fallbackDir: resolvedLast.dir,
          })
        }
      }
      if (draftTarget?.kind === 'project') {
        const resolvedDraft = resolveTarget(draftTarget)
        draftTarget =
          resolvedDraft.kind === 'project'
            ? {
                kind: 'project',
                projectId: draftTarget.projectId,
                fallbackDir: resolvedDraft.dir,
              }
            : { kind: 'dir', dir: resolvedDraft.dir }
      }
      if (targetsDirty) {
        persistSessionTargets()
      }
      for (const sid of changedSessions) {
        onSessionDirChanged?.(sid)
      }
      onChange()
    }) ?? (() => {})

  return {
    getDefaultDir: () => defaultDir,
    setDefaultDir,
    getRememberLastDir: () => rememberLastDir,
    setRememberLastDir,
    getActiveSessionId: () => activeSessionId ?? null,
    getProjects: () => projects?.list() ?? [],
    getWorkspace,
    getWorkingDir,
    setWorkingDir,
    setProject,
    getRecentDirs,
    removeRecentDir,
    onActiveSessionChanged,
    onSessionCreated,
    onSessionDeleted,
    onHistoryReplaced,
    dispose: () => {
      unsubProjects()
    },
  }
}
