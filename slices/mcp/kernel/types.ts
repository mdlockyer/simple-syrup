import type { DeliveredFileRef } from '@simple-syrup/lib-tools'

/** Cross-language policy limits synced with `src-tauri/src/mcp_types.rs` via `scripts/check-ipc.mjs`. */
export const MAX_MCP_TOOL_OUTPUT_BYTES = 512 * 1024
export const MAX_MCP_STDERR_BYTES = 64 * 1024
export const MAX_MCP_UI_HTML_BYTES = 2 * 1024 * 1024

export const MAX_MRTR_ROUNDS = 5
export const MAX_TASK_POLLS = 120
export const MIN_TASK_POLL_MS = 500
export const MAX_TASK_POLL_MS = 15_000
export const DEFAULT_PRIMITIVES_TTL_MS = 60_000
export const INLINE_APP_MIN_HEIGHT = 140
export const INLINE_APP_MAX_HEIGHT = 560

export type McpProtocolEra = '2026-07-28' | '2025-11-25' | '2025-06-18' | '2025-03-26'

export type McpApprovalPolicy = 'ask-always' | 'ask-changes' | 'allow-all'

export type McpTransportConfig =
  | {
      readonly transport: 'stdio'
      readonly command: string
      readonly args: readonly string[]
      readonly env: Readonly<Record<string, string>>
      readonly cwd?: string | null
    }
  | {
      readonly transport: 'http'
      readonly url: string
      readonly headers: Readonly<Record<string, string>>
    }

/** Persisted server configuration stored in `KeyValueStore` (never contains secret values). */
export type McpServerRecord = {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly approvalPolicy: McpApprovalPolicy
  readonly config: McpTransportConfig
  readonly disabledTools: readonly string[]
  readonly oauthClientId?: string
  readonly oauthScopes?: string
}

export type McpServerCapabilities = {
  readonly tools: boolean
  readonly resources: boolean
  readonly prompts: boolean
  readonly completions: boolean
  readonly tasks: boolean
  readonly uiApps: boolean
}

export type McpServerInfo = {
  readonly name: string
  readonly version?: string | null
  readonly title?: string | null
  readonly websiteUrl?: string | null
}

export type McpAuthChallenge = {
  readonly resourceMetadataUrl?: string | null
  readonly scope?: string | null
  readonly error?: string | null
  readonly errorDescription?: string | null
}

