/**
 * Desktop Python REPL kernel driving the Rust OS-native sandboxed CPython worker
 * (macOS Seatbelt / Linux Landlock + seccomp), supporting graceful SIGINT interrupts.
 *
 * Behaviour is specified in ../SPEC.md.
 */

export type PythonPhase = 'installing' | 'starting' | 'running'

export type PresentedFile = { name: string; mimeType: string; data: Uint8Array }

export type PythonGlobalSummary = {
  readonly name: string
  readonly typeName: string
  readonly preview: string
}

export type PythonRunResult = {
  status: 'ok' | 'error' | 'aborted'
  /** 回传给模型的文本 */
  text: string
  /** 代码产生的图像（data URL）：matplotlib 图与 show() 的输出，回传给模型并展示给用户 */
  images: string[]
  /** present_file() 交给用户下载的文件 */
  files: PresentedFile[]
  /** 持久命名空间中的顶层用户变量摘要（供压缩账本使用） */
  globals?: readonly PythonGlobalSummary[]
  durationMs: number
}

export type PythonUpload = {
  id: string
  name: string
  /** Optional logical artifact path so updated workspace files overwrite in place. */
  logicalPath?: string
  loadBlob: () => Promise<Blob | undefined>
}

export type NativeRunOptions = {
  readonly workerId?: string
  readonly sandboxed?: boolean
  readonly workingDir?: string
  readonly projectDirs?: readonly string[]
}

export type NativeRunResponse = {
  stdout: string
  result: string | null
  error: string | null
  interrupted: boolean
  restarted: boolean
  images: string[]
  dropped: number
  files: { name: string; mimeType: string; dataBase64: string }[]
  globals?: PythonGlobalSummary[]
}

export type NativeRuntimeStatus = {
  ready: boolean
  version: string
  venvPython: string | null
  packages: string[]
}

/** The desktop host's CPython worker manager, injected by the app shell. */
export type NativePythonHost = {
  run(
    code: string,
    sessionId: string | undefined,
    timeoutMs: number,
    options?: NativeRunOptions
  ): Promise<NativeRunResponse>
  interrupt(workerId?: string): Promise<void>
  reset(options?: { readonly workerId?: string; readonly sessionId?: string }): Promise<void>
  stageUpload(
    sessionId: string | undefined,
    fileId: string,
    name: string,
    bytes: Uint8Array,
    logicalPath?: string
  ): Promise<unknown>
  /** Subscribes to engine phase changes; returns an unsubscribe function. */
  onPhase(handler: (phase: PythonPhase) => void): () => void
  runtimeStatus(): Promise<NativeRuntimeStatus>
  resetRuntime(): Promise<void>
  pickFolder?(defaultDir?: string): Promise<string | null>
  onFolderDropped?(handler: (path: string) => void): () => void
  onFolderDragPreview?(handler: (path: string | null) => void): () => void
}

export type PythonParams = {
  /** 单次代码执行的时限 */
  runTimeoutMs: number
  /** 回传给模型的文本上限（字符），超出部分截断 */
  outputLimit: number
}

export const DEFAULT_PYTHON_PARAMS: PythonParams = {
  runTimeoutMs: 120_000,
  outputLimit: 30_000,
}

export type KernelDeps = {
  native: NativePythonHost
  now: () => number
  params: PythonParams
  /** Optional sink for native host lifecycle errors (`reset` / `interrupt`). */
  onHostError?: (kind: 'reset' | 'interrupt', message: string) => void
}

export type RunOptions = {
  signal: AbortSignal
  sessionId?: string
  workerId?: string
  sandboxed?: boolean
  workingDir?: string
  projectDirs?: readonly string[]
  uploads?: PythonUpload[]
  onPhase?: (phase: PythonPhase) => void
}

const RESTART_NOTICE =
  '<python_kernel_reset>\nThe Python kernel was restarted. Variables, imports and functions from earlier calls are gone; recreate them before use.\n</python_kernel_reset>'

type UploadStageFailure = {
  readonly name: string
  readonly reason: string
}

