import type {
  ActivityStepEntry,
  CompactionLedgerSection,
  DeliveredFileRef,
  ToolCapability,
} from '@simple-syrup/lib-tools'
import { IconCodeOutline14 } from '@simple-syrup/lib-ui'
import type {
  ActiveSessionChanged,
  ReplyLifecycleChanged,
  SessionCreated,
  SessionDeleted,
  SessionFileDescriptor,
  SessionFilesChanged,
  SessionHistoryReplaced,
} from '@simple-syrup/spine/facts/session'
import {
  noopNoticePort,
  type BlobStore,
  type KeyValueStore,
  type NoticePort,
} from '@simple-syrup/spine/ports'
import type { EventLog } from '@simple-syrup/spine/runtime'
import { createElement, type ComponentType, type ReactElement } from 'react'
import {
  DEFAULT_PYTHON_PARAMS,
  createKernel,
  type NativePythonHost,
  type PythonParams,
  type PythonRunResult,
  type PythonUpload,
  type RunOptions,
} from './kernel.js'
import { pythonMessages } from './messages.js'
import { pythonPresenter } from './presenter.js'
import { createRuntimeSetting, createToolSetting, type ManagedRuntime } from './RuntimeSetting.js'
import {
  PYTHON_INSTRUCTIONS,
  PYTHON_TOOL,
  PYTHON_TOOL_NAME,
  buildPythonInstructions,
  type PythonToolDefinition,
} from './tool.js'
import { createWorkingDirPicker } from './WorkingDirPicker.js'
import {
  createWorkingDirStore,
  folderNameOf,
  type ProjectSummary,
  type ProjectsPort,
  type ResolvedWorkspace,
} from './workingDirs.js'

export type { ManagedRuntime, ProjectSummary, ProjectsPort, ResolvedWorkspace }
export type {
  NativePythonHost,
  NativeRunOptions,
  NativeRunResponse,
  NativeRuntimeStatus,
  PythonGlobalSummary,
  PythonPhase,
} from './kernel.js'

const PYTHON_TOGGLE_KEY = 'simple-syrup:python'
const MAX_LEDGER_GLOBALS = 24

const normalizePath = (raw: string): string =>
  raw
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..')
    .join('/')

/** Collects user uploads plus latest non-Python delivered files for Python's read-only `uploads/`. */
const buildSessionUploads = (
  files: readonly SessionFileDescriptor[],
  loadBlob: (id: string) => Promise<Blob | undefined>
): PythonUpload[] => {
  const seenIds = new Set<string>()
  const uploads: PythonUpload[] = []
  for (const file of files) {
    if (file.kind === 'upload' && !seenIds.has(file.fileId)) {
      seenIds.add(file.fileId)
      uploads.push({ id: file.fileId, name: file.name, loadBlob: () => loadBlob(file.fileId) })
    }
  }
  const latestByPath = new Map<string, SessionFileDescriptor>()
  const pathOrder: string[] = []
  for (const file of files) {
    if (file.kind !== 'delivered') {
      continue
    }
    const key = normalizePath(file.path ?? file.name) || file.name
    if (!latestByPath.has(key)) {
      pathOrder.push(key)
    }
    latestByPath.set(key, file)
  }
  for (const key of pathOrder) {
    const latest = latestByPath.get(key)
    if (
      !latest ||
      latest.producer === 'python' ||
      latest.producedByTool === PYTHON_TOOL_NAME ||
      seenIds.has(latest.fileId)
    ) {
      continue
    }
    seenIds.add(latest.fileId)
    uploads.push({
      id: latest.fileId,
      name: latest.name,
      logicalPath: key,
      loadBlob: () => loadBlob(latest.fileId),
    })
  }
  return uploads
}