export type McpToolAnnotations = {
  readonly title?: string
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

export type McpToolSpec = {
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly outputSchema?: Record<string, unknown>
  readonly annotations?: McpToolAnnotations
  readonly uiResourceUri?: string
}

export type McpResourceSpec = {
  readonly uri: string
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly mimeType?: string
}

export type McpResourceTemplateSpec = {
  readonly uriTemplate: string
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly mimeType?: string
}

export type McpPromptArgument = {
  readonly name: string
  readonly description?: string
  readonly required?: boolean
}

export type McpPromptSpec = {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly arguments: readonly McpPromptArgument[]
}

export type McpSecretSummary = {
  readonly envKeys: readonly string[]
  readonly headerKeys: readonly string[]
  readonly hasOauthToken: boolean
  readonly oauthExpiresAt?: number | null
  readonly oauthScopes: readonly string[]
}

export type McpServerRuntimeState =
  | { readonly phase: 'disabled' }
  | { readonly phase: 'disconnected' }
  | { readonly phase: 'connecting' }
  | {
      readonly phase: 'auth_required'
      readonly challenge: McpAuthChallenge
      readonly message?: string
    }
  | {
      readonly phase: 'ready'
      readonly era: McpProtocolEra
      readonly serverInfo: McpServerInfo
      readonly capabilities: McpServerCapabilities
      readonly instructions: string | null
      readonly tools: readonly McpToolSpec[]
      readonly resources: readonly McpResourceSpec[]
      readonly resourceTemplates: readonly McpResourceTemplateSpec[]
      readonly prompts: readonly McpPromptSpec[]
      readonly primitivesFetchedAt: number
      readonly ttlMs: number
    }
  | { readonly phase: 'error'; readonly message: string }

export type McpConnectResult =
  | {
      readonly status: 'ready'
      readonly era: McpProtocolEra
      readonly serverInfo: McpServerInfo
      readonly capabilities: McpServerCapabilities
      readonly instructions?: string | null
      readonly ttlMs?: number | null
    }
  | {
      readonly status: 'authRequired'
      readonly challenge: McpAuthChallenge
    }

export type McpPrimitivesSnapshot = {
  readonly tools: readonly Record<string, unknown>[]
  readonly resources: readonly Record<string, unknown>[]
  readonly resourceTemplates: readonly Record<string, unknown>[]
  readonly prompts: readonly Record<string, unknown>[]
  readonly ttlMs?: number | null
  readonly cacheScope?: string | null
}

export type McpCallOutcome =
  | {
      readonly kind: 'complete'
      readonly content: readonly Record<string, unknown>[]
      readonly structuredContent?: unknown
      readonly isError: boolean
      readonly meta?: Record<string, unknown> | null
    }
  | {
      readonly kind: 'inputRequired'
      readonly inputRequests: Record<string, unknown>
      readonly requestState?: unknown
    }
  | {
      readonly kind: 'taskCreated'
      readonly taskId: string
      readonly status: string
      readonly statusMessage?: string | null
      readonly pollIntervalMs?: number | null
    }
  | {
      readonly kind: 'authRequired'
      readonly challenge: McpAuthChallenge
    }

export type McpTaskOutcome =
  | {
      readonly kind: 'working'
      readonly taskId: string
      readonly status: string
      readonly statusMessage?: string | null
      readonly pollIntervalMs?: number | null
    }
  | {
      readonly kind: 'inputRequired'
      readonly taskId: string
      readonly inputRequests: Record<string, unknown>
      readonly statusMessage?: string | null
    }
  | {
      readonly kind: 'completed'
      readonly taskId: string
      readonly result: McpCallOutcome
    }
  | {
      readonly kind: 'failed'
      readonly taskId: string
      readonly message: string
    }
  | {
      readonly kind: 'cancelled'
      readonly taskId: string
    }

export type McpReadResourceResult = {
  readonly contents: readonly Record<string, unknown>[]
}

export type McpGetPromptResult = {
  readonly description?: string | null
  readonly messages: readonly Record<string, unknown>[]
}

export type McpCompletionResult = {
  readonly values: readonly string[]
  readonly total?: number | null
  readonly hasMore: boolean
}

export type McpSecretPatch = {
  readonly setEnv?: Readonly<Record<string, string>>
  readonly removeEnv?: readonly string[]
  readonly setHeaders?: Readonly<Record<string, string>>
  readonly removeHeaders?: readonly string[]
  readonly clearOauth?: boolean
}

export type McpOAuthStartResult = {
  readonly summary: McpSecretSummary
  readonly issuer?: string | null
}

export type McpDiagnostics = {
  readonly era?: McpProtocolEra | null
  readonly stderr: string
  readonly secrets: McpSecretSummary
}

export type McpProgressPayload = {
  readonly serverId: string
  readonly requestId?: string | null
  readonly progressToken?: unknown
  readonly progress?: number | null
  readonly total?: number | null
  readonly message?: string | null
}

export type McpListChangedPayload = {
  readonly serverId: string
  readonly kind: 'tools' | 'resources' | 'prompts'
}

export type McpLegacyElicitationPayload = {
  readonly serverId: string
  readonly rpcId: unknown
  readonly mode: 'form' | 'url'
  readonly message: string
  readonly requestedSchema?: Record<string, unknown> | null
  readonly url?: string | null
  readonly elicitationId?: string | null
}

export type McpRoot = {
  readonly uri?: string
  readonly path?: string
  readonly name?: string
}

export type McpRootsPort = {
  readonly getRoots: (sessionId: string | null) => readonly McpRoot[]
  readonly subscribe: (listener: () => void) => () => void
}

/** Transport host port implemented by desktop Tauri IPC (`desktopMcpHost`). */
export type McpHost = {
  connect(serverId: string, config: McpTransportConfig): Promise<McpConnectResult>
  disconnect(serverId: string): Promise<void>
  setRoots?(roots: readonly McpRoot[]): Promise<void>
  listPrimitives(
    serverId: string,
    config: McpTransportConfig,
    options: {
      readonly includeTools: boolean
      readonly includeResources: boolean
      readonly includePrompts: boolean
    }
  ): Promise<McpPrimitivesSnapshot>
  callTool(params: {
    readonly serverId: string
    readonly config: McpTransportConfig
    readonly requestId: string
    readonly name: string
    readonly arguments: Record<string, unknown>
    readonly inputResponses?: Record<string, unknown> | null
    readonly requestState?: unknown
  }): Promise<McpCallOutcome>
  cancelRequest(serverId: string, requestId: string): Promise<void>
  readResource(
    serverId: string,
    config: McpTransportConfig,
    uri: string
  ): Promise<McpReadResourceResult>
  getPrompt(
    serverId: string,
    config: McpTransportConfig,
    name: string,
    args: Readonly<Record<string, string>>
  ): Promise<McpGetPromptResult>
  complete(
    serverId: string,
    config: McpTransportConfig,
    reference: Record<string, unknown>,
    argumentName: string,
    argumentValue: string
  ): Promise<McpCompletionResult>
  taskAction(params: {
    readonly serverId: string
    readonly config: McpTransportConfig
    readonly action: 'get' | 'update' | 'cancel'
    readonly taskId: string
    readonly inputResponses?: Record<string, unknown> | null
  }): Promise<McpTaskOutcome>
  respondLegacyElicitation(
    serverId: string,
    rpcId: unknown,
    response: Record<string, unknown>
  ): Promise<void>
  setSecrets(serverId: string, patch: McpSecretPatch): Promise<McpSecretSummary>
  clearSecrets(serverId: string): Promise<void>
  startOAuth(params: {
    readonly serverId: string
    readonly serverUrl: string
    readonly resourceMetadataUrl?: string | null
    readonly clientId?: string | null
    readonly scopes?: string | null
    readonly cimdUrl?: string | null
  }): Promise<McpOAuthStartResult>
  cancelOAuth(serverId: string): Promise<void>
  getDiagnostics(serverId: string): Promise<McpDiagnostics>
  stageAppHtml?(html: string, csp: string): Promise<string>
  onProgress(handler: (payload: McpProgressPayload) => void): () => void
  onListChanged(handler: (payload: McpListChangedPayload) => void): () => void
  onLegacyElicitation(handler: (payload: McpLegacyElicitationPayload) => void): () => void
}

export type McpApprovalDecision = 'allow-once' | 'allow-session' | 'deny'

export type McpElicitationResponse =
  | { readonly action: 'accept'; readonly content?: Record<string, unknown> }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }

