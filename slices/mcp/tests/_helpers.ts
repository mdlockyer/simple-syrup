import type { ToolRunContext } from '@deepseek-chat/lib-tools'
import type {
  McpCallOutcome,
  McpCompletionResult,
  McpConnectResult,
  McpDiagnostics,
  McpGetPromptResult,
  McpHost,
  McpLegacyElicitationPayload,
  McpListChangedPayload,
  McpOAuthStartResult,
  McpPrimitivesSnapshot,
  McpProgressPayload,
  McpReadResourceResult,
  McpSecretPatch,
  McpSecretSummary,
  McpTaskOutcome,
  McpTransportConfig,
} from '@deepseek-chat/slice-mcp'
import type { PanelLayout, PanelSlot } from '@deepseek-chat/spine/ports'

export const createMemoryPanelSlot = (): {
  readonly slot: PanelSlot
  readonly openedSessions: string[]
  readonly closedSessions: string[]
} => {
  const openSet = new Set<string>()
  const openedSessions: string[] = []
  const closedSessions: string[] = []
  const listeners = new Set<() => void>()
  let layout: PanelLayout = {
    activeSessionId: null,
    animating: false,
    resizing: false,
    overlayLocked: false,
    width: 420,
  }
  const emit = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const slot: PanelSlot = {
    useStageSize: () => null,
    setStageSize: () => undefined,
    setResizing: (resizing) => {
      layout = { ...layout, resizing }
      emit()
    },
    isResizing: () => layout.resizing,
    isOpen: (sessionId) => (sessionId ? openSet.has(sessionId) : false),
    open: (sessionId) => {
      openSet.add(sessionId)
      openedSessions.push(sessionId)
      layout = { ...layout, activeSessionId: sessionId }
      emit()
    },
    close: (sessionId) => {
      openSet.delete(sessionId)
      closedSessions.push(sessionId)
      emit()
    },
    setAnimating: (animating) => {
      layout = { ...layout, animating }
      emit()
    },
    getLayout: () => layout,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    useLayout: (select) => select(layout),
  }
  return { slot, openedSessions, closedSessions }
}

export const makeRunContext = (overrides: Partial<ToolRunContext> = {}): ToolRunContext => ({
  sessionId: 'sess-1',
  replyId: 'reply-1',
  signal: new AbortController().signal,
  caller: { kind: 'reply' },
  citedUrls: new Map(),
  isActive: () => true,
  onProgress: () => undefined,
  readReplyState: () => undefined,
  writeReplyState: () => undefined,
  ...overrides,
})

export type FakeMcpHostOverrides = {
  readonly supportsStdio?: boolean
  readonly connect?: (serverId: string, config: McpTransportConfig) => Promise<McpConnectResult>
  readonly listPrimitives?: (serverId: string) => Promise<McpPrimitivesSnapshot>
  readonly callTool?: (params: {
    readonly serverId: string
    readonly requestId: string
    readonly name: string
    readonly arguments: Record<string, unknown>
    readonly inputResponses?: Record<string, unknown> | null
    readonly requestState?: unknown
  }) => Promise<McpCallOutcome>
  readonly taskAction?: (params: {
    readonly serverId: string
    readonly action: 'get' | 'update' | 'cancel'
    readonly taskId: string
    readonly inputResponses?: Record<string, unknown> | null
  }) => Promise<McpTaskOutcome>
  readonly readResource?: (serverId: string, uri: string) => Promise<McpReadResourceResult>
  readonly getPrompt?: (
    serverId: string,
    name: string,
    args: Readonly<Record<string, string>>
  ) => Promise<McpGetPromptResult>
  readonly complete?: (
    serverId: string,
    reference: Record<string, unknown>,
    argumentName: string,
    argumentValue: string
  ) => Promise<McpCompletionResult>
}