export type SandboxPort = {
  readonly get: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

export type PythonSliceDeps = {
  readonly log: EventLog
  /** Desktop sandbox host owned by the Rust process. */
  readonly native: NativePythonHost
  /** Key-value store persisting Python preferences. */
  readonly store: KeyValueStore
  /** Optional global sandbox mode port (defaults to sandboxed = true). */
  readonly sandbox?: SandboxPort
  /** Optional read-only port exposing user-defined Projects for the folder picker and host execution. */
  readonly projects?: ProjectsPort
  /** Optional blob store for mounting session uploads and persisting generated files. */
  readonly blobs?: BlobStore
  /** Optional notice port for surfacing native kernel reset/interrupt errors. */
  readonly notify?: NoticePort
  readonly now?: () => number
  readonly newId?: () => string
  readonly params?: Partial<PythonParams>
}

export type PythonSlice = {
  readonly toolName: typeof PYTHON_TOOL_NAME
  readonly tool: PythonToolDefinition
  readonly instructions: string
  readonly capability: ToolCapability
  /** Runs code in the shared kernel. Always resolves; see SPEC.md. */
  run(code: string, options: RunOptions): Promise<PythonRunResult>
  /** Managed desktop Python installation. */
  readonly runtime: ManagedRuntime
  /** Settings row for the managed desktop Python runtime. */
  RuntimeSetting(): ReactElement
  /** Settings section row for the unified Tools tab (enable switch + host folder + runtime). */
  ToolSetting(): ReactElement
  /** Composer toolbar folder pill (visible only when Sandbox is off and Python is enabled). */
  readonly WorkingDirPicker: ComponentType<{ readonly sessionId: string | null }>
  /** Effective host working directory for a chat (`null` = new-chat draft; `''` = Home). */
  /** Whether single-folder drops currently switch the host working directory (Python on, Sandbox off). */
  acceptsFolderDrop(): boolean
  workingDir(sessionId: string | null): string
  /** Effective host workspace (standalone folder or named multi-folder project) for a chat. */
  workspace(sessionId: string | null): ResolvedWorkspace
  /** Subscribes to workspace, project, or sandbox state changes affecting active folders. */
  subscribeWorkspace(listener: () => void): () => void
  /** Environment context lines describing the chat's active host folder/project (empty when sandboxed or disabled). */
  environmentDetails(sessionId: string): readonly string[]
  /** Sets the host working directory for a chat (`null` = new-chat draft; `''` = Home). */
  setWorkingDir(sessionId: string | null, dir: string): void
  /** Binds a chat (`null` = new-chat draft) to a saved project by id. */
  setProject(sessionId: string | null, projectId: string): void
  /** Recent non-empty directories shown in the composer picker. */
  recentWorkingDirs(sessionId?: string | null): readonly string[]
  /** Removes a directory from the saved recent working directories list. */
  removeRecentWorkingDir(dir: string): void
  /** Global default host working directory (`''` = Home). */
  defaultWorkingDir(): string
  /** Updates the global default host working directory (`''` = Home). */
  setDefaultWorkingDir(dir: string): void
  /** Whether new chats pre-select the most recently used working directory. */
  rememberLastWorkingDir(): boolean
  /** Toggles whether new chats pre-select the most recently used working directory. */
  setRememberLastWorkingDir(next: boolean): void
  dispose(): void
}

export const createPythonSlice = (deps: PythonSliceDeps): PythonSlice => {
  const { log, native, store, sandbox, projects } = deps
  const blobs = deps.blobs
  const notify = deps.notify ?? noopNoticePort
  const newId = deps.newId ?? (() => crypto.randomUUID())

  const isSandboxEnabled = () => sandbox?.get() ?? true

  let enabled = store.get(PYTHON_TOGGLE_KEY) !== 'false'
  let stateVersion = 0
  const toggleListeners = new Set<() => void>()
  const emitSettings = () => {
    stateVersion += 1
    for (const listener of [...toggleListeners]) {
      listener()
    }
  }
  const setEnabled = (next: boolean) => {
    if (enabled === next) {
      return
    }
    enabled = next
    store.set(PYTHON_TOGGLE_KEY, String(next))
    emitSettings()
  }

  const filesBySession = new Map<string, readonly SessionFileDescriptor[]>()
  const agentWorkersBySession = new Map<string, Set<string>>()

  const kernel = createKernel({
    native,
    now: deps.now ?? (() => Date.now()),
    params: { ...DEFAULT_PYTHON_PARAMS, ...deps.params },
    onHostError: (kind, message) => {
      notify.show({
        text: pythonMessages.lazy(
          kind === 'reset' ? 'pythonResetFailed' : 'pythonInterruptFailed',
          { message }
        ),
        tone: 'error',
      })
    },
  })

  const workingDirs = createWorkingDirStore({
    store,
    projects,
    onChange: emitSettings,
    onSessionDirChanged: (sessionId) => {
      void kernel.clearSession(sessionId).catch(() => {})
    },
  })

  const cleanupAgentWorkers = (sessionId: string) => {
    const workers = agentWorkersBySession.get(sessionId)
    if (!workers || workers.size === 0) {
      return
    }
    agentWorkersBySession.delete(sessionId)
    for (const wid of workers) {
      void kernel.resetWorker(wid).catch(() => {})
    }
  }

  let dragPreviewDir: string | null = null
  const setDragPreviewDir = (next: string | null) => {
    if (next !== dragPreviewDir) {
      dragPreviewDir = next
      emitSettings()
    }
  }

  let lastSandbox = isSandboxEnabled()
  const unsubSandbox =
    sandbox?.subscribe(() => {
      const next = isSandboxEnabled()
      if (next !== lastSandbox) {
        lastSandbox = next
        if (next) {
          dragPreviewDir = null
        }
        emitSettings()
        void kernel.reset(true).catch(() => {})
      }
    }) ?? (() => {})

  const unsubFolderDrop =
    native.onFolderDropped?.((dir) => {
      setDragPreviewDir(null)
      if (!enabled || isSandboxEnabled()) {
        return
      }
      workingDirs.setWorkingDir(workingDirs.getActiveSessionId(), dir)
      const label = folderNameOf(dir) ?? dir
      notify.show({
        text: pythonMessages.lazy('workingDirDroppedNotice', { folder: label }),
      })
    }) ?? (() => {})

  const unsubFolderDragPreview =
    native.onFolderDragPreview?.((dir) => {
      setDragPreviewDir(dir && enabled && !isSandboxEnabled() ? dir : null)
    }) ?? (() => {})

  const unsubscribers = [
    unsubSandbox,
    unsubFolderDrop,
    unsubFolderDragPreview,
    log.subscribe<ActiveSessionChanged>(
      'ActiveSessionChanged',
      ({ fact }) => {
        workingDirs.onActiveSessionChanged(fact.sessionId)
      },
      { replaySticky: true }
    ),
    log.subscribe<SessionCreated>('SessionCreated', ({ fact }) => {
      workingDirs.onSessionCreated(fact.sessionId, isSandboxEnabled())
    }),
    log.subscribe<SessionFilesChanged>(
      'SessionFilesChanged',
      ({ fact }) => {
        filesBySession.set(fact.sessionId, fact.files)
      },
      { replaySticky: true }
    ),
    log.subscribe<ReplyLifecycleChanged>('ReplyLifecycleChanged', ({ fact }) => {
      if (fact.phase === 'settled') {
        cleanupAgentWorkers(fact.sessionId)
      }
    }),
    log.subscribe<SessionDeleted>('SessionDeleted', ({ fact }) => {
      filesBySession.delete(fact.sessionId)
      workingDirs.onSessionDeleted(fact.sessionId)
      cleanupAgentWorkers(fact.sessionId)
      void kernel.clearSession(fact.sessionId).catch(() => {})
    }),
    log.subscribe<SessionHistoryReplaced>('SessionHistoryReplaced', () => {
      filesBySession.clear()
      workingDirs.onHistoryReplaced()
      for (const sid of [...agentWorkersBySession.keys()]) {
        cleanupAgentWorkers(sid)
      }
      void kernel.reset(false).catch(() => {})
    }),
  ]

  const runtime: ManagedRuntime = {
    status: () => native.runtimeStatus(),
    reset: async () => {
      await native.resetRuntime()
      await kernel.reset(false)
    },
  }

  const tool = PYTHON_TOOL
  const instructions = PYTHON_INSTRUCTIONS

  const capability: ToolCapability = {
    id: 'python',
    toggle: {
      id: 'python',
      label: pythonMessages.lazy('pythonToggleLabel'),
      icon: createElement(IconCodeOutline14),
      isEnabled: () => enabled,
      setEnabled,
      subscribe: (listener) => {
        toggleListeners.add(listener)
        return () => {
          toggleListeners.delete(listener)
        }
      },
      showInComposer: false,
    },
    initialProgress: () => ({ phase: 'starting' }),
    declareTools: ({ enabledCapabilities }) => (enabledCapabilities.python ? [tool] : []),
    instructions: (names, audience) =>
      names.has(PYTHON_TOOL_NAME)
        ? buildPythonInstructions({ audience, sandboxed: isSandboxEnabled() })
        : null,
    describe: (name) => (name === PYTHON_TOOL_NAME ? tool : null),
    handles: (name) => name === PYTHON_TOOL_NAME,
    effectOf: () => 'session',
    canAgentCall: (name) => name === PYTHON_TOOL_NAME,
    run: async (call, ctx) => {
      const code =
        call.input && typeof (call.input as { code?: unknown }).code === 'string'
          ? (call.input as { code: string }).code
          : null
      if (code === null) {
        return {
          content: `Invalid input: expected {"code": string}, got ${ctx.inputJson ?? call.inputJson ?? JSON.stringify(call.input)}`,
          status: 'error',
          images: [],
          durationMs: 0,
        }
      }
      const isAgent = ctx.caller.kind === 'agent'
      const workerId = isAgent ? `agent:${ctx.caller.runId}` : undefined
      if (isAgent && workerId) {
        let tracked = agentWorkersBySession.get(ctx.sessionId)
        if (!tracked) {
          tracked = new Set()
          agentWorkersBySession.set(ctx.sessionId, tracked)
        }
        tracked.add(workerId)
      }
      const effectiveSandboxed =
        isAgent && ctx.caller.sandboxed === true ? true : isSandboxEnabled()
      const sessionFiles = filesBySession.get(ctx.sessionId) ?? []
      const uploads = blobs
        ? buildSessionUploads(sessionFiles, (id) => blobs.get(id))
        : buildSessionUploads(sessionFiles, async () => undefined)
      const sessionWorkspace = workingDirs.getWorkspace(ctx.sessionId)
      const sessionWorkingDir = sessionWorkspace.dir
      const sessionProjectDirs =
        sessionWorkspace.kind === 'project' ? sessionWorkspace.dirs : undefined
      const outcome = await kernel.run(code, {
        signal: ctx.signal,
        sessionId: ctx.sessionId,
        ...(workerId ? { workerId } : {}),
        sandboxed: effectiveSandboxed,
        ...(!effectiveSandboxed && sessionWorkingDir ? { workingDir: sessionWorkingDir } : {}),
        ...(!effectiveSandboxed && sessionProjectDirs ? { projectDirs: sessionProjectDirs } : {}),
        uploads,
        onPhase: (phase) => ctx.onProgress({ phase }),
      })
      let text = outcome.text
      let delivered: DeliveredFileRef[] | undefined
      if (outcome.files.length > 0) {
        const stored = outcome.files.map((file) => ({
          id: newId(),
          blob: new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.mimeType }),
          file,
        }))
        let saved = true
        if (blobs) {
          try {
            await blobs.put(stored.map(({ id, blob }) => ({ id, blob })))
          } catch {
            saved = false
            text += '\n[Saving the generated files failed, so the user cannot download them.]'
          }
        }
        if (saved) {
          delivered = stored.map(({ id, file }) => ({
            id,
            name: file.name,
            path: normalizePath(file.name) || file.name,
            size: file.data.byteLength,
            mimeType: file.mimeType,
            producer: 'python',
          }))
        }
      }
      return {
        content: text,
        status: outcome.status,
        images: outcome.images,
        durationMs: outcome.durationMs,
        ...(delivered ? { files: delivered } : {}),
      }
    },
    presenter: pythonPresenter,
    buildCompactionLedger: (
      entries: readonly ActivityStepEntry[]
    ): CompactionLedgerSection | null => {
      const files = new Map<string, { path: string; mimeType: string }>()
      let okCount = 0
      let unresolvedError: string | null = null
      for (const { result } of entries) {
        if (!result || result.status === 'running') {
          continue
        }
        if (result.status === 'ok') {
          okCount += 1
          unresolvedError = null
          for (const file of result.files ?? []) {
            const path = file.path ?? file.name
            files.set(normalizePath(path) || path, { path, mimeType: file.mimeType })
          }
        } else if (result.status === 'error') {
          unresolvedError = result.content.split('\n')[0]?.trim().slice(0, 160) || 'execution error'
        }
      }
      const lines: string[] = []
      for (const file of files.values()) {
        lines.push(`- \`${file.path}\` (${file.mimeType}): generated by Python`)
      }
      if (okCount > 0) {
        lines.push(
          `- Completed Python runs: ${okCount} (in-memory session variables persist until reset).`
        )
        const liveGlobals = kernel.getSessionGlobals()
        if (liveGlobals.length > 0) {
          const shown = liveGlobals.slice(0, MAX_LEDGER_GLOBALS)
          lines.push('Live REPL variables:')
          for (const item of shown) {
            lines.push(`- \`${item.name}\` (${item.typeName}): ${item.preview}`)
          }
          if (liveGlobals.length > shown.length) {
            lines.push(`- …and ${liveGlobals.length - shown.length} more variables`)
          }
        }
      }
      if (unresolvedError) {
        lines.push(`- Latest Python run failed: ${unresolvedError}`)
      }
      return lines.length > 0 ? { title: 'Python REPL', lines } : null
    },
  }

  const RuntimeSetting = createRuntimeSetting(runtime)
  const pickFolder = native.pickFolder
  const subscribeSettings = (listener: () => void) => {
    toggleListeners.add(listener)
    return () => {
      toggleListeners.delete(listener)
    }
  }
  const ToolSetting = createToolSetting({
    isEnabled: () => enabled,
    setEnabled,
    subscribe: subscribeSettings,
    getHostWorkingDir: workingDirs.getDefaultDir,
    setHostWorkingDir: workingDirs.setDefaultDir,
    getRememberLastDir: workingDirs.getRememberLastDir,
    setRememberLastDir: workingDirs.setRememberLastDir,
    ...(pickFolder
      ? { pickHostWorkingDir: () => pickFolder(workingDirs.getDefaultDir() || undefined) }
      : {}),
    managed: runtime,
  })
  const WorkingDirPicker = pickFolder
    ? createWorkingDirPicker({
        getVersion: () => stateVersion,
        subscribe: subscribeSettings,
        isVisible: () => enabled && !isSandboxEnabled(),
        getDragPreviewDir: () => dragPreviewDir,
        getDefaultDir: workingDirs.getDefaultDir,
        getWorkspace: workingDirs.getWorkspace,
        getProjects: workingDirs.getProjects,
        getRecentDirs: workingDirs.getRecentDirs,
        setWorkingDir: workingDirs.setWorkingDir,
        setProject: workingDirs.setProject,
        removeRecentDir: workingDirs.removeRecentDir,
        pickFolder,
      })
    : () => null

  const environmentDetails = (sessionId: string): readonly string[] => {
    if (!enabled || isSandboxEnabled()) {
      return []
    }
    const ws = workingDirs.getWorkspace(sessionId)
    if (ws.kind === 'project') {
      const extra = ws.dirs.slice(1)
      return [
        `Project: ${ws.projectName}`,
        `Working directory: ${ws.dir}`,
        ...(extra.length > 0
          ? ['Additional project directories:', ...extra.map((dir) => `- ${dir}`)]
          : []),
      ]
    }
    return [`Working directory: ${ws.dir || '~'}`]
  }

  return {
    toolName: PYTHON_TOOL_NAME,
    tool,
    instructions,
    capability,
    run: kernel.run,
    runtime,
    RuntimeSetting,
    ToolSetting,
    WorkingDirPicker,
    acceptsFolderDrop: () => enabled && !isSandboxEnabled(),
    workingDir: workingDirs.getWorkingDir,
    workspace: workingDirs.getWorkspace,
    subscribeWorkspace: subscribeSettings,
    environmentDetails,
    setWorkingDir: workingDirs.setWorkingDir,
    setProject: workingDirs.setProject,
    recentWorkingDirs: (sessionId = null) => workingDirs.getRecentDirs(sessionId),
    removeRecentWorkingDir: workingDirs.removeRecentDir,
    defaultWorkingDir: workingDirs.getDefaultDir,
    setDefaultWorkingDir: workingDirs.setDefaultDir,
    rememberLastWorkingDir: workingDirs.getRememberLastDir,
    setRememberLastWorkingDir: workingDirs.setRememberLastDir,
    dispose: () => {
      filesBySession.clear()
      agentWorkersBySession.clear()
      toggleListeners.clear()
      workingDirs.dispose()
      for (const unsubscribe of unsubscribers) {
        unsubscribe()
      }
    },
  }
}

// 开发时本 slice 变更不做热替换：旧 Worker 与旧工具说明会留在页面里，直接整页刷新。
// 不能写成 import.meta.webpackHot?.decline()：生产构建会把整个表达式替换成 (void 0)() 并在启动时抛错。
const hot = (import.meta as { webpackHot?: { decline: () => void } }).webpackHot
if (hot) {
  hot.decline()
}