export type McpPendingDock =
  | {
      readonly kind: 'approval'
      readonly id: string
      readonly sessionId: string
      readonly serverId: string
      readonly serverName: string
      readonly toolName: string
      readonly toolTitle: string
      readonly arguments: Record<string, unknown>
      readonly allowSessionGrant: boolean
      readonly resolve: (decision: McpApprovalDecision) => void
      readonly abort: () => void
    }
  | {
      readonly kind: 'elicitation_form'
      readonly id: string
      readonly sessionId: string
      readonly serverId: string
      readonly serverName: string
      readonly message: string
      readonly requestedSchema: Record<string, unknown>
      readonly resolve: (response: McpElicitationResponse) => void
      readonly abort: () => void
    }
  | {
      readonly kind: 'elicitation_url'
      readonly id: string
      readonly sessionId: string
      readonly serverId: string
      readonly serverName: string
      readonly message: string
      readonly url: string
      readonly resolve: (response: McpElicitationResponse) => void
      readonly abort: () => void
    }

export type McpAppCspSpec = {
  readonly connectDomains?: readonly string[]
  readonly resourceDomains?: readonly string[]
  readonly frameDomains?: readonly string[]
  readonly baseUriDomains?: readonly string[]
}

export type McpAppEmbedData = {
  readonly serverId: string
  readonly serverName: string
  readonly toolName: string
  readonly toolTitle: string
  readonly resourceUri: string
  readonly html: string
  readonly csp?: McpAppCspSpec
  readonly prefersBorder?: boolean
  readonly toolInput: Record<string, unknown>
  readonly toolResult: {
    readonly content: readonly Record<string, unknown>[]
    readonly structuredContent?: unknown
    readonly isError?: boolean
  }
}

