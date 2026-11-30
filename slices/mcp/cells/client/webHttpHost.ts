import type { HttpFetch } from '@deepseek-chat/spine/ports'
import type {
  McpAuthChallenge,
  McpCallOutcome,
  McpCompletionResult,
  McpConnectResult,
  McpDiagnostics,
  McpGetPromptResult,
  McpHost,
  McpListChangedPayload,
  McpOAuthStartResult,
  McpPrimitivesSnapshot,
  McpProgressPayload,
  McpProtocolEra,
  McpReadResourceResult,
  McpSecretPatch,
  McpSecretSummary,
  McpServerCapabilities,
  McpServerInfo,
  McpTaskOutcome,
  McpTransportConfig,
} from '../../kernel/index.js'

const MODERN_VERSION: McpProtocolEra = '2026-07-28'
const LEGACY_VERSION: McpProtocolEra = '2025-11-25'
const CLIENT_INFO = { name: 'deepseek-chat', version: '0.5.0' }
const CLIENT_CAPABILITIES = {
  elicitation: { form: {}, url: {} },
  extensions: {
    'io.modelcontextprotocol/tasks': {},
    'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  },
}

const parseCapabilities = (raw: unknown): McpServerCapabilities => {
  const caps = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const ext =
    caps.extensions && typeof caps.extensions === 'object'
      ? (caps.extensions as Record<string, unknown>)
      : {}
  return {
    tools: Boolean(caps.tools),
    resources: Boolean(caps.resources),
    prompts: Boolean(caps.prompts),
    completions: Boolean(caps.completions),
    tasks: Boolean(ext['io.modelcontextprotocol/tasks'] || caps.tasks),
    uiApps: Boolean(ext['io.modelcontextprotocol/ui']),
  }
}

const parseServerInfo = (result: Record<string, unknown>): McpServerInfo => {
  const meta =
    result._meta && typeof result._meta === 'object'
      ? (result._meta as Record<string, unknown>)
      : {}
  const infoRaw = result.serverInfo ?? meta['io.modelcontextprotocol/serverInfo']
  const info = infoRaw && typeof infoRaw === 'object' ? (infoRaw as Record<string, unknown>) : {}
  return {
    name: typeof info.name === 'string' && info.name ? info.name : 'MCP server',
    version: typeof info.version === 'string' ? info.version : null,
    title: typeof info.title === 'string' ? info.title : null,
    websiteUrl: typeof info.websiteUrl === 'string' ? info.websiteUrl : null,
  }
}

const parseCallOutcome = (result: Record<string, unknown>): McpCallOutcome => {
  if (result.resultType === 'input_required') {
    return {
      kind: 'inputRequired',
      inputRequests:
        result.inputRequests && typeof result.inputRequests === 'object'
          ? (result.inputRequests as Record<string, unknown>)
          : {},
      requestState: result.requestState,
    }
  }
  const taskObj =
    result.task && typeof result.task === 'object'
      ? (result.task as Record<string, unknown>)
      : typeof result.taskId === 'string' && !Array.isArray(result.content)
        ? result
        : null
  if (taskObj && typeof taskObj.taskId === 'string') {
    return {
      kind: 'taskCreated',
      taskId: taskObj.taskId,
      status: typeof taskObj.status === 'string' ? taskObj.status : 'working',
      statusMessage: typeof taskObj.statusMessage === 'string' ? taskObj.statusMessage : null,
      pollIntervalMs: typeof taskObj.pollInterval === 'number' ? taskObj.pollInterval : null,
    }
  }
  return {
    kind: 'complete',
    content: Array.isArray(result.content) ? (result.content as Record<string, unknown>[]) : [],
    structuredContent: result.structuredContent,
    isError: result.isError === true,
    meta:
      result._meta && typeof result._meta === 'object'
        ? (result._meta as Record<string, unknown>)
        : null,
  }
}

const parseTaskOutcome = (taskId: string, res: Record<string, unknown>): McpTaskOutcome => {
  const status = typeof res.status === 'string' ? res.status : 'working'
  if (status === 'completed') {
    const inner =
      res.result && typeof res.result === 'object' ? (res.result as Record<string, unknown>) : res
    return { kind: 'completed', taskId, result: parseCallOutcome(inner) }
  }
  if (status === 'input_required') {
    return {
      kind: 'inputRequired',
      taskId,
      inputRequests:
        res.inputRequests && typeof res.inputRequests === 'object'
          ? (res.inputRequests as Record<string, unknown>)
          : {},
      statusMessage: typeof res.statusMessage === 'string' ? res.statusMessage : null,
    }
  }
  if (status === 'failed') {
    return {
      kind: 'failed',
      taskId,
      message: typeof res.statusMessage === 'string' ? res.statusMessage : 'MCP task failed',
    }
  }
  if (status === 'cancelled') {
    return { kind: 'cancelled', taskId }
  }
  return {
    kind: 'working',
    taskId,
    status,
    statusMessage: typeof res.statusMessage === 'string' ? res.statusMessage : null,
    pollIntervalMs: typeof res.pollInterval === 'number' ? res.pollInterval : null,
  }
}

const parseWwwAuth = (raw: string | null): McpAuthChallenge => {
  if (!raw) {
    return { error: 'unauthorized' }
  }
  const matchField = (key: string): string | null => {
    const m = new RegExp(`${key}="([^"]*)"`, 'i').exec(raw)
    return m?.[1] ?? null
  }
  return {
    resourceMetadataUrl: matchField('resource_metadata'),
    scope: matchField('scope'),
    error: matchField('error') ?? 'unauthorized',
    errorDescription: matchField('error_description'),
  }
}

/**
 * Browser fallback `McpHost` using injected `HttpFetch` for CORS-enabled remote Streamable HTTP
 * MCP servers (`2026-07-28` stateless core + `2025-11-25` fallback). Stdio servers require desktop.
 */
export const createWebMcpHost = (httpFetch: HttpFetch): McpHost => {
  let nextRpcId = 1
  const sessions = new Map<string, { era: McpProtocolEra; sessionId: string | null }>()
  const secretHeaders = new Map<string, Record<string, string>>()
  const inflight = new Map<string, AbortController>()
  const progressListeners = new Set<(payload: McpProgressPayload) => void>()
  const listChangedListeners = new Set<(payload: McpListChangedPayload) => void>()

  const sendRpc = async (
    serverId: string,
    config: McpTransportConfig,
    method: string,
    params: Record<string, unknown>,
    options: {
      readonly targetName?: string
      readonly requestId?: string
      readonly eraOverride?: McpProtocolEra
    } = {}
  ): Promise<
    | { readonly kind: 'ok'; readonly result: Record<string, unknown> }
    | {
        readonly kind: 'rpcError'
        readonly code: number
        readonly message: string
        readonly data?: unknown
      }
    | { readonly kind: 'authRequired'; readonly challenge: McpAuthChallenge }
  > => {
    if (config.transport !== 'http') {
      throw new Error('Local command MCP servers require the desktop app.')
    }
    const session = sessions.get(serverId)
    const era = options.eraOverride ?? session?.era ?? MODERN_VERSION
    const rpcId = nextRpcId++
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(era === MODERN_VERSION || method !== 'initialize' ? { 'MCP-Protocol-Version': era } : {}),
      ...(era === MODERN_VERSION
        ? {
            'Mcp-Method': method,
            ...(options.targetName ? { 'Mcp-Name': options.targetName } : {}),
          }
        : session?.sessionId
          ? { 'Mcp-Session-Id': session.sessionId }
          : {}),
      ...config.headers,
      ...(secretHeaders.get(serverId) ?? {}),
    }

    const meta: Record<string, unknown> =
      era === MODERN_VERSION
        ? {
            'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
            'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
            'io.modelcontextprotocol/clientCapabilities': CLIENT_CAPABILITIES,
            ...(options.requestId ? { progressToken: options.requestId } : {}),
          }
        : options.requestId
          ? { progressToken: options.requestId }
          : {}

    const bodyParams = Object.keys(meta).length > 0 ? { ...params, _meta: meta } : params
    const controller = new AbortController()
    const key = options.requestId ? `${serverId}::${options.requestId}` : null
    if (key) {
      inflight.set(key, controller)
    }
    try {
      const response = await httpFetch(config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params: bodyParams }),
        signal: controller.signal,
      })
      const returnedSid = response.headers.get('mcp-session-id')
      if (returnedSid) {
        const current = sessions.get(serverId)
        sessions.set(serverId, { era: current?.era ?? era, sessionId: returnedSid })
      }
      if (response.status === 401 || response.status === 403) {
        return {
          kind: 'authRequired',
          challenge: parseWwwAuth(response.headers.get('www-authenticate')),
        }
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(
          `MCP server returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`
        )
      }
      const ct = (response.headers.get('content-type') ?? '').toLowerCase()
      const handleMsg = (msg: Record<string, unknown>) => {
        if (typeof msg.method === 'string' && msg.id === undefined) {
          if (
            msg.method === 'notifications/progress' &&
            msg.params &&
            typeof msg.params === 'object'
          ) {
            const p = msg.params as Record<string, unknown>
            const payload: McpProgressPayload = {
              serverId,
              requestId: options.requestId ?? null,
              progressToken: p.progressToken,
              progress: typeof p.progress === 'number' ? p.progress : null,
              total: typeof p.total === 'number' ? p.total : null,
              message: typeof p.message === 'string' ? p.message : null,
            }
            for (const fn of [...progressListeners]) {
              fn(payload)
            }
          } else if (
            msg.method === 'notifications/tools/list_changed' ||
            msg.method === 'notifications/resources/list_changed' ||
            msg.method === 'notifications/prompts/list_changed'
          ) {
            const kind = msg.method.includes('tools')
              ? 'tools'
              : msg.method.includes('resources')
                ? 'resources'
                : 'prompts'
            for (const fn of [...listChangedListeners]) {
              fn({ serverId, kind })
            }
          }
          return null
        }
        if (msg.id !== rpcId) {
          return null
        }
        if (msg.error && typeof msg.error === 'object') {
          const err = msg.error as Record<string, unknown>
          return {
            kind: 'rpcError' as const,
            code: typeof err.code === 'number' ? err.code : -32603,
            message: typeof err.message === 'string' ? err.message : 'JSON-RPC error',
            data: err.data,
          }
        }
        return {
          kind: 'ok' as const,
          result:
            msg.result && typeof msg.result === 'object'
              ? (msg.result as Record<string, unknown>)
              : {},
        }
      }

      if (ct.includes('text/event-stream')) {
        const text = await response.text()
        const frames = text.replace(/\r\n/g, '\n').split('\n\n')
        for (const frame of frames) {
          const dataLines = frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
          if (dataLines.length === 0) {
            continue
          }
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
            const resolved = handleMsg(parsed)
            if (resolved) {
              return resolved
            }
          } catch {
            // Skip malformed SSE keepalive frames.
          }
        }
        throw new Error('MCP SSE stream closed without a matching JSON-RPC response')
      }

      const parsed = (await response.json()) as Record<string, unknown>
      const resolved = handleMsg(parsed)
      if (!resolved) {
        throw new Error('MCP response did not match request ID')
      }
      return resolved
    } finally {
      if (key) {
        inflight.delete(key)
      }
    }
  }

  const paginate = async (
    serverId: string,
    config: McpTransportConfig,
    method: string,
    field: string
  ): Promise<{
    readonly items: Record<string, unknown>[]
    readonly ttlMs: number | null
    readonly cacheScope: string | null
  }> => {
    const items: Record<string, unknown>[] = []
    let cursor: string | undefined
    let ttlMs: number | null = null
    let cacheScope: string | null = null
    for (let page = 0; page < 20; page += 1) {
      const res = await sendRpc(serverId, config, method, cursor ? { cursor } : {})
      if (res.kind === 'authRequired') {
        throw new Error('Authentication required for this MCP server')
      }
      if (res.kind === 'rpcError') {
        if (res.code === -32601) {
          break
        }
        throw new Error(`MCP ${method} failed (${res.code}): ${res.message}`)
      }
      if (ttlMs === null && typeof res.result.ttlMs === 'number') {
        ttlMs = res.result.ttlMs
      }
      if (cacheScope === null && typeof res.result.cacheScope === 'string') {
        cacheScope = res.result.cacheScope
      }
      if (Array.isArray(res.result[field])) {
        items.push(...(res.result[field] as Record<string, unknown>[]))
      }
      const next = typeof res.result.nextCursor === 'string' ? res.result.nextCursor : ''
      if (!next) {
        break
      }
      cursor = next
    }
    return { items, ttlMs, cacheScope }
  }

  return {
    supportsStdio: false,
    connect: async (serverId, config): Promise<McpConnectResult> => {
      try {
        const discover = await sendRpc(
          serverId,
          config,
          'server/discover',
          {},
          { eraOverride: MODERN_VERSION }
        )
        if (discover.kind === 'authRequired') {
          return { status: 'authRequired', challenge: discover.challenge }
        }
        if (discover.kind === 'ok') {
          sessions.set(serverId, { era: MODERN_VERSION, sessionId: null })
          return {
            status: 'ready',
            era: MODERN_VERSION,
            serverInfo: parseServerInfo(discover.result),
            capabilities: parseCapabilities(discover.result.capabilities),
            instructions:
              typeof discover.result.instructions === 'string'
                ? discover.result.instructions
                : null,
            ttlMs: typeof discover.result.ttlMs === 'number' ? discover.result.ttlMs : null,
          }
        }
        // Any JSON-RPC error on `server/discover` (including `-32002` / `-32602` pre-init errors
        // on `2025-*` servers) falls through to the legacy `initialize` handshake.
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/HTTP (?:400|404|405|422|500|501)\b/.test(message)) {
          throw error
        }
      }
      const init = await sendRpc(
        serverId,
        config,
        'initialize',
        {
          protocolVersion: LEGACY_VERSION,
          capabilities: CLIENT_CAPABILITIES,
          clientInfo: CLIENT_INFO,
        },
        { eraOverride: LEGACY_VERSION }
      )
      if (init.kind === 'authRequired') {
        return { status: 'authRequired', challenge: init.challenge }
      }
      if (init.kind === 'rpcError') {
        throw new Error(`MCP initialize failed (${init.code}): ${init.message}`)
      }
      const rawEra =
        typeof init.result.protocolVersion === 'string'
          ? init.result.protocolVersion
          : LEGACY_VERSION
      const era: McpProtocolEra =
        rawEra === '2026-07-28' ||
        rawEra === '2025-11-25' ||
        rawEra === '2025-06-18' ||
        rawEra === '2025-03-26'
          ? rawEra
          : LEGACY_VERSION
      const sessionId = sessions.get(serverId)?.sessionId ?? null
      sessions.set(serverId, { era, sessionId })
      if (config.transport === 'http') {
        await httpFetch(config.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': era,
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
            ...config.headers,
            ...(secretHeaders.get(serverId) ?? {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        }).catch(() => undefined)
      }
      return {
        status: 'ready',
        era,
        serverInfo: parseServerInfo(init.result),
        capabilities: parseCapabilities(init.result.capabilities),
        instructions:
          typeof init.result.instructions === 'string' ? init.result.instructions : null,
        ttlMs: null,
      }
    },
    disconnect: async (serverId) => {
      sessions.delete(serverId)
    },
    listPrimitives: async (serverId, config, options): Promise<McpPrimitivesSnapshot> => {
      const empty = { items: [] as Record<string, unknown>[], ttlMs: null, cacheScope: null }
      const tools = options.includeTools
        ? await paginate(serverId, config, 'tools/list', 'tools')
        : empty
      const resources = options.includeResources
        ? await paginate(serverId, config, 'resources/list', 'resources').catch(() => empty)
        : empty
      const templates = options.includeResources
        ? await paginate(serverId, config, 'resources/templates/list', 'resourceTemplates').catch(
            () => empty
          )
        : empty
      const prompts = options.includePrompts
        ? await paginate(serverId, config, 'prompts/list', 'prompts').catch(() => empty)
        : empty
      return {
        tools: tools.items,
        resources: resources.items,
        resourceTemplates: templates.items,
        prompts: prompts.items,
        ttlMs: tools.ttlMs ?? resources.ttlMs ?? prompts.ttlMs,
        cacheScope: tools.cacheScope ?? resources.cacheScope ?? prompts.cacheScope,
      }
    },
    callTool: async (params): Promise<McpCallOutcome> => {
      const body: Record<string, unknown> = {
        name: params.name,
        arguments: params.arguments,
        ...(params.inputResponses ? { inputResponses: params.inputResponses } : {}),
        ...(params.requestState !== undefined && params.requestState !== null
          ? { requestState: params.requestState }
          : {}),
      }
      const res = await sendRpc(params.serverId, params.config, 'tools/call', body, {
        targetName: params.name,
        requestId: params.requestId,
      })
      if (res.kind === 'authRequired') {
        return { kind: 'authRequired', challenge: res.challenge }
      }
      if (res.kind === 'rpcError') {
        throw new Error(`MCP tool "${params.name}" failed (${res.code}): ${res.message}`)
      }
      return parseCallOutcome(res.result)
    },
    cancelRequest: async (serverId, requestId) => {
      const key = `${serverId}::${requestId}`
      inflight.get(key)?.abort()
      inflight.delete(key)
    },
    readResource: async (serverId, config, uri): Promise<McpReadResourceResult> => {
      const res = await sendRpc(serverId, config, 'resources/read', { uri }, { targetName: uri })
      if (res.kind !== 'ok') {
        throw new Error(res.kind === 'rpcError' ? res.message : 'Authentication required')
      }
      return {
        contents: Array.isArray(res.result.contents)
          ? (res.result.contents as Record<string, unknown>[])
          : [],
      }
    },
    getPrompt: async (serverId, config, name, args): Promise<McpGetPromptResult> => {
      const res = await sendRpc(
        serverId,
        config,
        'prompts/get',
        { name, arguments: args },
        { targetName: name }
      )
      if (res.kind !== 'ok') {
        throw new Error(res.kind === 'rpcError' ? res.message : 'Authentication required')
      }
      return {
        description: typeof res.result.description === 'string' ? res.result.description : null,
        messages: Array.isArray(res.result.messages)
          ? (res.result.messages as Record<string, unknown>[])
          : [],
      }
    },
    complete: async (
      serverId,
      config,
      reference,
      argumentName,
      argumentValue
    ): Promise<McpCompletionResult> => {
      const res = await sendRpc(serverId, config, 'completion/complete', {
        ref: reference,
        argument: { name: argumentName, value: argumentValue },
      })
      if (res.kind === 'rpcError' && res.code === -32601) {
        return { values: [], total: 0, hasMore: false }
      }
      if (res.kind !== 'ok') {
        throw new Error(res.kind === 'rpcError' ? res.message : 'Authentication required')
      }
      const comp =
        res.result.completion && typeof res.result.completion === 'object'
          ? (res.result.completion as Record<string, unknown>)
          : {}
      return {
        values: Array.isArray(comp.values)
          ? comp.values.filter((v): v is string => typeof v === 'string')
          : [],
        total: typeof comp.total === 'number' ? comp.total : null,
        hasMore: comp.hasMore === true,
      }
    },
    taskAction: async (params): Promise<McpTaskOutcome> => {
      const method =
        params.action === 'get'
          ? 'tasks/get'
          : params.action === 'update'
            ? 'tasks/update'
            : 'tasks/cancel'
      const body: Record<string, unknown> = {
        taskId: params.taskId,
        ...(params.inputResponses ? { inputResponses: params.inputResponses } : {}),
      }
      const res = await sendRpc(params.serverId, params.config, method, body, {
        targetName: params.taskId,
      })
      if (res.kind !== 'ok') {
        throw new Error(res.kind === 'rpcError' ? res.message : 'Authentication required')
      }
      return params.action === 'cancel'
        ? { kind: 'cancelled', taskId: params.taskId }
        : parseTaskOutcome(params.taskId, res.result)
    },
    respondLegacyElicitation: async () => undefined,
    setSecrets: async (serverId, patch: McpSecretPatch): Promise<McpSecretSummary> => {
      const removed = new Set(patch.removeHeaders ?? [])
      const current = Object.fromEntries(
        Object.entries(secretHeaders.get(serverId) ?? {}).filter(([k]) => !removed.has(k))
      )
      for (const [k, v] of Object.entries(patch.setHeaders ?? {})) {
        current[k] = v
      }
      secretHeaders.set(serverId, current)
      return {
        envKeys: [],
        headerKeys: Object.keys(current).sort(),
        hasOauthToken: false,
        oauthScopes: [],
      }
    },
    clearSecrets: async (serverId) => {
      secretHeaders.delete(serverId)
    },
    startOAuth: async (): Promise<McpOAuthStartResult> => {
      throw new Error(
        'Interactive OAuth loopback sign-in requires the desktop app. Add an Authorization header instead.'
      )
    },
    cancelOAuth: async () => undefined,
    getDiagnostics: async (serverId): Promise<McpDiagnostics> => ({
      era: sessions.get(serverId)?.era ?? null,
      stderr: '',
      secrets: {
        envKeys: [],
        headerKeys: Object.keys(secretHeaders.get(serverId) ?? {}).sort(),
        hasOauthToken: false,
        oauthScopes: [],
      },
    }),
    onProgress: (handler) => {
      progressListeners.add(handler)
      return () => {
        progressListeners.delete(handler)
      }
    },
    onListChanged: (handler) => {
      listChangedListeners.add(handler)
      return () => {
        listChangedListeners.delete(handler)
      }
    },
    onLegacyElicitation: () => () => undefined,
  }
}
