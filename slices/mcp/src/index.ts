import type { ToolCapability } from '@simple-syrup/lib-tools'
import type { Locale } from '@simple-syrup/spine/i18n'
import type { BlobStore, KeyValueStore, NoticePort, PanelSlot } from '@simple-syrup/spine/ports'
import type { EventLog } from '@simple-syrup/spine/runtime'
import type { ComponentType, ReactNode } from 'react'
import {
  createMcpAppBridge,
  createMcpAppsViews,
  type McpAppBridgeCallbacks,
  type McpAppHostContext,
} from '../cells/apps/index.js'
import { createMcpClient } from '../cells/client/index.js'
import { createMcpToolsCell } from '../cells/tools/index.js'
import {
  createMcpDock,
  createMcpSettings,
  createPickerOverlay,
  type McpSettingsProps,
} from '../cells/views/index.js'
import type {
  McpAppCspSpec,
  McpAppEmbedData,
  McpApprovalDecision,
  McpApprovalPolicy,
  McpAuthChallenge,
  McpCallOutcome,
  McpClientPort,
  McpCompletionResult,
  McpConnectResult,
  McpDiagnostics,
  McpDraftBridge,
  McpGetPromptResult,
  McpHost,
  McpLegacyElicitationPayload,
  McpListChangedPayload,
  McpMutationOptions,
  McpOAuthStartResult,
  McpPendingDock,
  McpPrimitivesSnapshot,
  McpProgressPayload,
  McpProtocolEra,
  McpReadResourceResult,
  McpRoot,
  McpRootsPort,
  McpSecretPatch,
  McpSecretSummary,
  McpServerRecord,
  McpServerRuntimeState,
  McpSettingsPort,
  McpTaskOutcome,
  McpTransportConfig,
} from '../kernel/index.js'

export type McpComposerAction = {
  readonly id: string
  readonly icon: ReactNode
  readonly label: (locale: Locale) => string
  readonly isVisible: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  readonly onSelect: (draft: McpDraftBridge) => void
  readonly Overlay?: ComponentType<{ readonly draft: McpDraftBridge }>
}

export type McpSlashCommandItem = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

export type McpSlashCommandSource = {
  readonly getMatches: (query: string) => readonly McpSlashCommandItem[]
  readonly subscribe: (listener: () => void) => () => void
  readonly onSelect: (item: McpSlashCommandItem, draft: McpDraftBridge) => void
}

export type McpSandboxPort = {
  readonly get: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

export type CreateMcpSliceDeps = {
  readonly log: EventLog
  readonly host: McpHost
  readonly store: KeyValueStore
  readonly sandbox?: McpSandboxPort
  readonly roots?: McpRootsPort
  readonly blobs?: BlobStore
  readonly panel: PanelSlot
  readonly openExternal: (url: string) => Promise<void>
  readonly sendFollowUp?: (sessionId: string, text: string) => boolean
  readonly notify?: NoticePort
  readonly newId: () => string
}

export type McpAppBridgeHandle = ReturnType<typeof createMcpAppBridge>

export type McpSlice = {
  readonly capability: ToolCapability
  readonly Settings: ComponentType<McpSettingsProps>
  readonly settingsPort: McpSettingsPort
  readonly ComposerDock: ComponentType<{
    readonly sessionId: string
    readonly onStopReply: () => void
  }>
  readonly useHasPendingDock: (sessionId: string) => boolean
  readonly composerActions: readonly McpComposerAction[]
  readonly slashCommands: McpSlashCommandSource
  readonly HeaderToggle: ComponentType<{ readonly sessionId: string }>
  readonly AppPanel: ComponentType
  readonly getServers: McpClientPort['getServers']
  readonly getRuntime: McpClientPort['getRuntime']
  readonly getPendingDock: McpClientPort['getPendingDock']
  readonly addServer: McpClientPort['addServer']
  readonly importServersFromJson: McpClientPort['importServersFromJson']
  readonly addLocalCommandServer: McpClientPort['addLocalCommandServer']
  readonly updateServer: McpClientPort['updateServer']
  readonly removeServer: McpClientPort['removeServer']
  readonly toggleServer: McpClientPort['toggleServer']
  readonly toggleServerTool: McpClientPort['toggleServerTool']
  readonly cancelConnect: McpClientPort['cancelConnect']
  readonly getSecretSummaries: McpClientPort['getSecretSummaries']
  readonly createAppBridge: (params: {
    readonly sessionId: string
    readonly callId: string
    readonly embed: McpAppEmbedData
    readonly callbacks: McpAppBridgeCallbacks
  }) => McpAppBridgeHandle
  readonly hydrate: () => Promise<void>
  readonly dispose: () => void
}

export const createMcpSlice = (deps: CreateMcpSliceDeps): McpSlice => {
  const client = createMcpClient(deps)
  const apps = createMcpAppsViews(client.port, deps.panel)
  const tools = createMcpToolsCell({
    client: client.port,
    InlineAppCard: apps.InlineAppCard,
    sandbox: deps.sandbox,
  })
  const dock = createMcpDock(client.port)
  const Settings = createMcpSettings(client.port)
  const PickerOverlay = createPickerOverlay(client.port)
  const composerActions = tools.createComposerActions(PickerOverlay)

  return {
    capability: tools.capability,
    Settings,
    settingsPort: client.port,
    ComposerDock: dock.ComposerDock,
    useHasPendingDock: dock.useHasPendingDock,
    composerActions,
    slashCommands: tools.slashCommands,
    HeaderToggle: apps.HeaderToggle,
    AppPanel: apps.AppPanel,
    getServers: client.port.getServers,
    getRuntime: client.port.getRuntime,
    getPendingDock: client.port.getPendingDock,
    addServer: client.port.addServer,
    importServersFromJson: client.port.importServersFromJson,
    addLocalCommandServer: client.port.addLocalCommandServer,
    updateServer: client.port.updateServer,
    removeServer: client.port.removeServer,
    toggleServer: client.port.toggleServer,
    toggleServerTool: client.port.toggleServerTool,
    cancelConnect: client.port.cancelConnect,
    getSecretSummaries: client.port.getSecretSummaries,
    createAppBridge: (params) => createMcpAppBridge({ ...params, client: client.port }),
    hydrate: client.hydrate,
    dispose: client.dispose,
  }
}

export type {
  McpAppBridgeCallbacks,
  McpAppCspSpec,
  McpAppEmbedData,
  McpAppHostContext,
  McpApprovalDecision,
  McpApprovalPolicy,
  McpAuthChallenge,
  McpCallOutcome,
  McpCompletionResult,
  McpConnectResult,
  McpDiagnostics,
  McpDraftBridge,
  McpGetPromptResult,
  McpHost,
  McpLegacyElicitationPayload,
  McpListChangedPayload,
  McpMutationOptions,
  McpOAuthStartResult,
  McpPendingDock,
  McpPrimitivesSnapshot,
  McpProgressPayload,
  McpProtocolEra,
  McpReadResourceResult,
  McpRoot,
  McpRootsPort,
  McpSecretPatch,
  McpSecretSummary,
  McpServerRecord,
  McpServerRuntimeState,
  McpSettingsPort,
  McpTaskOutcome,
  McpTransportConfig,
}