export type McpToolResultPayload = {
  readonly serverId: string
  readonly serverName: string
  readonly toolName: string
  readonly toolTitle: string
  readonly structuredContent?: unknown
  readonly approvalOutcome?: McpApprovalDecision
  readonly appEmbed?: McpAppEmbedData
}

export type McpActiveAppPanel = {
  readonly sessionId: string
  readonly callId: string
  readonly embed: McpAppEmbedData
}

export type McpPickerKind = 'resource' | 'prompt'

export type McpPickerRequest =
  | { readonly kind: 'resource' }
  | {
      readonly kind: 'prompt'
      readonly preselected?: { readonly serverId: string; readonly promptName: string }
    }

export type McpDraftBridge = {
  readonly sessionId: string | null
  readonly replaceText: (text: string) => void
  readonly insertText: (text: string) => void
  readonly attachFiles: (files: File[]) => void
}

/** Narrow internal contract between `cells/client` and sibling cells (injected by `src/index.ts`). */
export type McpMutationOptions = {
  readonly waitForConnect?: boolean
}

export type McpClientPort = {
  readonly isGlobalEnabled: () => boolean
  readonly setGlobalEnabled: (enabled: boolean) => void
  readonly getCimdUrl: () => string
  readonly setCimdUrl: (url: string) => void
  readonly getServers: () => readonly McpServerRecord[]
  readonly getRuntime: (serverId: string) => McpServerRuntimeState
  readonly getRuntimes: () => Readonly<Record<string, McpServerRuntimeState>>
  readonly getSecretSummaries: () => Readonly<Record<string, McpSecretSummary | undefined>>
  readonly refreshSecretSummary: (serverId: string) => Promise<McpSecretSummary>
  readonly getDiagnostics: (serverId: string) => Promise<McpDiagnostics>
  readonly getPendingDock: (sessionId: string) => McpPendingDock | undefined
  readonly getActiveApp: (sessionId: string) => McpActiveAppPanel | undefined
  readonly getPicker: () => McpPickerRequest | null
  readonly openPicker: (request: McpPickerRequest) => void
  readonly closePicker: () => void
  readonly subscribe: (listener: () => void) => () => void
  readonly addServer: (
    server: Omit<McpServerRecord, 'id'>,
    secrets?: McpSecretPatch,
    options?: McpMutationOptions
  ) => Promise<McpServerRecord>
  readonly importServersFromJson: (
    raw: string,
    options?: McpMutationOptions
  ) => Promise<
    | { readonly ok: true; readonly added: readonly McpServerRecord[] }
    | {
        readonly ok: false
        readonly reason: 'empty' | 'invalidJson' | 'noServers' | 'invalidEntry'
        readonly detail?: string
        readonly entryName?: string
        readonly entryReason?: 'notObject' | 'unsupportedUrl' | 'missingEndpoint'
      }
  >
  readonly addLocalCommandServer: (input: {
    readonly name?: string
    readonly commandLine: string
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
  }) => Promise<
    | { readonly ok: true; readonly server: McpServerRecord }
    | { readonly ok: false; readonly reason: 'empty' | 'unterminatedQuote' }
  >
  readonly updateServer: (
    id: string,
    patch: Partial<Omit<McpServerRecord, 'id'>>,
    secrets?: McpSecretPatch,
    options?: McpMutationOptions
  ) => Promise<void>
  readonly removeServer: (id: string) => Promise<void>
  readonly toggleServer: (id: string, enabled: boolean) => Promise<void>
  readonly toggleServerTool: (serverId: string, toolName: string, enabled: boolean) => void
  readonly connectServer: (id: string) => Promise<void>
  readonly cancelConnect: (id: string) => Promise<void>
  readonly refreshServer: (id: string) => Promise<void>
  readonly startOAuth: (serverId: string) => Promise<void>
  readonly cancelOAuth: (serverId: string) => Promise<void>
  readonly signOutOAuth: (serverId: string) => Promise<void>
  readonly isToolGrantedForSession: (
    sessionId: string,
    serverId: string,
    toolName: string
  ) => boolean
  readonly requestApproval: (params: {
    readonly sessionId: string
    readonly serverId: string
    readonly serverName: string
    readonly toolName: string
    readonly toolTitle: string
    readonly arguments: Record<string, unknown>
    readonly allowSessionGrant: boolean
    readonly signal: AbortSignal
  }) => Promise<McpApprovalDecision | 'aborted'>
  readonly requestElicitationForm: (params: {
    readonly sessionId: string
    readonly serverId: string
    readonly serverName: string
    readonly message: string
    readonly requestedSchema: Record<string, unknown>
    readonly signal: AbortSignal
  }) => Promise<McpElicitationResponse | 'aborted'>
  readonly requestElicitationUrl: (params: {
    readonly sessionId: string
    readonly serverId: string
    readonly serverName: string
    readonly message: string
    readonly url: string
    readonly signal: AbortSignal
  }) => Promise<McpElicitationResponse | 'aborted'>
  readonly executeTool: (params: {
    readonly sessionId: string
    readonly serverId: string
    readonly toolName: string
    readonly arguments: Record<string, unknown>
    readonly signal: AbortSignal
    readonly onProgress?: (phase: string, detail?: string) => void
  }) => Promise<{
    readonly outcome: Extract<McpCallOutcome, { kind: 'complete' }> | null
    readonly error?: string
    readonly aborted?: boolean
    readonly authRequired?: McpAuthChallenge
  }>
  readonly readResource: (serverId: string, uri: string) => Promise<McpReadResourceResult>
  readonly getPrompt: (
    serverId: string,
    name: string,
    args: Readonly<Record<string, string>>
  ) => Promise<McpGetPromptResult>
  readonly complete: (
    serverId: string,
    reference: Record<string, unknown>,
    argumentName: string,
    argumentValue: string
  ) => Promise<McpCompletionResult>
  readonly openAppInPanel: (sessionId: string, callId: string, embed: McpAppEmbedData) => void
  readonly closeAppPanel: (sessionId: string) => void
  readonly isAppPanelOpen: (sessionId: string) => boolean
  readonly stageAppHtml?: (html: string, csp: string) => Promise<string>
  readonly openExternal: (url: string) => Promise<void>
  readonly sendFollowUp?: (sessionId: string, text: string) => boolean
  readonly storeBlob?: (blob: Blob) => Promise<string>
  readonly newId: () => string
}

export type McpSettingsPort = Pick<
  McpClientPort,
  | 'subscribe'
  | 'getCimdUrl'
  | 'setCimdUrl'
  | 'getServers'
  | 'getRuntimes'
  | 'getSecretSummaries'
  | 'refreshSecretSummary'
  | 'getDiagnostics'
  | 'addServer'
  | 'importServersFromJson'
  | 'updateServer'
  | 'removeServer'
  | 'toggleServer'
  | 'toggleServerTool'
  | 'connectServer'
  | 'cancelConnect'
  | 'refreshServer'
  | 'startOAuth'
  | 'cancelOAuth'
  | 'signOutOAuth'
>

export type McpStoredBlobDelivery = {
  readonly files: DeliveredFileRef[]
  readonly images: string[]
}
