import type {
  ActiveSessionChanged,
  SessionDeleted,
  SessionHistoryReplaced,
} from '@deepseek-chat/spine/facts/session'
import type {
  BlobStore,
  HttpFetch,
  KeyValueStore,
  NoticePort,
  PanelSlot,
} from '@deepseek-chat/spine/ports'
import type { EventLog } from '@deepseek-chat/spine/runtime'
import { create } from 'zustand'
import {
  DEFAULT_PRIMITIVES_TTL_MS,
  MAX_MRTR_ROUNDS,
  MAX_TASK_POLLS,
  MAX_TASK_POLL_MS,
  MIN_TASK_POLL_MS,
  deriveServerNameFromCommand,
  isLikelySecretKey,
  mcpMessages,
  parseCommandLine,
  parseMcpJsonImport,
  parseRawPromptSpec,
  parseRawResourceSpec,
  parseRawResourceTemplateSpec,
  parseRawToolSpec,
  validateRemoteUrl,
  type McpActiveAppPanel,
  type McpAppEmbedData,
  type McpApprovalDecision,
  type McpCallOutcome,
  type McpClientPort,
  type McpElicitationResponse,
  type McpHost,
  type McpLegacyElicitationPayload,
  type McpPendingDock,
  type McpPickerRequest,
  type McpProgressPayload,
  type McpSecretPatch,
  type McpSecretSummary,
  type McpServerRecord,
  type McpServerRuntimeState,
} from '../../kernel/index.js'
import { createWebMcpHost } from './webHttpHost.js'

const SERVERS_STORAGE_KEY = 'chat-demo:mcp-servers'
const ENABLED_STORAGE_KEY = 'chat-demo:mcp-enabled'
const CIMD_URL_STORAGE_KEY = 'chat-demo:mcp-cimd-url'

type McpStoreState = {
  readonly globalEnabled: boolean
  readonly cimdUrl: string
  readonly servers: readonly McpServerRecord[]
  readonly runtimes: Readonly<Record<string, McpServerRuntimeState>>
  readonly secretsByServer: Readonly<Record<string, McpSecretSummary | undefined>>
  readonly pendingDockBySession: Readonly<Record<string, McpPendingDock | undefined>>
  readonly activeAppBySession: Readonly<Record<string, McpActiveAppPanel | undefined>>
  readonly picker: McpPickerRequest | null
}

export type CreateMcpClientDeps = {
  readonly log: EventLog
  readonly host: McpHost | null
  readonly fetch: HttpFetch
  readonly store: KeyValueStore
  readonly blobs?: BlobStore
  readonly panel: PanelSlot
  readonly openExternal: (url: string) => Promise<void>
  readonly sendFollowUp?: (sessionId: string, text: string) => boolean
  readonly notify?: NoticePort
  readonly newId: () => string
}

const readStoredServers = (store: KeyValueStore): McpServerRecord[] => {
  const raw = store.get(SERVERS_STORAGE_KEY)
  if (!raw) {
    return []
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.filter((item): item is McpServerRecord => {
      if (!item || typeof item !== 'object') {
        return false
      }
      const rec = item as Record<string, unknown>
      return (
        typeof rec.id === 'string' &&
        rec.id.trim().length > 0 &&
        typeof rec.name === 'string' &&
        typeof rec.enabled === 'boolean' &&
        Boolean(rec.config && typeof rec.config === 'object')
      )
    })
  } catch {
    return []
  }
}

const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const makeServerId = (name: string, newId: () => string): string => {
  const stem = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20)
  const suffix = newId()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 12)
  return `${stem || 'srv'}_${suffix || Date.now().toString(36)}`
}

