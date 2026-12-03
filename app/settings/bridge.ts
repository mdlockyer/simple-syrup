import type {
  ArchivedChatsSettingsPort,
  ArchivedChatsSettingsState,
} from '@deepseek-chat/slice-conversations'
import {
  BackupError,
  type DataSettingsActions,
  type HistoryBackupMessageKey,
} from '@deepseek-chat/slice-history-backup'
import type {
  McpDiagnostics,
  McpMutationOptions,
  McpSecretPatch,
  McpSecretSummary,
  McpServerRecord,
  McpServerRuntimeState,
  McpSettingsPort,
} from '@deepseek-chat/slice-mcp'
import type { NativeRuntimeStatus } from '@deepseek-chat/slice-python'
import type {
  CustomEndpointConfig,
  ProbeAndSaveCustomEndpointParams,
  ProbeAndSaveCustomEndpointResult,
  ProviderVerifyResult,
  ProvidersSettingsPort,
  ProvidersState,
  WireFormat,
} from '@deepseek-chat/slice-providers'
import type { BlobStore, KeyValueStore, NoticePort, SecretSlot } from '@deepseek-chat/spine/ports'
import { useSyncExternalStore } from 'react'
import type { AppRuntime } from '../runtime.js'

export type SettingsBridgeTransport = {
  readonly send: (message: SettingsBridgeMessage) => Promise<void>
  readonly listen: (handler: (message: SettingsBridgeMessage) => void) => () => void
  /** Resolves once the underlying IPC event listener is attached (prevents startup races). */
  readonly ready?: Promise<void>
}

export type McpSettingsSnapshot = {
  readonly supportsStdio: boolean
  readonly cimdUrl: string
  readonly servers: readonly McpServerRecord[]
  readonly runtimes: Readonly<Record<string, McpServerRuntimeState>>
  readonly secretsByServer: Readonly<Record<string, McpSecretSummary | undefined>>
}

export type HistorySettingsSnapshot = {
  readonly replacing: boolean
  readonly empty: boolean
}

export type ArchivedChatsSettingsSnapshot = ArchivedChatsSettingsState