const MAX_UPLOAD_WARNING_ITEMS = 20
const MAX_UPLOAD_REASON_CHARS = 200

const formatUploadWarning = (failures: readonly UploadStageFailure[]): string => {
  if (failures.length === 0) {
    return ''
  }
  const lines = failures.slice(0, MAX_UPLOAD_WARNING_ITEMS).map(({ name, reason }) => {
    const cleaned = reason.replace(/\s+/g, ' ').trim()
    const clipped =
      cleaned.length > MAX_UPLOAD_REASON_CHARS
        ? `${cleaned.slice(0, MAX_UPLOAD_REASON_CHARS)}…`
        : cleaned || 'unknown error'
    return `- ${name}: ${clipped}`
  })
  if (failures.length > MAX_UPLOAD_WARNING_ITEMS) {
    lines.push(`- …and ${failures.length - MAX_UPLOAD_WARNING_ITEMS} more files`)
  }
  return `<python_uploads_warning>\nSome chat files could not be mounted into uploads/ for this run:\n${lines.join('\n')}\n</python_uploads_warning>`
}

const errorMessageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const formatBytes = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`

const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const abortedResult = (text: string, durationMs = 0): PythonRunResult => ({
  status: 'aborted',
  text,
  images: [],
  files: [],
  durationMs,
})

type PendingRestartNotice =
  | { readonly kind: 'none' }
  | { readonly kind: 'any' }
  | { readonly kind: 'session'; readonly sessionId: string }

export const createKernel = (deps: KernelDeps) => {
  const { native, now, params } = deps

  /** 当前最后一次执行的会话 ID（兼容 ownerSessionId 探针） */
  let ownerSessionId: string | null = null
  /** 已同步到桌面端只读 uploads/ 的附件 ID（按 sessionId 分组） */
  const syncedUploads = new Set<string>()
  /** 已经实际启动过持久 REPL 的会话集合，避免删除无关会话时误触原生重置 */
  const activeSessions = new Set<string>()
  /** 上一次调用被终止导致内核重启，仅对原会话的下一次结果附加提示（SPEC Invariants 3-4） */
  let pendingNotice: PendingRestartNotice = { kind: 'none' }
  /** 各 worker 独立的串行队列：同一会话/代理按序执行，不同并行子代理互不阻塞 */
  const runQueues = new Map<string, Promise<void>>()
  /** 最近一次每个会话持久 REPL 的顶层变量摘要（供压缩账本输出 <repl-state>） */
  const globalsBySession = new Map<string, readonly PythonGlobalSummary[]>()
  let lastLeadGlobals: readonly PythonGlobalSummary[] = []
  /** 在途的原生重置任务：后续执行须等待其完成，避免与重置并发竞态 */
  let pendingReset: Promise<void> | null = null
  /** 若上次原生重置失败，下一次执行前必须先重试重置，避免旧会话状态泄漏 */
  let dirtyReset = false

  const workerKeyFor = (options: Pick<RunOptions, 'workerId' | 'sessionId'>): string =>
    options.workerId?.trim() || `session:${options.sessionId ?? 'default'}`

  const isAgentWorker = (workerKey: string): boolean => workerKey.startsWith('agent:')

  const noticeFor = (sessionId: string | undefined): PendingRestartNotice =>
    sessionId !== undefined ? { kind: 'session', sessionId } : { kind: 'any' }

  const consumeNotice = (sessionId: string | undefined): boolean => {
    const matched =
      pendingNotice.kind === 'any' ||
      (pendingNotice.kind === 'session' &&
        (sessionId === undefined || pendingNotice.sessionId === sessionId))
    pendingNotice = { kind: 'none' }
    return matched
  }

  /** 终止内核，丢弃全部变量；notify=false 用于切换或清理会话时静默重置 */
  const reset = (notify = true): Promise<void> => {
    const priorOwner = ownerSessionId
    const invokeReset = async () => {
      try {
        await native.reset()
        syncedUploads.clear()
        activeSessions.clear()
        globalsBySession.clear()
        lastLeadGlobals = []
        dirtyReset = false
        if (priorOwner !== null) {
          pendingNotice = notify ? noticeFor(priorOwner) : { kind: 'none' }
        } else if (!notify) {
          pendingNotice = { kind: 'none' }
        }
        ownerSessionId = null
      } catch (error) {
        dirtyReset = true
        deps.onHostError?.('reset', errorMessageOf(error))
        throw error
      }
    }
    const task = pendingReset ? pendingReset.catch(() => {}).then(invokeReset) : invokeReset()
    const tracked = task.finally(() => {
      if (pendingReset === tracked) {
        pendingReset = null
      }
    })
    pendingReset = tracked
    return tracked
  }

  const resetWorker = async (workerId: string): Promise<void> => {
    try {
      await native.reset({ workerId })
    } catch (error) {
      deps.onHostError?.('reset', errorMessageOf(error))
    } finally {
      runQueues.delete(workerId)
    }
  }

  const clearSession = (sessionId: string): Promise<void> => {
    globalsBySession.delete(sessionId)
    for (const key of [...syncedUploads]) {
      if (key.startsWith(`${sessionId}:`)) {
        syncedUploads.delete(key)
      }
    }
    if (
      ownerSessionId === sessionId ||
      (pendingNotice.kind === 'session' && pendingNotice.sessionId === sessionId)
    ) {
      return reset(false)
    }
    if (!activeSessions.has(sessionId)) {
      return Promise.resolve()
    }
    activeSessions.delete(sessionId)
    return native.reset({ sessionId }).catch((error: unknown) => {
      deps.onHostError?.('reset', errorMessageOf(error))
    })
  }

  const truncate = (text: string) =>
    text.length > params.outputLimit
      ? `${text.slice(0, params.outputLimit)}\n… [output truncated: ${text.length - params.outputLimit} more characters]`
      : text

  const formatBoundedText = (stdout: string, result: string | null, error: string | null) => {
    const cleanStdout = stdout.replace(/\n$/, '')
    const combined = [cleanStdout, result, error]
      .filter((part): part is string => !!part)
      .join('\n')
    if (!combined) {
      return '(no output)'
    }
    if (combined.length <= params.outputLimit) {
      return combined
    }
    // Preserve error/traceback intact at the bottom whenever stdout overflows outputLimit.
    if (error) {
      const errorText =
        error.length > params.outputLimit
          ? `${error.slice(0, params.outputLimit)}\n… [output truncated: ${error.length - params.outputLimit} more characters]`
          : error
      const head = [cleanStdout, result].filter((part): part is string => !!part).join('\n')
      if (!head) {
        return errorText
      }
      const reserveMarker = '\n… [stdout truncated]\n\n'
      const headBudget = params.outputLimit - errorText.length - reserveMarker.length
      if (headBudget <= 0) {
        return errorText
      }
      const dropped = Math.max(0, head.length - headBudget)
      return `${head.slice(0, headBudget)}\n… [stdout truncated: ${dropped} more characters]\n\n${errorText}`
    }
    return truncate(combined)
  }

  const formatToolOutput = (
    stdout: string,
    result: string | null,
    error: string | null,
    images: string[],
    dropped: number,
    files: PresentedFile[]
  ) => {
    const imageNote =
      (images.length
        ? `\n[${images.length} image${images.length === 1 ? '' : 's'} attached below]`
        : '') +
      (dropped
        ? `\n[${dropped} more image${dropped === 1 ? '' : 's'} not attached: at most 6 per call]`
        : '')
    const fileNote = files.length
      ? `\n[Offered to the user for download: ${files
          .map((file) => `${file.name} (${formatBytes(file.data.byteLength)})`)
          .join(', ')}]`
      : ''
    return formatBoundedText(stdout, result, error) + imageNote + fileNote
  }

  const syncNativeUploads = async (
    host: NativePythonHost,
    sessionId: string | undefined,
    uploads: PythonUpload[] | undefined,
    signal: AbortSignal
  ): Promise<readonly UploadStageFailure[]> => {
    if (!uploads?.length) {
      return []
    }
    const failures: UploadStageFailure[] = []
    for (const upload of uploads) {
      if (signal.aborted) {
        return failures
      }
      const key = `${sessionId ?? ''}:${upload.id}`
      if (syncedUploads.has(key)) {
        continue
      }
      try {
        const blob = await upload.loadBlob()
        if (signal.aborted) {
          return failures
        }
        if (!blob) {
          failures.push({ name: upload.name, reason: 'local file data is unavailable' })
          continue
        }
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (signal.aborted) {
          return failures
        }
        await host.stageUpload(sessionId, upload.id, upload.name, bytes, upload.logicalPath)
        syncedUploads.add(key)
      } catch (error) {
        if (signal.aborted) {
          return failures
        }
        failures.push({ name: upload.name, reason: errorMessageOf(error) })
      }
    }
    return failures
  }

  const executeNative = async (
    host: NativePythonHost,
    code: string,
    options: RunOptions
  ): Promise<PythonRunResult> => {
    const { signal, sessionId, uploads, onPhase, sandboxed, workingDir, projectDirs } = options
    const workerKey = workerKeyFor(options)
    const agentWorker = isAgentWorker(workerKey)
    if (signal.aborted) {
      return abortedResult('Interrupted.')
    }
    const startedAt = now()
    if (pendingReset) {
      await pendingReset.catch(() => {})
    }
    if (signal.aborted) {
      return abortedResult('Interrupted by the user.', now() - startedAt)
    }
    if (dirtyReset) {
      try {
        await host.reset()
        dirtyReset = false
        syncedUploads.clear()
        activeSessions.clear()
        globalsBySession.clear()
        lastLeadGlobals = []
        ownerSessionId = null
        pendingNotice = { kind: 'none' }
      } catch (error) {
        const message = errorMessageOf(error)
        deps.onHostError?.('reset', message)
        return {
          status: 'error',
          text: `Failed to reset the Python kernel before running: ${message}`,
          images: [],
          files: [],
          durationMs: now() - startedAt,
        }
      }
    }
    if (!agentWorker) {
      if (sessionId !== undefined && ownerSessionId !== null && ownerSessionId !== sessionId) {
        pendingNotice = { kind: 'none' }
        syncedUploads.clear()
      }
      if (sessionId !== undefined) {
        ownerSessionId = sessionId
        activeSessions.add(sessionId)
      }
    }
    const notice = agentWorker ? false : consumeNotice(sessionId)
    let uploadWarning = ''
    const prefix = (text: string) => {
      const headers = [notice ? RESTART_NOTICE : '', uploadWarning].filter(Boolean)
      return headers.length > 0 ? `${headers.join('\n\n')}\n\n${text}` : text
    }

    let aborted = false
    let interruptError: string | null = null
    let interruptTask: Promise<void> | null = null
    const onAbort = () => {
      aborted = true
      interruptTask = host.interrupt(options.workerId).catch((error: unknown) => {
        interruptError = errorMessageOf(error)
        deps.onHostError?.('interrupt', interruptError)
      })
    }
    const settleInterruptNote = async (text: string): Promise<string> => {
      if (interruptTask) {
        await interruptTask
      }
      return interruptError
        ? `${text}\n[Warning: failed to signal the native Python worker: ${interruptError}]`
        : text
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const unlistenPhase = host.onPhase((phase) => onPhase?.(phase))
    onPhase?.('starting')

    try {
      const uploadFailures = await syncNativeUploads(host, sessionId, uploads, signal)
      if (signal.aborted) {
        return abortedResult(
          await settleInterruptNote('Interrupted by the user.'),
          now() - startedAt
        )
      }
      uploadWarning = formatUploadWarning(uploadFailures)
      const nativeOptions: NativeRunOptions | undefined =
        options.workerId !== undefined ||
        sandboxed !== undefined ||
        workingDir !== undefined ||
        projectDirs !== undefined
          ? {
              ...(options.workerId !== undefined ? { workerId: options.workerId } : {}),
              ...(sandboxed !== undefined ? { sandboxed } : {}),
              ...(workingDir !== undefined ? { workingDir } : {}),
              ...(projectDirs !== undefined ? { projectDirs } : {}),
            }
          : undefined
      const response = nativeOptions
        ? await host.run(code, sessionId, params.runTimeoutMs, nativeOptions)
        : await host.run(code, sessionId, params.runTimeoutMs)
      const files: PresentedFile[] = response.files.map((file) => ({
        name: file.name,
        mimeType: file.mimeType,
        data: base64ToBytes(file.dataBase64),
      }))
      const globals = response.globals
      if (!agentWorker) {
        if (response.restarted) {
          if (sessionId) {
            globalsBySession.delete(sessionId)
          }
          lastLeadGlobals = []
        } else if (globals) {
          if (sessionId) {
            globalsBySession.set(sessionId, globals)
          }
          lastLeadGlobals = globals
        }
      }

      if (aborted || response.interrupted) {
        if (response.restarted) {
          if (!agentWorker) {
            pendingNotice = noticeFor(sessionId)
          }
          return abortedResult(
            await settleInterruptNote('Interrupted by the user; the kernel was restarted.'),
            now() - startedAt
          )
        }
        return {
          status: 'aborted',
          text: await settleInterruptNote(
            prefix(
              formatToolOutput(
                response.stdout,
                response.result,
                response.error ?? 'Interrupted by the user.',
                response.images,
                response.dropped,
                files
              )
            )
          ),
          images: response.images,
          files,
          ...(globals ? { globals } : {}),
          durationMs: now() - startedAt,
        }
      }

      if (response.restarted) {
        if (!agentWorker) {
          pendingNotice = noticeFor(sessionId)
        }
        return {
          status: 'error',
          text: prefix(
            response.error ||
              'The Python kernel exited unexpectedly and will restart on the next call.'
          ),
          images: [],
          files: [],
          durationMs: now() - startedAt,
        }
      }

      return {
        status: response.error ? 'error' : 'ok',
        text: prefix(
          formatToolOutput(
            response.stdout,
            response.result,
            response.error,
            response.images,
            response.dropped,
            files
          )
        ),
        images: response.images,
        files,
        ...(globals ? { globals } : {}),
        durationMs: now() - startedAt,
      }
    } catch (error) {
      const message = errorMessageOf(error)
      return {
        status: aborted ? 'aborted' : 'error',
        text: aborted
          ? await settleInterruptNote(prefix('Interrupted by the user.'))
          : prefix(`Failed to run Python: ${message}`),
        images: [],
        files: [],
        durationMs: now() - startedAt,
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      unlistenPhase()
    }
  }

  /** 在持久内核中执行一段代码；同一 worker 内按调用顺序串行执行，不同子代理并发执行，结果总是 resolve */
  const run = (code: string, options: RunOptions): Promise<PythonRunResult> => {
    const { signal } = options
    if (signal.aborted) {
      return Promise.resolve(abortedResult('Interrupted.'))
    }
    const queueKey = options.workerId ? workerKeyFor(options) : '__lead__'
    const prevQueue = runQueues.get(queueKey) ?? Promise.resolve()
    return new Promise((resolve) => {
      let started = false
      const onQueuedAbort = () => {
        if (!started) {
          resolve(abortedResult('Interrupted by the user.'))
        }
      }
      signal.addEventListener('abort', onQueuedAbort, { once: true })
      const task = prevQueue.then(() => {
        signal.removeEventListener('abort', onQueuedAbort)
        if (signal.aborted) {
          return abortedResult('Interrupted by the user.')
        }
        started = true
        return executeNative(native, code, options)
      })
      const nextQueue = task.then(
        () => {},
        () => {}
      )
      runQueues.set(queueKey, nextQueue)
      void nextQueue.finally(() => {
        if (runQueues.get(queueKey) === nextQueue) {
          runQueues.delete(queueKey)
        }
      })
      void task.then(resolve)
    })
  }

  return {
    run,
    reset,
    resetWorker,
    clearSession,
    ownerSessionId: () => ownerSessionId,
    getSessionGlobals: (sessionId?: string): readonly PythonGlobalSummary[] =>
      (sessionId ? globalsBySession.get(sessionId) : undefined) ?? lastLeadGlobals,
  }
}