export const createMcpClient = (deps: CreateMcpClientDeps) => {
  const host: McpHost = deps.host ?? createWebMcpHost(deps.fetch)
  const initialServers = readStoredServers(deps.store)
  const initialGlobal = deps.store.get(ENABLED_STORAGE_KEY) !== 'false'
  const initialCimdUrl = deps.store.get(CIMD_URL_STORAGE_KEY) ?? ''

  const initialRuntimes: Record<string, McpServerRuntimeState> = {}
  for (const srv of initialServers) {
    initialRuntimes[srv.id] = srv.enabled ? { phase: 'disconnected' } : { phase: 'disabled' }
  }

  const useStore = create<McpStoreState>(() => ({
    globalEnabled: initialGlobal,
    cimdUrl: initialCimdUrl,
    servers: initialServers,
    runtimes: initialRuntimes,
    secretsByServer: {},
    pendingDockBySession: {},
    activeAppBySession: {},
    picker: null,
  }))

  let activeSessionId: string | null = null
  let disposed = false
  const sessionGrants = new Map<string, Set<string>>()
  const progressHandlers = new Map<string, (phase: string, detail?: string) => void>()
  const connectEpochs = new Map<string, number>()

  const bumpConnectEpoch = (serverId: string): number => {
    const next = (connectEpochs.get(serverId) ?? 0) + 1
    connectEpochs.set(serverId, next)
    return next
  }

  const isCurrentConnectEpoch = (serverId: string, epoch: number): boolean =>
    !disposed && connectEpochs.get(serverId) === epoch

  const setSecretSummary = (serverId: string, summary: McpSecretSummary | undefined) => {
    if (disposed) {
      return
    }
    useStore.setState((state) => {
      if (summary === undefined) {
        if (!Object.hasOwn(state.secretsByServer, serverId)) {
          return state
        }
        const next = Object.fromEntries(
          Object.entries(state.secretsByServer).filter(([key]) => key !== serverId)
        )
        return { secretsByServer: next }
      }
      return {
        secretsByServer: { ...state.secretsByServer, [serverId]: summary },
      }
    })
  }

  const hasSecretPatchOps = (secrets?: McpSecretPatch): boolean =>
    Boolean(
      secrets &&
      (Object.keys(secrets.setEnv ?? {}).length > 0 ||
        (secrets.removeEnv?.length ?? 0) > 0 ||
        Object.keys(secrets.setHeaders ?? {}).length > 0 ||
        (secrets.removeHeaders?.length ?? 0) > 0 ||
        secrets.clearOauth)
    )

  const grantKey = (serverId: string, toolName: string) => `${serverId}::${toolName}`

  const persistServers = (servers: readonly McpServerRecord[]) => {
    deps.store.set(SERVERS_STORAGE_KEY, JSON.stringify(servers))
  }

  const setRuntime = (serverId: string, runtime: McpServerRuntimeState) => {
    if (disposed) {
      return
    }
    useStore.setState((state) => ({
      runtimes: { ...state.runtimes, [serverId]: runtime },
    }))
  }

  const setPendingDock = (sessionId: string, dock: McpPendingDock | undefined) => {
    if (disposed) {
      return
    }
    useStore.setState((state) => {
      if (dock === undefined) {
        if (!Object.hasOwn(state.pendingDockBySession, sessionId)) {
          return state
        }
        const next = Object.fromEntries(
          Object.entries(state.pendingDockBySession).filter(([key]) => key !== sessionId)
        )
        return { pendingDockBySession: next }
      }
      return {
        pendingDockBySession: { ...state.pendingDockBySession, [sessionId]: dock },
      }
    })
  }

  const connectServer = async (id: string): Promise<void> => {
    const server = useStore.getState().servers.find((s) => s.id === id)
    if (!server) {
      return
    }
    const epoch = bumpConnectEpoch(id)
    if (!server.enabled) {
      await host.disconnect(id).catch(() => undefined)
      if (isCurrentConnectEpoch(id, epoch)) {
        setRuntime(id, { phase: 'disabled' })
      }
      return
    }
    if (server.config.transport === 'stdio' && !host.supportsStdio) {
      setRuntime(id, {
        phase: 'error',
        message: 'Local command MCP servers require the desktop app.',
      })
      return
    }
    setRuntime(id, { phase: 'connecting' })
    try {
      const result = await host.connect(id, server.config)
      if (!isCurrentConnectEpoch(id, epoch)) {
        return
      }
      if (result.status === 'authRequired') {
        setRuntime(id, { phase: 'auth_required', challenge: result.challenge })
        return
      }
      const primitives = await host.listPrimitives(id, server.config, {
        includeTools: result.capabilities.tools,
        includeResources: result.capabilities.resources,
        includePrompts: result.capabilities.prompts,
      })
      if (!isCurrentConnectEpoch(id, epoch)) {
        return
      }
      const tools = primitives.tools.flatMap((raw) => {
        const parsed = parseRawToolSpec(raw)
        return parsed ? [parsed] : []
      })
      const resources = primitives.resources.flatMap((raw) => {
        const parsed = parseRawResourceSpec(raw)
        return parsed ? [parsed] : []
      })
      const resourceTemplates = primitives.resourceTemplates.flatMap((raw) => {
        const parsed = parseRawResourceTemplateSpec(raw)
        return parsed ? [parsed] : []
      })
      const prompts = primitives.prompts.flatMap((raw) => {
        const parsed = parseRawPromptSpec(raw)
        return parsed ? [parsed] : []
      })
      setRuntime(id, {
        phase: 'ready',
        era: result.era,
        serverInfo: result.serverInfo,
        capabilities: result.capabilities,
        instructions: result.instructions ?? null,
        tools,
        resources,
        resourceTemplates,
        prompts,
        primitivesFetchedAt: Date.now(),
        ttlMs: primitives.ttlMs ?? result.ttlMs ?? DEFAULT_PRIMITIVES_TTL_MS,
      })
    } catch (error) {
      if (isCurrentConnectEpoch(id, epoch)) {
        setRuntime(id, { phase: 'error', message: messageOf(error) })
      }
    }
  }

  const cancelConnect = async (id: string): Promise<void> => {
    bumpConnectEpoch(id)
    await host.disconnect(id).catch(() => undefined)
    const server = useStore.getState().servers.find((s) => s.id === id)
    if (!server) {
      return
    }
    setRuntime(id, server.enabled ? { phase: 'disconnected' } : { phase: 'disabled' })
  }

  const refreshServer = async (id: string): Promise<void> => {
    const server = useStore.getState().servers.find((s) => s.id === id)
    if (!server || !server.enabled) {
      return
    }
    const current = useStore.getState().runtimes[id]
    if (!current || current.phase !== 'ready') {
      await connectServer(id)
      return
    }
    try {
      const primitives = await host.listPrimitives(id, server.config, {
        includeTools: current.capabilities.tools,
        includeResources: current.capabilities.resources,
        includePrompts: current.capabilities.prompts,
      })
      if (disposed) {
        return
      }
      setRuntime(id, {
        ...current,
        tools: primitives.tools.flatMap((raw) => {
          const parsed = parseRawToolSpec(raw)
          return parsed ? [parsed] : []
        }),
        resources: primitives.resources.flatMap((raw) => {
          const parsed = parseRawResourceSpec(raw)
          return parsed ? [parsed] : []
        }),
        resourceTemplates: primitives.resourceTemplates.flatMap((raw) => {
          const parsed = parseRawResourceTemplateSpec(raw)
          return parsed ? [parsed] : []
        }),
        prompts: primitives.prompts.flatMap((raw) => {
          const parsed = parseRawPromptSpec(raw)
          return parsed ? [parsed] : []
        }),
        primitivesFetchedAt: Date.now(),
        ttlMs: primitives.ttlMs ?? current.ttlMs,
      })
    } catch (error) {
      if (!disposed) {
        setRuntime(id, { phase: 'error', message: messageOf(error) })
      }
    }
  }

  const requestApproval: McpClientPort['requestApproval'] = (params) => {
    if (params.signal.aborted) {
      return Promise.resolve('aborted')
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (decision: McpApprovalDecision | 'aborted') => {
        if (settled) {
          return
        }
        settled = true
        params.signal.removeEventListener('abort', onAbort)
        if (useStore.getState().pendingDockBySession[params.sessionId]?.id === dock.id) {
          setPendingDock(params.sessionId, undefined)
        }
        if (decision === 'allow-session' && params.allowSessionGrant) {
          let set = sessionGrants.get(params.sessionId)
          if (!set) {
            set = new Set()
            sessionGrants.set(params.sessionId, set)
          }
          set.add(grantKey(params.serverId, params.toolName))
        }
        resolve(decision)
      }
      const onAbort = () => finish('aborted')
      const dock: McpPendingDock = {
        kind: 'approval',
        id: deps.newId(),
        sessionId: params.sessionId,
        serverId: params.serverId,
        serverName: params.serverName,
        toolName: params.toolName,
        toolTitle: params.toolTitle,
        arguments: params.arguments,
        allowSessionGrant: params.allowSessionGrant,
        resolve: finish,
        abort: onAbort,
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
      setPendingDock(params.sessionId, dock)
    })
  }

  const requestElicitationForm: McpClientPort['requestElicitationForm'] = (params) => {
    if (params.signal.aborted) {
      return Promise.resolve('aborted')
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (response: McpElicitationResponse | 'aborted') => {
        if (settled) {
          return
        }
        settled = true
        params.signal.removeEventListener('abort', onAbort)
        if (useStore.getState().pendingDockBySession[params.sessionId]?.id === dock.id) {
          setPendingDock(params.sessionId, undefined)
        }
        resolve(response)
      }
      const onAbort = () => finish('aborted')
      const dock: McpPendingDock = {
        kind: 'elicitation_form',
        id: deps.newId(),
        sessionId: params.sessionId,
        serverId: params.serverId,
        serverName: params.serverName,
        message: params.message,
        requestedSchema: params.requestedSchema,
        resolve: finish,
        abort: onAbort,
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
      setPendingDock(params.sessionId, dock)
    })
  }

  const requestElicitationUrl: McpClientPort['requestElicitationUrl'] = (params) => {
    if (params.signal.aborted) {
      return Promise.resolve('aborted')
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (response: McpElicitationResponse | 'aborted') => {
        if (settled) {
          return
        }
        settled = true
        params.signal.removeEventListener('abort', onAbort)
        if (useStore.getState().pendingDockBySession[params.sessionId]?.id === dock.id) {
          setPendingDock(params.sessionId, undefined)
        }
        resolve(response)
      }
      const onAbort = () => finish('aborted')
      const dock: McpPendingDock = {
        kind: 'elicitation_url',
        id: deps.newId(),
        sessionId: params.sessionId,
        serverId: params.serverId,
        serverName: params.serverName,
        message: params.message,
        url: params.url,
        resolve: finish,
        abort: onAbort,
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
      setPendingDock(params.sessionId, dock)
    })
  }

  const fulfillInputRequests = async (
    sessionId: string,
    serverId: string,
    serverName: string,
    inputRequests: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Record<string, unknown> | 'aborted'> => {
    const responses: Record<string, unknown> = {}
    for (const [key, rawReq] of Object.entries(inputRequests)) {
      if (signal.aborted) {
        return 'aborted'
      }
      const req = rawReq && typeof rawReq === 'object' ? (rawReq as Record<string, unknown>) : {}
      const message =
        typeof req.message === 'string' && req.message.trim()
          ? req.message.trim()
          : 'Additional input is needed to continue.'
      const mode = req.mode === 'url' || typeof req.url === 'string' ? 'url' : 'form'
      if (mode === 'url' && typeof req.url === 'string') {
        const res = await requestElicitationUrl({
          sessionId,
          serverId,
          serverName,
          message,
          url: req.url,
          signal,
        })
        if (res === 'aborted') {
          return 'aborted'
        }
        responses[key] = res
      } else {
        const schema =
          req.requestedSchema && typeof req.requestedSchema === 'object'
            ? (req.requestedSchema as Record<string, unknown>)
            : req.schema && typeof req.schema === 'object'
              ? (req.schema as Record<string, unknown>)
              : { type: 'object', properties: {} }
        const res = await requestElicitationForm({
          sessionId,
          serverId,
          serverName,
          message,
          requestedSchema: schema,
          signal,
        })
        if (res === 'aborted') {
          return 'aborted'
        }
        responses[key] = res
      }
    }
    return responses
  }

  const executeTool: McpClientPort['executeTool'] = async (params) => {
    const server = useStore.getState().servers.find((s) => s.id === params.serverId)
    if (!server) {
      return { outcome: null, error: 'MCP server no longer exists.' }
    }
    if (params.signal.aborted) {
      return { outcome: null, aborted: true }
    }

    let inputResponses: Record<string, unknown> | null = null
    let requestState: unknown = null

    for (let round = 0; round <= MAX_MRTR_ROUNDS; round += 1) {
      if (params.signal.aborted) {
        return { outcome: null, aborted: true }
      }
      const requestId = deps.newId()
      const onAbort = () => {
        void host.cancelRequest(server.id, requestId).catch(() => undefined)
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
      if (params.onProgress) {
        progressHandlers.set(`${server.id}::${requestId}`, params.onProgress)
      }
      let outcome: McpCallOutcome
      try {
        outcome = await host.callTool({
          serverId: server.id,
          config: server.config,
          requestId,
          name: params.toolName,
          arguments: params.arguments,
          inputResponses,
          requestState,
        })
      } catch (error) {
        if (params.signal.aborted) {
          return { outcome: null, aborted: true }
        }
        return { outcome: null, error: messageOf(error) }
      } finally {
        params.signal.removeEventListener('abort', onAbort)
        progressHandlers.delete(`${server.id}::${requestId}`)
      }

      if (outcome.kind === 'complete') {
        return { outcome }
      }
      if (outcome.kind === 'authRequired') {
        setRuntime(server.id, { phase: 'auth_required', challenge: outcome.challenge })
        return { outcome: null, authRequired: outcome.challenge }
      }
      if (outcome.kind === 'inputRequired') {
        if (round === MAX_MRTR_ROUNDS) {
          return {
            outcome: null,
            error: 'MCP server exceeded the maximum number of follow-up input rounds.',
          }
        }
        params.onProgress?.('waiting_input')
        const fulfilled = await fulfillInputRequests(
          params.sessionId,
          server.id,
          server.name,
          outcome.inputRequests,
          params.signal
        )
        if (fulfilled === 'aborted') {
          return { outcome: null, aborted: true }
        }
        inputResponses = fulfilled
        requestState = outcome.requestState ?? null
        params.onProgress?.('running')
        continue
      }
      if (outcome.kind === 'taskCreated') {
        const taskId = outcome.taskId
        let pollMs = Math.min(
          MAX_TASK_POLL_MS,
          Math.max(MIN_TASK_POLL_MS, outcome.pollIntervalMs ?? 1500)
        )
        params.onProgress?.('task', outcome.statusMessage ?? undefined)
        for (let poll = 0; poll < MAX_TASK_POLLS; poll += 1) {
          const awake = await sleepWithAbort(pollMs, params.signal)
          if (!awake) {
            await host
              .taskAction({
                serverId: server.id,
                config: server.config,
                action: 'cancel',
                taskId,
              })
              .catch(() => undefined)
            return { outcome: null, aborted: true }
          }
          const taskState = await host.taskAction({
            serverId: server.id,
            config: server.config,
            action: 'get',
            taskId,
          })
          if (taskState.kind === 'completed') {
            if (taskState.result.kind === 'complete') {
              return { outcome: taskState.result }
            }
            return { outcome: null, error: 'MCP task completed without a tool result.' }
          }
          if (taskState.kind === 'failed') {
            return { outcome: null, error: taskState.message }
          }
          if (taskState.kind === 'cancelled') {
            return { outcome: null, aborted: true }
          }
          if (taskState.kind === 'inputRequired') {
            params.onProgress?.('waiting_input', taskState.statusMessage ?? undefined)
            const fulfilled = await fulfillInputRequests(
              params.sessionId,
              server.id,
              server.name,
              taskState.inputRequests,
              params.signal
            )
            if (fulfilled === 'aborted') {
              await host
                .taskAction({
                  serverId: server.id,
                  config: server.config,
                  action: 'cancel',
                  taskId,
                })
                .catch(() => undefined)
              return { outcome: null, aborted: true }
            }
            const updated = await host.taskAction({
              serverId: server.id,
              config: server.config,
              action: 'update',
              taskId,
              inputResponses: fulfilled,
            })
            if (updated.kind === 'completed' && updated.result.kind === 'complete') {
              return { outcome: updated.result }
            }
            if (updated.kind === 'failed') {
              return { outcome: null, error: updated.message }
            }
            params.onProgress?.('task')
            continue
          }
          pollMs = Math.min(
            MAX_TASK_POLL_MS,
            Math.max(MIN_TASK_POLL_MS, taskState.pollIntervalMs ?? pollMs)
          )
          params.onProgress?.('task', taskState.statusMessage ?? undefined)
        }
        return { outcome: null, error: 'MCP background task timed out before completing.' }
      }
    }
    return { outcome: null, error: 'MCP tool call did not finish.' }
  }

  // Subscribe to host live events.
  const unsubHostProgress = host.onProgress((payload: McpProgressPayload) => {
    const detail = payload.message ?? undefined
    if (payload.requestId) {
      progressHandlers.get(`${payload.serverId}::${payload.requestId}`)?.('running', detail)
      return
    }
    const tokenKey = typeof payload.progressToken === 'string' ? payload.progressToken : null
    if (tokenKey) {
      progressHandlers.get(`${payload.serverId}::${tokenKey}`)?.('running', detail)
    }
  })

  const unsubHostListChanged = host.onListChanged((payload) => {
    void refreshServer(payload.serverId)
  })

  const unsubLegacyElicitation = host.onLegacyElicitation(
    (payload: McpLegacyElicitationPayload) => {
      const targetSession = activeSessionId
      const server = useStore.getState().servers.find((s) => s.id === payload.serverId)
      if (!targetSession || !server) {
        void host
          .respondLegacyElicitation(payload.serverId, payload.rpcId, { action: 'cancel' })
          .catch(() => undefined)
        return
      }
      const controller = new AbortController()
      const run = async () => {
        const response =
          payload.mode === 'url' && payload.url
            ? await requestElicitationUrl({
                sessionId: targetSession,
                serverId: server.id,
                serverName: server.name,
                message: payload.message,
                url: payload.url,
                signal: controller.signal,
              })
            : await requestElicitationForm({
                sessionId: targetSession,
                serverId: server.id,
                serverName: server.name,
                message: payload.message,
                requestedSchema: payload.requestedSchema ?? { type: 'object', properties: {} },
                signal: controller.signal,
              })
        await host
          .respondLegacyElicitation(
            payload.serverId,
            payload.rpcId,
            response === 'aborted' ? { action: 'cancel' } : response
          )
          .catch(() => undefined)
      }
      void run()
    }
  )

  // Subscribe to Spine lifecycle facts.
  const unsubActive = deps.log.subscribe<ActiveSessionChanged>(
    'ActiveSessionChanged',
    ({ fact }) => {
      activeSessionId = fact.sessionId
    },
    { replaySticky: true }
  )

  const unsubDeleted = deps.log.subscribe<SessionDeleted>('SessionDeleted', ({ fact }) => {
    sessionGrants.delete(fact.sessionId)
    useStore.getState().pendingDockBySession[fact.sessionId]?.abort()
    useStore.setState((state) => {
      if (!Object.hasOwn(state.activeAppBySession, fact.sessionId)) {
        return state
      }
      const nextApps = Object.fromEntries(
        Object.entries(state.activeAppBySession).filter(([key]) => key !== fact.sessionId)
      )
      return { activeAppBySession: nextApps }
    })
  })

  const unsubReplaced = deps.log.subscribe<SessionHistoryReplaced>('SessionHistoryReplaced', () => {
    sessionGrants.clear()
    for (const dock of Object.values(useStore.getState().pendingDockBySession)) {
      dock?.abort()
    }
    useStore.setState({ pendingDockBySession: {}, activeAppBySession: {} })
  })

  const port: McpClientPort = {
    supportsStdio: host.supportsStdio,
    isGlobalEnabled: () => useStore.getState().globalEnabled,
    setGlobalEnabled: (enabled) => {
      deps.store.set(ENABLED_STORAGE_KEY, String(enabled))
      useStore.setState({ globalEnabled: enabled })
    },
    getCimdUrl: () => useStore.getState().cimdUrl,
    setCimdUrl: (url) => {
      const cleaned = url.trim()
      deps.store.set(CIMD_URL_STORAGE_KEY, cleaned)
      useStore.setState({ cimdUrl: cleaned })
    },
    getServers: () => useStore.getState().servers,
    getRuntime: (serverId) => useStore.getState().runtimes[serverId] ?? { phase: 'disconnected' },
    getRuntimes: () => useStore.getState().runtimes,
    getSecretSummaries: () => useStore.getState().secretsByServer,
    refreshSecretSummary: async (serverId) => {
      const diag = await host.getDiagnostics(serverId)
      setSecretSummary(serverId, diag.secrets)
      return diag.secrets
    },
    getDiagnostics: async (serverId) => {
      const diag = await host.getDiagnostics(serverId)
      setSecretSummary(serverId, diag.secrets)
      return diag
    },
    getPendingDock: (sessionId) => useStore.getState().pendingDockBySession[sessionId],
    getActiveApp: (sessionId) => useStore.getState().activeAppBySession[sessionId],
    getPicker: () => useStore.getState().picker,
    openPicker: (request) => useStore.setState({ picker: request }),
    closePicker: () => useStore.setState({ picker: null }),
    subscribe: (listener) => useStore.subscribe(() => listener()),
    addServer: async (draft, secrets, options) => {
      if (draft.config.transport === 'http') {
        const checked = validateRemoteUrl(draft.config.url)
        if (!checked.ok) {
          throw new Error(
            checked.reason === 'insecureUrl'
              ? 'Only https:// URLs or local loopback addresses are allowed'
              : 'Invalid MCP server URL'
          )
        }
      }
      const record: McpServerRecord = {
        ...draft,
        id: makeServerId(draft.name, deps.newId),
      }
      if (hasSecretPatchOps(secrets) && secrets) {
        const summary = await host.setSecrets(record.id, secrets)
        setSecretSummary(record.id, summary)
      }
      const next = [...useStore.getState().servers, record]
      persistServers(next)
      useStore.setState((state) => ({
        servers: next,
        runtimes: {
          ...state.runtimes,
          [record.id]: record.enabled ? { phase: 'disconnected' } : { phase: 'disabled' },
        },
      }))
      deps.notify?.show({
        text: (locale) => mcpMessages.translate(locale, 'mcpServerAdded', { name: record.name }),
      })
      if (record.enabled) {
        if (options?.waitForConnect === false) {
          void connectServer(record.id)
        } else {
          await connectServer(record.id)
        }
      }
      return record
    },
    importServersFromJson: async (raw, options) => {
      const parsed = parseMcpJsonImport(raw)
      if (!parsed.ok) {
        return parsed
      }
      if (
        !host.supportsStdio &&
        parsed.items.some((item) => item.server.config.transport === 'stdio')
      ) {
        return { ok: false, reason: 'stdioUnsupported' }
      }
      const added: McpServerRecord[] = []
      for (const item of parsed.items) {
        added.push(await port.addServer(item.server, item.secrets, options))
      }
      return { ok: true, added }
    },
    addLocalCommandServer: async (input) => {
      if (!host.supportsStdio) {
        return { ok: false, reason: 'stdioUnsupported' }
      }
      const parsedCmd = parseCommandLine(input.commandLine)
      if (!parsedCmd.ok) {
        return parsedCmd
      }
      const plainEnv: Record<string, string> = {}
      const secretEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(input.env ?? {})) {
        if (isLikelySecretKey(k)) {
          secretEnv[k] = v
        } else {
          plainEnv[k] = v
        }
      }
      const server = await port.addServer(
        {
          name:
            input.name?.trim() || deriveServerNameFromCommand(parsedCmd.command, parsedCmd.args),
          enabled: true,
          approvalPolicy: 'ask-changes',
          config: {
            transport: 'stdio',
            command: parsedCmd.command,
            args: parsedCmd.args,
            env: plainEnv,
            ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : { cwd: null }),
          },
          disabledTools: [],
        },
        Object.keys(secretEnv).length > 0 ? { setEnv: secretEnv } : undefined
      )
      return { ok: true, server }
    },
    updateServer: async (id, patch, secrets, options) => {
      const prev = useStore.getState().servers.find((s) => s.id === id)
      if (!prev) {
        return
      }
      if (patch.config?.transport === 'http') {
        const checked = validateRemoteUrl(patch.config.url)
        if (!checked.ok) {
          throw new Error(
            checked.reason === 'insecureUrl'
              ? 'Only https:// URLs or local loopback addresses are allowed'
              : 'Invalid MCP server URL'
          )
        }
      }
      const secretsChanged = hasSecretPatchOps(secrets)
      if (secretsChanged && secrets) {
        const summary = await host.setSecrets(id, secrets)
        setSecretSummary(id, summary)
      }
      const updated: McpServerRecord = { ...prev, ...patch, id }
      const next = useStore.getState().servers.map((s) => (s.id === id ? updated : s))
      persistServers(next)
      useStore.setState({ servers: next })

      const connectionAffected =
        patch.config !== undefined ||
        patch.enabled !== undefined ||
        patch.oauthClientId !== undefined ||
        patch.oauthScopes !== undefined ||
        secretsChanged
      if (!connectionAffected) {
        return
      }

      if (updated.enabled) {
        if (options?.waitForConnect === false) {
          void connectServer(id)
        } else {
          await connectServer(id)
        }
      } else {
        bumpConnectEpoch(id)
        await host.disconnect(id).catch(() => undefined)
        setRuntime(id, { phase: 'disabled' })
      }
    },
    removeServer: async (id) => {
      const removed = useStore.getState().servers.find((s) => s.id === id)
      bumpConnectEpoch(id)
      await host.disconnect(id).catch(() => undefined)
      await host.clearSecrets(id).catch(() => undefined)
      const next = useStore.getState().servers.filter((s) => s.id !== id)
      persistServers(next)
      useStore.setState((state) => {
        const nextRuntimes = Object.fromEntries(
          Object.entries(state.runtimes).filter(([key]) => key !== id)
        )
        const nextSecrets = Object.fromEntries(
          Object.entries(state.secretsByServer).filter(([key]) => key !== id)
        )
        return { servers: next, runtimes: nextRuntimes, secretsByServer: nextSecrets }
      })
      if (removed) {
        deps.notify?.show({
          text: (locale) =>
            mcpMessages.translate(locale, 'mcpServerRemoved', { name: removed.name }),
        })
      }
    },
    toggleServer: async (id, enabled) => {
      const prev = useStore.getState().servers.find((s) => s.id === id)
      if (!prev || prev.enabled === enabled) {
        return
      }
      const next = useStore.getState().servers.map((s) => (s.id === id ? { ...s, enabled } : s))
      persistServers(next)
      useStore.setState({ servers: next })
      if (enabled) {
        await connectServer(id)
      } else {
        bumpConnectEpoch(id)
        await host.disconnect(id).catch(() => undefined)
        setRuntime(id, { phase: 'disabled' })
      }
    },
    toggleServerTool: (serverId, toolName, enabled) => {
      const prev = useStore.getState().servers.find((s) => s.id === serverId)
      if (!prev) {
        return
      }
      const set = new Set(prev.disabledTools)
      if (enabled) {
        set.delete(toolName)
      } else {
        set.add(toolName)
      }
      const next = useStore
        .getState()
        .servers.map((s) => (s.id === serverId ? { ...s, disabledTools: [...set].sort() } : s))
      persistServers(next)
      useStore.setState({ servers: next })
    },
    connectServer,
    cancelConnect,
    refreshServer,
    startOAuth: async (serverId) => {
      const server = useStore.getState().servers.find((s) => s.id === serverId)
      if (!server || server.config.transport !== 'http') {
        return
      }
      const rt = useStore.getState().runtimes[serverId]
      const challenge = rt?.phase === 'auth_required' ? rt.challenge : undefined
      try {
        const res = await host.startOAuth({
          serverId,
          serverUrl: server.config.url,
          resourceMetadataUrl: challenge?.resourceMetadataUrl ?? null,
          clientId: server.oauthClientId ?? null,
          scopes: server.oauthScopes ?? challenge?.scope ?? null,
          cimdUrl: useStore.getState().cimdUrl || null,
        })
        setSecretSummary(serverId, res.summary)
        deps.notify?.show({
          text: (locale) =>
            mcpMessages.translate(locale, 'mcpServerSignedIn', { name: server.name }),
        })
        await connectServer(serverId)
      } catch (error) {
        const msg = messageOf(error)
        deps.notify?.show({
          tone: 'error',
          text: (locale) =>
            mcpMessages.translate(locale, 'mcpServerSignInFailed', {
              name: server.name,
              message: msg,
            }),
        })
        throw error
      }
    },
    cancelOAuth: (serverId) => host.cancelOAuth(serverId),
    signOutOAuth: async (serverId) => {
      const summary = await host.setSecrets(serverId, { clearOauth: true })
      setSecretSummary(serverId, summary)
      await host.disconnect(serverId).catch(() => undefined)
      await connectServer(serverId)
    },
    isToolGrantedForSession: (sessionId, serverId, toolName) =>
      sessionGrants.get(sessionId)?.has(grantKey(serverId, toolName)) ?? false,
    requestApproval,
    requestElicitationForm,
    requestElicitationUrl,
    executeTool,
    readResource: async (serverId, uri) => {
      const server = useStore.getState().servers.find((s) => s.id === serverId)
      if (!server) {
        throw new Error('MCP server not found')
      }
      return host.readResource(server.id, server.config, uri)
    },
    getPrompt: async (serverId, name, args) => {
      const server = useStore.getState().servers.find((s) => s.id === serverId)
      if (!server) {
        throw new Error('MCP server not found')
      }
      return host.getPrompt(server.id, server.config, name, args)
    },
    complete: async (serverId, reference, argumentName, argumentValue) => {
      const server = useStore.getState().servers.find((s) => s.id === serverId)
      if (!server) {
        return { values: [], hasMore: false }
      }
      return host.complete(server.id, server.config, reference, argumentName, argumentValue)
    },
    openAppInPanel: (sessionId, callId, embed: McpAppEmbedData) => {
      useStore.setState((state) => ({
        activeAppBySession: {
          ...state.activeAppBySession,
          [sessionId]: { sessionId, callId, embed },
        },
      }))
      deps.panel.open(sessionId)
    },
    closeAppPanel: (sessionId) => {
      deps.panel.close(sessionId)
    },
    isAppPanelOpen: (sessionId) => deps.panel.isOpen(sessionId),
    stageAppHtml: host.stageAppHtml
      ? (html, csp) => {
          const fn = host.stageAppHtml
          return fn ? fn(html, csp) : Promise.reject(new Error('App staging unavailable'))
        }
      : undefined,
    openExternal: deps.openExternal,
    sendFollowUp: deps.sendFollowUp,
    storeBlob: deps.blobs
      ? async (blob: Blob) => {
          const id = deps.newId()
          await deps.blobs?.put([{ id, blob }])
          return id
        }
      : undefined,
    newId: deps.newId,
  }

  const hydrate = async (): Promise<void> => {
    const enabledServers = useStore
      .getState()
      .servers.filter(
        (srv) => srv.enabled && (srv.config.transport === 'http' || host.supportsStdio)
      )
    await Promise.allSettled(enabledServers.map((srv) => connectServer(srv.id)))
  }

  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    unsubHostProgress()
    unsubHostListChanged()
    unsubLegacyElicitation()
    unsubActive()
    unsubDeleted()
    unsubReplaced()
    for (const dock of Object.values(useStore.getState().pendingDockBySession)) {
      dock?.abort()
    }
    progressHandlers.clear()
    sessionGrants.clear()
    connectEpochs.clear()
    for (const srv of useStore.getState().servers) {
      void host.disconnect(srv.id).catch(() => undefined)
    }
  }

  return {
    port,
    useStore,
    hydrate,
    dispose,
  }
}
