import type { KeyValueStore } from '@simple-syrup/spine/ports'
import type { ComponentType } from 'react'
import { createProjectsSettings } from './ProjectsSettings.js'
import {
  createProjectsStore,
  type ProjectDraft,
  type ProjectMutationError,
  type ProjectMutationResult,
  type ProjectRecord,
} from './store.js'

export type { ProjectDraft, ProjectMutationError, ProjectMutationResult, ProjectRecord }

export type ProjectsSliceDeps = {
  /** Key-value store persisting `simple-syrup:projects`. */
  readonly store: KeyValueStore
  /** Optional native folder picker for adding project directories in Settings. */
  readonly pickFolder?: (defaultDir?: string) => Promise<string | null>
  readonly newId?: () => string
}

export type ProjectsSlice = {
  readonly list: () => readonly ProjectRecord[]
  readonly get: (id: string) => ProjectRecord | undefined
  readonly create: (draft: ProjectDraft) => ProjectMutationResult
  readonly update: (id: string, draft: ProjectDraft) => ProjectMutationResult
  readonly remove: (id: string) => boolean
  readonly getVersion: () => number
  readonly subscribe: (listener: () => void) => () => void
  /** Settings tab component rendering the project list and drill-in editor. */
  readonly Settings: ComponentType
  readonly dispose: () => void
}

export const createProjectsSlice = (deps: ProjectsSliceDeps): ProjectsSlice => {
  const newId = deps.newId ?? (() => crypto.randomUUID())
  const projectsStore = createProjectsStore({
    store: deps.store,
    newId,
  })
  const Settings = createProjectsSettings({
    store: projectsStore,
    pickFolder: deps.pickFolder,
  })

  return {
    list: projectsStore.list,
    get: projectsStore.get,
    create: projectsStore.create,
    update: projectsStore.update,
    remove: projectsStore.remove,
    getVersion: projectsStore.getVersion,
    subscribe: projectsStore.subscribe,
    Settings,
    dispose: projectsStore.dispose,
  }
}