export type SettingsRpcMap = {
  'account.load': { readonly params: undefined; readonly result: string | null }
  'account.save': { readonly params: string | null; readonly result: null }
  'webResearch.load': { readonly params: undefined; readonly result: string | null }
  'webResearch.save': { readonly params: string | null; readonly result: null }
  'python.status': { readonly params: undefined; readonly result: NativeRuntimeStatus }
  'python.reset': { readonly params: undefined; readonly result: null }
  'history.exportAndSave': { readonly params: undefined; readonly result: null }
  'history.importBlob': {
    readonly params: { readonly blobId: string; readonly name: string; readonly type: string }
    readonly result: number
  }
  'history.clear': { readonly params: undefined; readonly result: null }
  'archivedChats.open': { readonly params: string; readonly result: null }
  'archivedChats.archive': {
    readonly params: { readonly id: string; readonly archivedAt?: number }
    readonly result: boolean
  }
  'archivedChats.unarchive': { readonly params: string; readonly result: boolean }
  'archivedChats.delete': { readonly params: string; readonly result: boolean }
  'archivedChats.archiveAll': { readonly params: undefined; readonly result: number }
  'archivedChats.unarchiveAll': { readonly params: undefined; readonly result: number }
  'mcp.setCimdUrl': { readonly params: string; readonly result: null }
  'mcp.refreshSecretSummary': { readonly params: string; readonly result: McpSecretSummary }
  'mcp.getDiagnostics': { readonly params: string; readonly result: McpDiagnostics }
  'mcp.addServer': {
    readonly params: readonly [
      Omit<McpServerRecord, 'id'>,
      McpSecretPatch | undefined,
      McpMutationOptions | undefined,
    ]
    readonly result: McpServerRecord
  }
  'mcp.importServersFromJson': {
    readonly params: readonly [string, McpMutationOptions | undefined]
    readonly result: Awaited<ReturnType<McpSettingsPort['importServersFromJson']>>
  }
  'mcp.updateServer': {
    readonly params: readonly [
      string,
      Partial<Omit<McpServerRecord, 'id'>>,
      McpSecretPatch | undefined,
      McpMutationOptions | undefined,
    ]
    readonly result: null
  }
  'mcp.removeServer': { readonly params: string; readonly result: null }
  'mcp.toggleServer': { readonly params: readonly [string, boolean]; readonly result: null }
  'mcp.toggleServerTool': {
    readonly params: readonly [string, string, boolean]
    readonly result: null
  }
  'mcp.connectServer': { readonly params: string; readonly result: null }
  'mcp.cancelConnect': { readonly params: string; readonly result: null }
  'mcp.refreshServer': { readonly params: string; readonly result: null }
  'mcp.startOAuth': { readonly params: string; readonly result: null }
  'mcp.cancelOAuth': { readonly params: string; readonly result: null }
  'mcp.signOutOAuth': { readonly params: string; readonly result: null }
  'providers.setEnabled': { readonly params: boolean; readonly result: null }
  'providers.verifyAndConnect': {
    readonly params: readonly [string, string, { readonly baseUrlOverride?: string } | undefined]
    readonly result: ProviderVerifyResult
  }
  'providers.remove': { readonly params: string; readonly result: null }
  'providers.toggleModel': {
    readonly params: readonly [string, string, boolean]
    readonly result: null
  }
  'providers.setBaseUrl': { readonly params: readonly [string, string]; readonly result: null }
  'providers.probeCustom': {
    readonly params: {
      readonly baseUrl: string
      readonly wire: WireFormat
      readonly apiKey?: string | null
      readonly endpointId?: string
    }
    readonly result: ProviderVerifyResult
  }
  'providers.saveCustom': {
    readonly params: {
      readonly config: Omit<CustomEndpointConfig, 'id'> & { readonly id?: string }
      readonly apiKey?: string | null
    }
    readonly result: CustomEndpointConfig
  }
  'providers.probeAndSaveCustom': {
    readonly params: ProbeAndSaveCustomEndpointParams
    readonly result: ProbeAndSaveCustomEndpointResult
  }
  'providers.removeCustom': { readonly params: string; readonly result: null }
  'providers.refreshCatalog': { readonly params: boolean | undefined; readonly result: boolean }
}

export type SettingsRpcMethod = keyof SettingsRpcMap

export type SettingsRpcRequest<M extends SettingsRpcMethod = SettingsRpcMethod> = {
  readonly kind: 'rpc-req'
  readonly id: number
  readonly method: M
  readonly params: SettingsRpcMap[M]['params']
}

export type SettingsRpcResponse =
  | {
      readonly kind: 'rpc-res'
      readonly id: number
      readonly ok: true
      readonly result: unknown
    }
  | {
      readonly kind: 'rpc-res'
      readonly id: number
      readonly ok: false
      readonly error: string
      readonly backupErrorKey?: HistoryBackupMessageKey
    }

export type SettingsBridgeMessage =
  | { readonly kind: 'hello' }
  | { readonly kind: 'kv-changed'; readonly key: string; readonly value: string | null }
  | { readonly kind: 'mcp-snapshot'; readonly snapshot: McpSettingsSnapshot }
  | { readonly kind: 'history-state'; readonly state: HistorySettingsSnapshot }
  | { readonly kind: 'archived-chats-state'; readonly state: ArchivedChatsSettingsSnapshot }
  | { readonly kind: 'providers-snapshot'; readonly state: ProvidersState }
  | SettingsRpcRequest
  | SettingsRpcResponse

export type SyncedKeyValueStore = KeyValueStore & {
  /** Applies a remote write from the peer window without echoing it back. */
  readonly applyRemote: (key: string, value: string | null) => void
  readonly dispose: () => void
}

/**
 * Wraps a `KeyValueStore` so writes notify the peer window and remote writes trigger slice
 * subscriptions without exposing any slice-owned storage keys to the app shell.
 */
