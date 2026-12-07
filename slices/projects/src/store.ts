import type { KeyValueStore } from '@simple-syrup/spine/ports'

export const PROJECTS_STORAGE_KEY = 'simple-syrup:projects'

export type ProjectRecord = {
  readonly id: string
  readonly name: string
  /** One or more normalized, unique directory paths. `dirs[0]` is the primary working directory. */
  readonly dirs: readonly string[]
}

export type ProjectDraft = {
  readonly name: string
  readonly dirs: readonly string[]
}

export type ProjectMutationError = 'emptyName' | 'emptyDirs' | 'notFound'

export type ProjectMutationResult =
  | { readonly ok: true; readonly project: ProjectRecord }
  | { readonly ok: false; readonly error: ProjectMutationError }

/** Trims whitespace and strips redundant trailing slashes (preserving `/` and `C:\`). */
export const normalizeProjectDir = (raw: string): string => {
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

export const sanitizeProjectDirs = (dirs: readonly string[]): string[] => {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of dirs) {
    if (typeof raw !== 'string') {
      continue
    }
    const normalized = normalizeProjectDir(raw)
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

export const folderNameOf = (dir: string): string => {
  const normalized = normalizeProjectDir(dir)
  if (!normalized) {
    return '~'
  }
  if (normalized === '/' || normalized === '\\' || /^[a-zA-Z]:[/\\]?$/.test(normalized)) {
    return normalized
  }
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  return parts.at(-1) ?? normalized
}

export const compactPathOf = (dir: string): string => {
  const normalized = normalizeProjectDir(dir)
  if (!normalized) {
    return '~'
  }
  const homeMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(normalized)
  if (homeMatch) {
    return homeMatch[1] ? `~${homeMatch[1]}` : '~'
  }
  return normalized
}

/** Compact parent path shown under a folder's basename (null for filesystem roots). */
export const parentPathOf = (dir: string): string | null => {
  const normalized = normalizeProjectDir(dir)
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

const parseStoredProjects = (raw: string | null): ProjectRecord[] => {
  if (!raw) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    const seenIds = new Set<string>()
    const result: ProjectRecord[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue
      }
      const record = item as { id?: unknown; name?: unknown; dirs?: unknown }
      if (typeof record.id !== 'string' || !record.id.trim() || seenIds.has(record.id)) {
        continue
      }
      if (typeof record.name !== 'string') {
        continue
      }
      const name = record.name.trim()
      if (!name || !Array.isArray(record.dirs)) {
        continue
      }
      const dirs = sanitizeProjectDirs(
        record.dirs.filter((entry): entry is string => typeof entry === 'string')
      )
      if (dirs.length === 0) {
        continue
      }
      seenIds.add(record.id)
      result.push({ id: record.id, name, dirs })
    }
    return result
  } catch {
    return []
  }
}

export type ProjectsStore = {
  readonly list: () => readonly ProjectRecord[]
  readonly get: (id: string) => ProjectRecord | undefined
  readonly create: (draft: ProjectDraft) => ProjectMutationResult
  readonly update: (id: string, draft: ProjectDraft) => ProjectMutationResult
  readonly remove: (id: string) => boolean
  readonly getVersion: () => number
  readonly subscribe: (listener: () => void) => () => void
  readonly dispose: () => void
}

export const createProjectsStore = (deps: {
  readonly store: KeyValueStore
  readonly newId: () => string
}): ProjectsStore => {
  const { store, newId } = deps

  let projects: readonly ProjectRecord[] = parseStoredProjects(store.get(PROJECTS_STORAGE_KEY))
  let version = 0
  const listeners = new Set<() => void>()

  const persist = () => {
    store.set(PROJECTS_STORAGE_KEY, projects.length > 0 ? JSON.stringify(projects) : null)
  }

  const notify = () => {
    version += 1
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const validateDraft = (
    draft: ProjectDraft
  ):
    | { readonly ok: true; readonly name: string; readonly dirs: string[] }
    | { readonly ok: false; readonly error: 'emptyName' | 'emptyDirs' } => {
    const name = draft.name.trim()
    if (!name) {
      return { ok: false, error: 'emptyName' }
    }
    const dirs = sanitizeProjectDirs(draft.dirs)
    if (dirs.length === 0) {
      return { ok: false, error: 'emptyDirs' }
    }
    return { ok: true, name, dirs }
  }

  const create = (draft: ProjectDraft): ProjectMutationResult => {
    const validated = validateDraft(draft)
    if (!validated.ok) {
      return validated
    }
    const project: ProjectRecord = {
      id: newId(),
      name: validated.name,
      dirs: validated.dirs,
    }
    projects = [...projects, project]
    persist()
    notify()
    return { ok: true, project }
  }

  const update = (id: string, draft: ProjectDraft): ProjectMutationResult => {
    const idx = projects.findIndex((item) => item.id === id)
    if (idx < 0) {
      return { ok: false, error: 'notFound' }
    }
    const validated = validateDraft(draft)
    if (!validated.ok) {
      return validated
    }
    const project: ProjectRecord = {
      id,
      name: validated.name,
      dirs: validated.dirs,
    }
    projects = projects.map((item, i) => (i === idx ? project : item))
    persist()
    notify()
    return { ok: true, project }
  }

  const remove = (id: string): boolean => {
    const next = projects.filter((item) => item.id !== id)
    if (next.length === projects.length) {
      return false
    }
    projects = next
    persist()
    notify()
    return true
  }

  return {
    list: () => projects,
    get: (id) => projects.find((item) => item.id === id),
    create,
    update,
    remove,
    getVersion: () => version,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: () => {
      listeners.clear()
    },
  }
}