export const createFakeMcpHost = (
  overrides: FakeMcpHostOverrides = {}
): {
  readonly host: McpHost
  readonly calls: {
    readonly name: string
    readonly args: Record<string, unknown>
    readonly inputResponses?: Record<string, unknown> | null
    readonly requestState?: unknown
  }[]
  readonly cancelledTasks: string[]
  readonly secretPatches: { readonly serverId: string; readonly patch: McpSecretPatch }[]
  readonly emitProgress: (payload: McpProgressPayload) => void
  readonly emitListChanged: (payload: McpListChangedPayload) => void
  readonly emitLegacyElicitation: (payload: McpLegacyElicitationPayload) => void
} => {
  const progressListeners = new Set<(p: McpProgressPayload) => void>()
  const listChangedListeners = new Set<(p: McpListChangedPayload) => void>()
  const legacyListeners = new Set<(p: McpLegacyElicitationPayload) => void>()
  const calls: {
    readonly name: string
    readonly args: Record<string, unknown>
    readonly inputResponses?: Record<string, unknown> | null
    readonly requestState?: unknown
  }[] = []
  const cancelledTasks: string[] = []
  const secretPatches: { readonly serverId: string; readonly patch: McpSecretPatch }[] = []

  const emptySummary: McpSecretSummary = {
    envKeys: [],
    headerKeys: [],
    hasOauthToken: false,
    oauthScopes: [],
  }

  const host: McpHost = {
    supportsStdio: overrides.supportsStdio ?? true,
    connect: async (serverId, config) =>
      overrides.connect
        ? overrides.connect(serverId, config)
        : {
            status: 'ready',
            era: '2026-07-28',
            serverInfo: { name: serverId, version: '1.0.0' },
            capabilities: {
              tools: true,
              resources: true,
              prompts: true,
              completions: false,
              tasks: true,
              uiApps: true,
            },
            instructions: null,
            ttlMs: 60_000,
          },
    disconnect: async () => undefined,
    listPrimitives: async (serverId) =>
      overrides.listPrimitives
        ? overrides.listPrimitives(serverId)
        : { tools: [], resources: [], resourceTemplates: [], prompts: [] },
    callTool: async (params) => {
      calls.push({
        name: params.name,
        args: params.arguments,
        inputResponses: params.inputResponses,
        requestState: params.requestState,
      })
      if (overrides.callTool) {
        return overrides.callTool(params)
      }
      return {
        kind: 'complete',
        content: [{ type: 'text', text: `ok:${params.name}` }],
        isError: false,
      }
    },
    cancelRequest: async () => undefined,
    readResource: async (serverId, _config, uri) =>
      overrides.readResource
        ? overrides.readResource(serverId, uri)
        : { contents: [{ uri, mimeType: 'text/plain', text: 'resource content' }] },
    getPrompt: async (serverId, _config, name, args) =>
      overrides.getPrompt
        ? overrides.getPrompt(serverId, name, args)
        : { messages: [{ role: 'user', content: { type: 'text', text: `prompt:${name}` } }] },
    complete: async (serverId, _config, reference, argumentName, argumentValue) =>
      overrides.complete
        ? overrides.complete(serverId, reference, argumentName, argumentValue)
        : { values: [], hasMore: false },
    taskAction: async (params) => {
      if (params.action === 'cancel') {
        cancelledTasks.push(params.taskId)
        return { kind: 'cancelled', taskId: params.taskId }
      }
      if (overrides.taskAction) {
        return overrides.taskAction(params)
      }
      return {
        kind: 'completed',
        taskId: params.taskId,
        result: {
          kind: 'complete',
          content: [{ type: 'text', text: 'task done' }],
          isError: false,
        },
      }
    },
    respondLegacyElicitation: async () => undefined,
    setSecrets: async (serverId, patch) => {
      secretPatches.push({ serverId, patch })
      return emptySummary
    },
    clearSecrets: async () => undefined,
    startOAuth: async (): Promise<McpOAuthStartResult> => ({ summary: emptySummary }),
    cancelOAuth: async () => undefined,
    getDiagnostics: async (): Promise<McpDiagnostics> => ({
      era: '2026-07-28',
      stderr: '',
      secrets: emptySummary,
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
    onLegacyElicitation: (handler) => {
      legacyListeners.add(handler)
      return () => {
        legacyListeners.delete(handler)
      }
    },
  }

  return {
    host,
    calls,
    cancelledTasks,
    secretPatches,
    emitProgress: (payload) => {
      for (const listener of [...progressListeners]) {
        listener(payload)
      }
    },
    emitListChanged: (payload) => {
      for (const listener of [...listChangedListeners]) {
        listener(payload)
      }
    },
    emitLegacyElicitation: (payload) => {
      for (const listener of [...legacyListeners]) {
        listener(payload)
      }
    },
  }
}

export const flushMicrotasks = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