export const createSyncedKeyValueStore = (
  base: KeyValueStore,
  onLocalWrite: (key: string, value: string | null) => void
): SyncedKeyValueStore => {
  const listeners = new Set<(key: string) => void>()
  const emit = (key: string) => {
    for (const listener of [...listeners]) {
      listener(key)
    }
  }
  return {
    get: (key) => base.get(key),
    set: (key, value) => {
      base.set(key, value)
      onLocalWrite(key, value)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    applyRemote: (key, value) => {
      if (base.get(key) !== value) {
        base.set(key, value)
      }
      emit(key)
    },
    dispose: () => {
      listeners.clear()
    },
  }
}

const isBridgeMessage = (raw: unknown): raw is SettingsBridgeMessage =>
  Boolean(raw && typeof raw === 'object' && typeof (raw as { kind?: unknown }).kind === 'string')

const EMPTY_MCP_SNAPSHOT: McpSettingsSnapshot = {
  supportsStdio: true,
  cimdUrl: '',
  servers: [],
  runtimes: {},
  secretsByServer: {},
}

const EMPTY_HISTORY_STATE: HistorySettingsSnapshot = {
  replacing: false,
  empty: true,
}

const EMPTY_ARCHIVED_CHATS_STATE: ArchivedChatsSettingsSnapshot = {
  replacing: false,
  activeCount: 0,
  archived: [],
}

const EMPTY_PROVIDERS_STATE: ProvidersState = {
  ready: false,
  enabled: false,
  activeModel: null,
  connectedProviderIds: [],
  providers: {},
  customEndpoints: [],
  catalog: { providers: {} },
  catalogUpdatedAt: null,
}

const sameArchivedChatsState = (
  a: ArchivedChatsSettingsSnapshot,
  b: ArchivedChatsSettingsSnapshot
): boolean =>
  a.replacing === b.replacing &&
  a.activeCount === b.activeCount &&
  a.archived.length === b.archived.length &&
  a.archived.every((item, index) => {
    const other = b.archived[index]
    return (
      other !== undefined &&
      item.id === other.id &&
      item.title === other.title &&
      item.archivedAt === other.archivedAt &&
      item.updatedAt === other.updatedAt
    )
  })

const readMcpSnapshot = (port: McpSettingsPort): McpSettingsSnapshot => ({
  supportsStdio: port.supportsStdio,
  cimdUrl: port.getCimdUrl(),
  servers: port.getServers(),
  runtimes: port.getRuntimes(),
  secretsByServer: port.getSecretSummaries(),
})

/**
 * Attaches the Settings bridge host to the `"main"` app runtime.
 * `"main"` remains the single state owner for secrets, MCP connections, Python runtime, and chat history.
 */
export const attachSettingsBridgeHost = ({
  runtime,
  store,
  transport,
  saveFile,
  focusMainWindow,
}: {
  readonly runtime: AppRuntime
  readonly store: SyncedKeyValueStore
  readonly transport: SettingsBridgeTransport
  readonly saveFile: (name: string, blob: Blob) => Promise<void>
  readonly focusMainWindow?: () => void
}): (() => void) => {
  const { account, conversations, historyBackup, mcp, providers, python, webResearch } =
    runtime.slices
  const send = (message: SettingsBridgeMessage) => {
    void transport.send(message).catch(() => undefined)
  }

  let peerConnected = false

  const pushMcpSnapshot = () => {
    if (!peerConnected || !mcp) {
      return
    }
    send({ kind: 'mcp-snapshot', snapshot: readMcpSnapshot(mcp.settingsPort) })
  }

  let lastHistory: HistorySettingsSnapshot | null = null
  const pushHistoryState = (force = false) => {
    if (!peerConnected) {
      return
    }
    const next = conversations.getHistoryState()
    if (
      !force &&
      lastHistory &&
      lastHistory.replacing === next.replacing &&
      lastHistory.empty === next.empty
    ) {
      return
    }
    lastHistory = next
    send({ kind: 'history-state', state: next })
  }

  let lastArchivedChats: ArchivedChatsSettingsSnapshot | null = null
  const pushArchivedChatsState = (force = false) => {
    if (!peerConnected) {
      return
    }
    const next = conversations.getArchivedChatsState()
    if (!force && lastArchivedChats && sameArchivedChatsState(lastArchivedChats, next)) {
      return
    }
    lastArchivedChats = next
    send({ kind: 'archived-chats-state', state: next })
  }

  const pushProvidersSnapshot = () => {
    if (!peerConnected || !providers) {
      return
    }
    send({ kind: 'providers-snapshot', state: providers.getState() })
  }

  const unsubMcp = mcp ? mcp.settingsPort.subscribe(pushMcpSnapshot) : () => {}
  const unsubProviders = providers ? providers.subscribe(pushProvidersSnapshot) : () => {}
  const unsubConversations = conversations.subscribe(() => {
    pushHistoryState(false)
    pushArchivedChatsState(false)
  })

  const handleRpc = async (req: SettingsRpcRequest): Promise<unknown> => {
    switch (req.method) {
      case 'account.load':
        await account.hydrate()
        return account.getApiKey()
      case 'account.save':
        await account.setApiKey(req.params as SettingsRpcMap['account.save']['params'])
        return null
      case 'webResearch.load':
        if (!webResearch) {
          return null
        }
        await webResearch.hydrate()
        return webResearch.getApiKey()
      case 'webResearch.save':
        if (webResearch) {
          await webResearch.setApiKey(req.params as SettingsRpcMap['webResearch.save']['params'])
        }
        return null
      case 'python.status':
        if (!python?.runtime) {
          throw new Error('Python runtime is unavailable')
        }
        return python.runtime.status()
      case 'python.reset':
        if (!python?.runtime) {
          throw new Error('Python runtime is unavailable')
        }
        await python.runtime.reset()
        return null
      case 'history.exportAndSave': {
        if (!historyBackup) {
          throw new Error('History backup is unavailable')
        }
        const { name, blob } = await historyBackup.exportHistory()
        await saveFile(name, blob)
        return null
      }
      case 'history.importBlob': {
        if (!historyBackup) {
          throw new Error('History backup is unavailable')
        }
        const { blobId, name, type } = req.params as SettingsRpcMap['history.importBlob']['params']
        const blob = await runtime.blobs.get(blobId)
        await runtime.blobs.delete([blobId]).catch(() => undefined)
        if (!blob) {
          throw new Error('Import archive data could not be loaded')
        }
        const file = new File([blob], name, { type: type || 'application/zip' })
        return historyBackup.importHistory(file)
      }
      case 'history.clear':
        if (!historyBackup) {
          throw new Error('History backup is unavailable')
        }
        await historyBackup.clearHistory()
        return null
      case 'archivedChats.open':
        conversations.commands.selectSession(
          req.params as SettingsRpcMap['archivedChats.open']['params']
        )
        focusMainWindow?.()
        return null
      case 'archivedChats.archive': {
        const { id, archivedAt } = req.params as SettingsRpcMap['archivedChats.archive']['params']
        return conversations.commands.archiveSession(id, true, {
          ...(archivedAt !== undefined ? { archivedAt } : {}),
          silent: true,
        })
      }
      case 'archivedChats.unarchive':
        return conversations.commands.archiveSession(
          req.params as SettingsRpcMap['archivedChats.unarchive']['params'],
          false,
          { silent: true }
        )
      case 'archivedChats.delete':
        return conversations.commands.removeSession(
          req.params as SettingsRpcMap['archivedChats.delete']['params']
        )
      case 'archivedChats.archiveAll':
        return conversations.commands.archiveAllActive()
      case 'archivedChats.unarchiveAll':
        return conversations.commands.unarchiveAllArchived()
      case 'mcp.setCimdUrl':
        mcp?.settingsPort.setCimdUrl(req.params as SettingsRpcMap['mcp.setCimdUrl']['params'])
        return null
      case 'mcp.refreshSecretSummary':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        return mcp.settingsPort.refreshSecretSummary(
          req.params as SettingsRpcMap['mcp.refreshSecretSummary']['params']
        )
      case 'mcp.getDiagnostics':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        return mcp.settingsPort.getDiagnostics(
          req.params as SettingsRpcMap['mcp.getDiagnostics']['params']
        )
      case 'mcp.addServer': {
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        const [server, secrets, options] = req.params as SettingsRpcMap['mcp.addServer']['params']
        return mcp.settingsPort.addServer(server, secrets, options)
      }
      case 'mcp.importServersFromJson': {
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        const [raw, options] = req.params as SettingsRpcMap['mcp.importServersFromJson']['params']
        return mcp.settingsPort.importServersFromJson(raw, options)
      }
      case 'mcp.updateServer': {
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        const [id, patch, secrets, options] =
          req.params as SettingsRpcMap['mcp.updateServer']['params']
        await mcp.settingsPort.updateServer(id, patch, secrets, options)
        return null
      }
      case 'mcp.removeServer':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.removeServer(
          req.params as SettingsRpcMap['mcp.removeServer']['params']
        )
        return null
      case 'mcp.toggleServer': {
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        const [id, enabled] = req.params as SettingsRpcMap['mcp.toggleServer']['params']
        await mcp.settingsPort.toggleServer(id, enabled)
        return null
      }
      case 'mcp.toggleServerTool': {
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        const [serverId, toolName, enabled] =
          req.params as SettingsRpcMap['mcp.toggleServerTool']['params']
        mcp.settingsPort.toggleServerTool(serverId, toolName, enabled)
        return null
      }
      case 'mcp.connectServer':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.connectServer(
          req.params as SettingsRpcMap['mcp.connectServer']['params']
        )
        return null
      case 'mcp.cancelConnect':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.cancelConnect(
          req.params as SettingsRpcMap['mcp.cancelConnect']['params']
        )
        return null
      case 'mcp.refreshServer':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.refreshServer(
          req.params as SettingsRpcMap['mcp.refreshServer']['params']
        )
        return null
      case 'mcp.startOAuth':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.startOAuth(req.params as SettingsRpcMap['mcp.startOAuth']['params'])
        return null
      case 'mcp.cancelOAuth':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.cancelOAuth(
          req.params as SettingsRpcMap['mcp.cancelOAuth']['params']
        )
        return null
      case 'mcp.signOutOAuth':
        if (!mcp) {
          throw new Error('MCP is unavailable')
        }
        await mcp.settingsPort.signOutOAuth(
          req.params as SettingsRpcMap['mcp.signOutOAuth']['params']
        )
        return null
      case 'providers.setEnabled':
        providers?.setEnabled(req.params as SettingsRpcMap['providers.setEnabled']['params'])
        return null
      case 'providers.verifyAndConnect': {
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        const [providerId, apiKey, options] =
          req.params as SettingsRpcMap['providers.verifyAndConnect']['params']
        return providers.verifyAndConnectProvider(providerId, apiKey, options)
      }
      case 'providers.remove':
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        await providers.removeProvider(req.params as SettingsRpcMap['providers.remove']['params'])
        return null
      case 'providers.toggleModel': {
        const [providerId, modelId, enabled] =
          req.params as SettingsRpcMap['providers.toggleModel']['params']
        providers?.toggleModel(providerId, modelId, enabled)
        return null
      }
      case 'providers.setBaseUrl': {
        const [providerId, baseUrl] = req.params as SettingsRpcMap['providers.setBaseUrl']['params']
        providers?.setProviderBaseUrl(providerId, baseUrl)
        return null
      }
      case 'providers.probeCustom':
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        return providers.probeCustomEndpoint(
          req.params as SettingsRpcMap['providers.probeCustom']['params']
        )
      case 'providers.saveCustom': {
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        const { config, apiKey } = req.params as SettingsRpcMap['providers.saveCustom']['params']
        return providers.saveCustomEndpoint(config, apiKey)
      }
      case 'providers.probeAndSaveCustom':
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        return providers.probeAndSaveCustomEndpoint(
          req.params as SettingsRpcMap['providers.probeAndSaveCustom']['params']
        )
      case 'providers.removeCustom':
        if (!providers) {
          throw new Error('Providers are unavailable')
        }
        await providers.removeCustomEndpoint(
          req.params as SettingsRpcMap['providers.removeCustom']['params']
        )
        return null
      case 'providers.refreshCatalog':
        if (!providers) {
          return false
        }
        return providers.refreshCatalog(
          req.params as SettingsRpcMap['providers.refreshCatalog']['params']
        )
    }
  }

  const unlisten = transport.listen((raw) => {
    if (!isBridgeMessage(raw)) {
      return
    }
    if (raw.kind === 'hello') {
      peerConnected = true
      pushMcpSnapshot()
      pushProvidersSnapshot()
      pushHistoryState(true)
      pushArchivedChatsState(true)
      return
    }
    if (raw.kind === 'kv-changed') {
      store.applyRemote(raw.key, raw.value)
      return
    }
    if (raw.kind === 'rpc-req') {
      void handleRpc(raw).then(
        (result) => {
          send({ kind: 'rpc-res', id: raw.id, ok: true, result })
        },
        (error: unknown) => {
          send({
            kind: 'rpc-res',
            id: raw.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof BackupError ? { backupErrorKey: error.key } : {}),
          })
        }
      )
    }
  })

  return () => {
    unlisten()
    unsubMcp()
    unsubProviders()
    unsubConversations()
  }
}

export type SettingsBridgeClient = {
  readonly store: SyncedKeyValueStore
  readonly accountSecret: SecretSlot
  readonly firecrawlSecret: SecretSlot
  readonly pythonRuntime: {
    readonly status: () => Promise<NativeRuntimeStatus>
    readonly reset: () => Promise<void>
  }
  readonly mcpPort: McpSettingsPort
  readonly providersPort: ProvidersSettingsPort
  readonly dataSettingsActions: DataSettingsActions
  readonly archivedChatsPort: ArchivedChatsSettingsPort
  readonly ready: () => Promise<void>
  readonly dispose: () => void
}

/**
 * Creates the Settings-window side of the bridge: mirrors live MCP and chat-history snapshots
 * from `"main"`, forwards all mutations via RPC, and synchronizes `KeyValueStore` writes.
 */
export const createSettingsBridgeClient = ({
  baseStore,
  blobs,
  transport,
  notify,
  newId,
}: {
  readonly baseStore: KeyValueStore
  readonly blobs: BlobStore
  readonly transport: SettingsBridgeTransport
  readonly notify: NoticePort
  readonly newId: () => string
}): SettingsBridgeClient => {
  let nextId = 1
  const pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void
      readonly reject: (error: Error) => void
    }
  >()

  const send = (message: SettingsBridgeMessage) =>
    transport.send(message).catch((error: unknown) => {
      throw error instanceof Error ? error : new Error(String(error))
    })

  const call = <M extends SettingsRpcMethod>(
    method: M,
    params: SettingsRpcMap[M]['params']
  ): Promise<SettingsRpcMap[M]['result']> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      void send({ kind: 'rpc-req', id, method, params }).catch((error: Error) => {
        pending.delete(id)
        reject(error)
      })
    })

  const store = createSyncedKeyValueStore(baseStore, (key, value) => {
    void transport.send({ kind: 'kv-changed', key, value }).catch(() => undefined)
  })

  let mcpSnapshot: McpSettingsSnapshot = EMPTY_MCP_SNAPSHOT
  const mcpListeners = new Set<() => void>()
  const emitMcp = () => {
    for (const listener of [...mcpListeners]) {
      listener()
    }
  }

  let historyState: HistorySettingsSnapshot = EMPTY_HISTORY_STATE
  const historyListeners = new Set<() => void>()
  const emitHistory = () => {
    for (const listener of [...historyListeners]) {
      listener()
    }
  }

  let archivedChatsState: ArchivedChatsSettingsSnapshot = EMPTY_ARCHIVED_CHATS_STATE
  const archivedChatsListeners = new Set<() => void>()
  const emitArchivedChats = () => {
    for (const listener of [...archivedChatsListeners]) {
      listener()
    }
  }

  let providersState: ProvidersState = EMPTY_PROVIDERS_STATE
  const providersListeners = new Set<() => void>()
  const emitProviders = () => {
    for (const listener of [...providersListeners]) {
      listener()
    }
  }

  const unlisten = transport.listen((raw) => {
    if (!isBridgeMessage(raw)) {
      return
    }
    if (raw.kind === 'kv-changed') {
      store.applyRemote(raw.key, raw.value)
      return
    }
    if (raw.kind === 'mcp-snapshot') {
      mcpSnapshot = raw.snapshot
      emitMcp()
      return
    }
    if (raw.kind === 'history-state') {
      historyState = raw.state
      emitHistory()
      return
    }
    if (raw.kind === 'archived-chats-state') {
      archivedChatsState = raw.state
      emitArchivedChats()
      return
    }
    if (raw.kind === 'providers-snapshot') {
      providersState = raw.state
      emitProviders()
      return
    }
    if (raw.kind === 'rpc-res') {
      const entry = pending.get(raw.id)
      if (!entry) {
        return
      }
      pending.delete(raw.id)
      if (raw.ok) {
        entry.resolve(raw.result)
      } else if (raw.backupErrorKey) {
        entry.reject(new BackupError(raw.backupErrorKey))
      } else {
        entry.reject(new Error(raw.error))
      }
    }
  })

  const accountSecret: SecretSlot = {
    load: () => call('account.load', undefined),
    save: (value) => call('account.save', value).then(() => undefined),
  }

  const firecrawlSecret: SecretSlot = {
    load: () => call('webResearch.load', undefined),
    save: (value) => call('webResearch.save', value).then(() => undefined),
  }

  const pythonRuntime = {
    status: () => call('python.status', undefined),
    reset: () => call('python.reset', undefined).then(() => undefined),
  }

  const mcpPort: McpSettingsPort = {
    get supportsStdio() {
      return mcpSnapshot.supportsStdio
    },
    subscribe: (listener) => {
      mcpListeners.add(listener)
      return () => {
        mcpListeners.delete(listener)
      }
    },
    getCimdUrl: () => mcpSnapshot.cimdUrl,
    setCimdUrl: (url) => {
      mcpSnapshot = { ...mcpSnapshot, cimdUrl: url }
      emitMcp()
      void call('mcp.setCimdUrl', url).catch(() => undefined)
    },
    getServers: () => mcpSnapshot.servers,
    getRuntimes: () => mcpSnapshot.runtimes,
    getSecretSummaries: () => mcpSnapshot.secretsByServer,
    refreshSecretSummary: (serverId) => call('mcp.refreshSecretSummary', serverId),
    getDiagnostics: (serverId) => call('mcp.getDiagnostics', serverId),
    addServer: (server, secrets, options) => call('mcp.addServer', [server, secrets, options]),
    importServersFromJson: (raw, options) => call('mcp.importServersFromJson', [raw, options]),
    updateServer: (id, patch, secrets, options) =>
      call('mcp.updateServer', [id, patch, secrets, options]).then(() => undefined),
    removeServer: (id) => call('mcp.removeServer', id).then(() => undefined),
    toggleServer: (id, enabled) => call('mcp.toggleServer', [id, enabled]).then(() => undefined),
    toggleServerTool: (serverId, toolName, enabled) => {
      void call('mcp.toggleServerTool', [serverId, toolName, enabled]).catch(() => undefined)
    },
    connectServer: (id) => call('mcp.connectServer', id).then(() => undefined),
    cancelConnect: (id) => call('mcp.cancelConnect', id).then(() => undefined),
    refreshServer: (id) => call('mcp.refreshServer', id).then(() => undefined),
    startOAuth: (serverId) => call('mcp.startOAuth', serverId).then(() => undefined),
    cancelOAuth: (serverId) => call('mcp.cancelOAuth', serverId).then(() => undefined),
    signOutOAuth: (serverId) => call('mcp.signOutOAuth', serverId).then(() => undefined),
  }

  const subscribeHistory = (listener: () => void) => {
    historyListeners.add(listener)
    return () => {
      historyListeners.delete(listener)
    }
  }
  const getHistoryState = () => historyState

  const dataSettingsActions: DataSettingsActions = {
    exportHistory: async () => {
      await call('history.exportAndSave', undefined)
      return { name: '', blob: new Blob() }
    },
    // `history.exportAndSave` already invokes the native save dialog on `"main"`.
    saveFile: async () => undefined,
    importHistory: async (file) => {
      const blobId = `settings-import-${newId()}`
      await blobs.put([{ id: blobId, blob: file }])
      try {
        return await call('history.importBlob', {
          blobId,
          name: file.name,
          type: file.type,
        })
      } catch (error) {
        await blobs.delete([blobId]).catch(() => undefined)
        throw error
      }
    },
    clearHistory: () => call('history.clear', undefined).then(() => undefined),
    useSessionState: () => useSyncExternalStore(subscribeHistory, getHistoryState, getHistoryState),
    notify,
  }

  const subscribeArchivedChats = (listener: () => void) => {
    archivedChatsListeners.add(listener)
    return () => {
      archivedChatsListeners.delete(listener)
    }
  }
  const getArchivedChatsState = () => archivedChatsState

  const archivedChatsPort: ArchivedChatsSettingsPort = {
    useState: () =>
      useSyncExternalStore(subscribeArchivedChats, getArchivedChatsState, getArchivedChatsState),
    openSession: (id) => call('archivedChats.open', id).then(() => undefined),
    archiveSession: (id, archivedAt) =>
      call('archivedChats.archive', {
        id,
        ...(archivedAt !== undefined ? { archivedAt } : {}),
      }),
    unarchiveSession: (id) => call('archivedChats.unarchive', id),
    deleteSession: (id) => call('archivedChats.delete', id),
    archiveAllActive: () => call('archivedChats.archiveAll', undefined),
    unarchiveAllArchived: () => call('archivedChats.unarchiveAll', undefined),
    notify,
  }

  const providersPort: ProvidersSettingsPort = {
    getState: () => providersState,
    subscribe: (listener) => {
      providersListeners.add(listener)
      return () => {
        providersListeners.delete(listener)
      }
    },
    setEnabled: (enabled) => {
      void call('providers.setEnabled', enabled).catch(() => undefined)
    },
    verifyAndConnectProvider: (providerId, apiKey, options) =>
      call('providers.verifyAndConnect', [providerId, apiKey, options]),
    removeProvider: (providerId) => call('providers.remove', providerId).then(() => undefined),
    toggleModel: (providerId, modelId, enabled) => {
      void call('providers.toggleModel', [providerId, modelId, enabled]).catch(() => undefined)
    },
    setProviderBaseUrl: (providerId, baseUrl) => {
      void call('providers.setBaseUrl', [providerId, baseUrl]).catch(() => undefined)
    },
    probeCustomEndpoint: (params) => call('providers.probeCustom', params),
    saveCustomEndpoint: (config, apiKey) =>
      call('providers.saveCustom', apiKey === undefined ? { config } : { config, apiKey }),
    probeAndSaveCustomEndpoint: (params) => call('providers.probeAndSaveCustom', params),
    removeCustomEndpoint: (id) => call('providers.removeCustom', id).then(() => undefined),
    refreshCatalog: (force) => call('providers.refreshCatalog', force),
    openExternal: async (url) => {
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    },
  }

  const ready = async () => {
    await transport.ready
    await transport.send({ kind: 'hello' }).catch(() => undefined)
  }

  const dispose = () => {
    unlisten()
    store.dispose()
    mcpListeners.clear()
    providersListeners.clear()
    historyListeners.clear()
    archivedChatsListeners.clear()
    for (const entry of pending.values()) {
      entry.reject(new Error('Settings bridge disposed'))
    }
    pending.clear()
  }

  return {
    store,
    accountSecret,
    firecrawlSecret,
    pythonRuntime,
    mcpPort,
    providersPort,
    dataSettingsActions,
    archivedChatsPort,
    ready,
    dispose,
  }
}
