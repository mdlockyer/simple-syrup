/**
 * Tauri desktop host adapters.
 */

const invoke = async <T>(...args: Parameters<typeof import('@tauri-apps/api/core').invoke>) =>
  (await import('@tauri-apps/api/core')).invoke<T>(...args)

/**
 * 桌面版的网络请求由 Rust 端（tauri-plugin-http）发出：不受 webview 的 CORS 限制，
 * 也不复用 WKWebView 的连接（Safari 会在复用刚被服务端关闭的连接时报 network connection lost）。
 * 支持流式响应体与 AbortSignal。
 */
export const desktopFetch = async (url: string, init: RequestInit): Promise<Response> =>
  (await import('@tauri-apps/plugin-http')).fetch(url, init)

/** 从桌面端私有存储读取 API Key（含旧版钥匙串一次性迁移）；没有保存过时为 null */
export const loadKeychainApiKey = (): Promise<string | null> => invoke<string | null>('get_api_key')

/** 写入桌面端私有存储；null 表示删除 */
export const saveKeychainApiKey = (key: string | null): Promise<void> =>
  invoke<null>('set_api_key', { key }).then(() => undefined)

/** 从桌面端私有存储读取 Firecrawl API Key；没有保存过时为 null */
export const loadFirecrawlApiKey = (): Promise<string | null> =>
  invoke<string | null>('get_firecrawl_api_key')

/** 写入桌面端私有存储中的 Firecrawl API Key；null 表示删除 */
export const saveFirecrawlApiKey = (key: string | null): Promise<void> =>
  invoke<null>('set_firecrawl_api_key', { key }).then(() => undefined)

/** Reads a BYOK provider API key from private desktop storage; `null` when unset. */
export const loadProviderApiKey = (providerId: string): Promise<string | null> =>
  invoke<string | null>('get_provider_api_key', { providerId })

/** Writes a BYOK provider API key to private desktop storage; `null` removes it. */
export const saveProviderApiKey = (providerId: string, key: string | null): Promise<void> =>
  invoke<null>('set_provider_api_key', { providerId, key }).then(() => undefined)

/** Lists provider IDs that currently have a saved BYOK API key on desktop. */
export const listProviderApiKeyIds = (): Promise<string[]> =>
  invoke<string[]>('list_provider_api_key_ids')

/**
 * Signs in to OpenRouter in the default browser (PKCE with a localhost callback) and resolves with
 * the new key. Aborting stops the wait. Rejects with `'cancelled'`, `'denied'`, `'timed-out'`, or a
 * sentence describing the failure.
 */
export const openRouterSignIn = (signal: AbortSignal): Promise<string> => {
  if (signal.aborted) {
    return Promise.reject(new Error('cancelled'))
  }
  const onAbort = () => {
    void invoke<null>('provider_setup_openrouter_cancel').catch(() => undefined)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return invoke<string>('provider_setup_openrouter_sign_in').then(
    (key) => {
      signal.removeEventListener('abort', onAbort)
      return key
    },
    (error: unknown) => {
      signal.removeEventListener('abort', onAbort)
      throw new Error(typeof error === 'string' ? error : String(error))
    }
  )
}

/** Names of well-known provider key variables (e.g. `ANTHROPIC_API_KEY`) set in the user's shell. */
export const listEnvProviderKeyNames = (): Promise<string[]> =>
  invoke<string[]>('provider_setup_env_key_names')

/** The value of one allowlisted provider key variable, or `null` when it is not set. */
export const readEnvProviderKey = (name: string): Promise<string | null> =>
  invoke<string | null>('provider_setup_env_key', { name })

export type DesktopScrapeResponse = {
  url: string
  title: string | null
  markdown: string
  source: 'markdown-negotiated' | 'http' | 'pdf' | 'webview'
}

let nextScrapeRequestId = 0

/**
 * 桌面端本地网页抓取：Rust 侧先通过 reqwest（含 Markdown 协商与 Readability）提取正文，
 * 对纯 JS 渲染页面回退到隔离的隐身子 WebView；支持通过 AbortSignal 取消在途抓取。
 */
export const desktopScrape = (
  url: string,
  options: { signal: AbortSignal; timeoutMs: number }
): Promise<DesktopScrapeResponse> => {
  if (options.signal.aborted) {
    return Promise.reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  const requestId = `scrape-${Date.now()}-${++nextScrapeRequestId}`
  return new Promise<DesktopScrapeResponse>((resolve, reject) => {
    const onAbort = () => {
      void invoke<null>('web_scrape_cancel', { requestId }).catch(() => undefined)
      reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    invoke<DesktopScrapeResponse>('web_scrape_local', {
      requestId,
      url,
      timeoutMs: options.timeoutMs,
    }).then(
      (result) => {
        options.signal.removeEventListener('abort', onAbort)
        if (!options.signal.aborted) {
          resolve(result)
        }
      },
      (error) => {
        options.signal.removeEventListener('abort', onAbort)
        if (!options.signal.aborted) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }
    )
  })
}

/**
 * 弹出系统保存对话框并写入文件。WKWebView 不支持 blob: 链接的 download 属性，
 * 桌面版只能由原生端保存。返回 false 表示用户取消。
 */
export const saveFileWithDialog = async (name: string, blob: Blob): Promise<boolean> =>
  invoke<boolean>('save_file', new Uint8Array(await blob.arrayBuffer()), {
    headers: { 'x-file-name': encodeURIComponent(name) },
  })

/** 在系统默认浏览器或外部应用中打开 URL */
export const openExternalUrl = async (url: string): Promise<void> => {
  const { openUrl } = await import('@tauri-apps/plugin-opener')
  await openUrl(url)
}

/** 触发桌面端原生剪贴板/选区编辑命令（cut / copy / paste / selectAll），支持富文本与图片粘贴 */
export const desktopEditAction = (
  action: 'cut' | 'copy' | 'paste' | 'selectAll'
): Promise<boolean> => invoke<boolean>('edit_action', { action })

export type DesktopRgba = readonly [number, number, number, number]

/** 同步桌面端原生窗口主题外观与底色，避免深浅色切换及快速缩放时露出反差色边 */
export const setDesktopWindowAppearance = (
  theme: 'light' | 'dark' | 'system',
  backgroundColor: DesktopRgba | null
): Promise<void> =>
  invoke<null>('set_window_appearance', {
    theme,
    backgroundColor: backgroundColor ? [...backgroundColor] : null,
  }).then(() => undefined)

export type DesktopMenuAction =
  | 'new-chat'
  | 'search-chats'
  | 'export-markdown'
  | 'find-in-chat'
  | 'find-next'
  | 'find-previous'
  | 'toggle-sidebar'
  | 'toggle-activity'
  | 'toggle-files'
  | 'toggle-browser'
  | 'stop-reply'
  | 'copy-last-response'

/** 订阅桌面端原生菜单栏触发的应用级动作，返回取消订阅函数 */
export const onMenuAction = (handler: (action: DesktopMenuAction) => void): (() => void) =>
  listenEvent<DesktopMenuAction>('app://menu-action', handler)

/** 打开或聚焦桌面端原生设置窗口，可选切换到指定分组 */
export const openDesktopSettingsWindow = (section?: string): Promise<void> =>
  invoke<null>('open_settings_window', { section: section ?? null }).then(() => undefined)

/** 设置窗口首帧渲染完成后显示并聚焦原生窗口 */
export const showDesktopSettingsWindow = (): Promise<void> =>
  invoke<null>('show_settings_window').then(() => undefined)

/** 将主窗口取消最小化并置前聚焦（例如从设置窗口打开已归档对话时） */
export const focusDesktopMainWindow = (): Promise<void> =>
  invoke<null>('focus_main_window').then(() => undefined)

/** 在主窗口与设置窗口之间定向转发一条同步消息 */
export const sendDesktopSettingsBridgeMessage = (payload: unknown): Promise<void> =>
  invoke<null>('settings_bridge_send', { payload }).then(() => undefined)

/** 订阅来自对端窗口的设置同步消息；`ready` 在底层事件监听就绪后 resolve */
export const subscribeDesktopSettingsBridge = <T = unknown>(
  handler: (payload: T) => void
): { readonly ready: Promise<void>; readonly dispose: () => void } => {
  let cancelled = false
  let unlisten: (() => void) | undefined
  const ready = import('@tauri-apps/api/event')
    .then(({ listen }) => listen<T>('settings://bridge', (event) => handler(event.payload)))
    .then((dispose) => {
      if (cancelled) {
        dispose()
      } else {
        unlisten = dispose
      }
    })
  return {
    ready,
    dispose: () => {
      cancelled = true
      unlisten?.()
    },
  }
}

/** 订阅主窗口发出的设置窗口分组切换通知 */
export const onDesktopSettingsNavigate = (handler: (section: string) => void): (() => void) =>
  listenEvent<string>('settings://navigate', handler)

/**
 * 桌面 webview 不会为 target="_blank" 打开新窗口：回复里的链接、来源和充值链接都会失效。
 * 默认将 http(s) 链接交给内置浏览器侧边栏；标记 data-external-browser="true" 或 mailto/tel
 * 仍用系统默认浏览器打开。
 */
export const openExternalLinksInBrowser = (onOpenHttpUrl?: (url: string) => void) => {
  document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) {
        return
      }
      const link = (event.target as Element | null)?.closest?.('a[href]')
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) {
        return
      }
      const url = new URL(link.href, location.href)
      const external = url.origin !== location.origin || link.target === '_blank'
      if (!external || !['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) {
        return
      }
      event.preventDefault()
      const forceExternal = link.dataset.externalBrowser === 'true'
      if (
        !forceExternal &&
        onOpenHttpUrl &&
        (url.protocol === 'http:' || url.protocol === 'https:')
      ) {
        onOpenHttpUrl(url.href)
        return
      }
      void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url.href))
    },
    true
  )
}

// ---------- 内置浏览器原生多 Webview IPC ----------

export type BrowserBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type BrowserTabStatePayload = {
  tabId: string
  url: string
  title: string | null
  isLoading: boolean | null
  canGoBack: boolean | null
  canGoForward: boolean | null
}

export type BrowserNewTabPayload = {
  tabId: string
  url: string
}

export type BrowserBlockedPayload = {
  tabId: string
  url: string
  reason: string
}

export type BrowserSnapshotResult = {
  dataUrl: string
  width: number
  height: number
  pixelWidth?: number
  pixelHeight?: number
}

export type BrowserStateResult = {
  url: string
  canGoBack: boolean
  canGoForward: boolean
}

export const browserSetOptions = (allowLocalhost: boolean): Promise<void> =>
  invoke<null>('browser_set_options', { allowLocalhost }).then(() => undefined)

export const browserCreateTab = (options: {
  tabId: string
  url: string
  bounds: BrowserBounds
  visible: boolean
  zoom?: number
  initiator?: 'user' | 'model'
}): Promise<void> => invoke<null>('browser_create_tab', { options }).then(() => undefined)

export const browserCloseTab = (tabId: string): Promise<void> =>
  invoke<null>('browser_close_tab', { tabId }).then(() => undefined)

export const browserSetActiveTab = (
  tabId: string | null,
  bounds: BrowserBounds | null,
  visible: boolean,
  zoom?: number
): Promise<void> =>
  invoke<null>('browser_set_active_tab', { tabId, bounds, visible, zoom }).then(() => undefined)

export const browserSetBounds = (bounds: BrowserBounds, zoom?: number): Promise<void> =>
  invoke<null>('browser_set_bounds', { bounds, zoom }).then(() => undefined)

export const browserSetZoom = (tabId: string, zoom: number): Promise<number> =>
  invoke<number>('browser_set_zoom', { tabId, zoom })

export const browserSetVisible = (visible: boolean): Promise<void> =>
  invoke<null>('browser_set_visible', { visible }).then(() => undefined)

export const browserNavigate = (
  tabId: string,
  url: string,
  initiator: 'user' | 'model' = 'user'
): Promise<string> => invoke<string>('browser_navigate', { tabId, url, initiator })

export const browserHistory = (
  tabId: string,
  action: 'back' | 'forward' | 'reload' | 'stop'
): Promise<void> => invoke<null>('browser_history', { tabId, action }).then(() => undefined)

export const browserGetState = (tabId: string): Promise<BrowserStateResult> =>
  invoke<BrowserStateResult>('browser_get_state', { tabId })

export const browserEvalJs = (
  tabId: string,
  script: string,
  isolatedWorld: boolean,
  timeoutMs?: number
): Promise<string> => invoke<string>('browser_eval_js', { tabId, script, isolatedWorld, timeoutMs })

export const browserTakeSnapshot = (
  tabId: string,
  maxWidth = 1280,
  isModel = false
): Promise<BrowserSnapshotResult> =>
  invoke<BrowserSnapshotResult>('browser_take_snapshot', { tabId, maxWidth, isModel })

export const browserClearData = (tabId: string): Promise<void> =>
  invoke<null>('browser_clear_data', { tabId }).then(() => undefined)

export const browserOpenDevtools = (tabId: string): Promise<void> =>
  invoke<null>('browser_open_devtools', { tabId }).then(() => undefined)

// ---------- 文件预览原生子 Webview IPC（HTML / PDF） ----------

export const previewSetContent = (
  bytes: Uint8Array,
  mimeType: 'text/html' | 'application/pdf'
): Promise<void> =>
  invoke<null>('preview_set_content', bytes, {
    headers: { 'x-mime-type': mimeType },
  }).then(() => undefined)

export const previewSetBounds = (bounds: BrowserBounds, zoom?: number): Promise<void> =>
  invoke<null>('preview_set_bounds', { bounds, zoom }).then(() => undefined)

export const previewSetVisible = (visible: boolean): Promise<void> =>
  invoke<null>('preview_set_visible', { visible }).then(() => undefined)

export const previewReload = (): Promise<void> =>
  invoke<null>('preview_reload').then(() => undefined)

export const previewTakeSnapshot = (maxWidth = 1280): Promise<BrowserSnapshotResult> =>
  invoke<BrowserSnapshotResult>('preview_take_snapshot', { maxWidth })

export const previewOpenDevtools = (): Promise<void> =>
  invoke<null>('preview_open_devtools').then(() => undefined)

const listenEvent = <T>(eventName: string, handler: (payload: T) => void): (() => void) => {
  let cancelled = false
  let unlisten: (() => void) | undefined
  void import('@tauri-apps/api/event').then(({ listen }) => {
    void listen<T>(eventName, (event) => handler(event.payload)).then((dispose) => {
      if (cancelled) {
        dispose()
      } else {
        unlisten = dispose
      }
    })
  })
  return () => {
    cancelled = true
    unlisten?.()
  }
}

export type PreviewContextMenuPayload = {
  x: number
  y: number
}

export const onPreviewContextMenu = (handler: (payload: PreviewContextMenuPayload) => void) =>
  listenEvent<PreviewContextMenuPayload>('preview://context-menu', handler)

export const onBrowserState = (handler: (payload: BrowserTabStatePayload) => void) =>
  listenEvent<BrowserTabStatePayload>('browser://state', handler)

export const onBrowserNewTabRequested = (handler: (payload: BrowserNewTabPayload) => void) =>
  listenEvent<BrowserNewTabPayload>('browser://new-tab-requested', handler)

export const onBrowserNavigationBlocked = (handler: (payload: BrowserBlockedPayload) => void) =>
  listenEvent<BrowserBlockedPayload>('browser://navigation-blocked', handler)

export const onBrowserDownloadBlocked = (handler: (payload: BrowserBlockedPayload) => void) =>
  listenEvent<BrowserBlockedPayload>('browser://download-blocked', handler)

// ---------- 桌面端原生沙箱 Python REPL IPC ----------

export type DesktopPresentedFile = {
  name: string
  mimeType: string
  dataBase64: string
}

export type DesktopPythonRunResponse = {
  stdout: string
  result: string | null
  error: string | null
  interrupted: boolean
  restarted: boolean
  images: string[]
  dropped: number
  files: DesktopPresentedFile[]
}

export const pythonRun = (
  code: string,
  sessionId?: string,
  timeoutMs?: number
): Promise<DesktopPythonRunResponse> =>
  invoke<DesktopPythonRunResponse>('python_run', {
    code,
    sessionId: sessionId ?? null,
    timeoutMs: timeoutMs ?? null,
  })

export const pythonInterrupt = (): Promise<void> =>
  invoke<null>('python_interrupt').then(() => undefined)

export const pythonReset = (): Promise<void> => invoke<null>('python_reset').then(() => undefined)

export const pythonStageUpload = (
  sessionId: string | undefined,
  fileId: string,
  name: string,
  bytes: Uint8Array
): Promise<string> =>
  invoke<string>('python_stage_upload', bytes, {
    headers: {
      ...(sessionId ? { 'x-session-id': encodeURIComponent(sessionId) } : {}),
      'x-file-id': encodeURIComponent(fileId),
      'x-file-name': encodeURIComponent(name),
    },
  })

export type DesktopPythonPhase = 'installing' | 'starting' | 'running'

export const onPythonPhase = (handler: (phase: DesktopPythonPhase) => void) =>
  listenEvent<DesktopPythonPhase>('python://phase', handler)

export type ManagedPythonStatus = {
  ready: boolean
  version: string
  venvPython: string | null
  packages: string[]
}

export const pythonRuntimeStatus = (): Promise<ManagedPythonStatus> =>
  invoke<ManagedPythonStatus>('python_runtime_status')

export const pythonRuntimeReset = (): Promise<void> =>
  invoke<null>('python_runtime_reset').then(() => undefined)

/** 桌面端内置浏览器的宿主接口（browser slice 的 BrowserHost） */
export const desktopBrowserHost = {
  setOptions: browserSetOptions,
  createTab: browserCreateTab,
  closeTab: browserCloseTab,
  setActiveTab: browserSetActiveTab,
  setBounds: browserSetBounds,
  setZoom: browserSetZoom,
  setVisible: browserSetVisible,
  navigate: browserNavigate,
  history: browserHistory,
  getState: browserGetState,
  evalJs: browserEvalJs,
  takeSnapshot: browserTakeSnapshot,
  clearData: browserClearData,
  openDevtools: browserOpenDevtools,
  onState: onBrowserState,
  onNewTabRequested: onBrowserNewTabRequested,
  onNavigationBlocked: onBrowserNavigationBlocked,
  onDownloadBlocked: onBrowserDownloadBlocked,
}

/** 桌面端文件预览子 Webview 的宿主接口（workspace-files slice 的 PreviewHost） */
export const desktopPreviewHost = {
  setContent: previewSetContent,
  setBounds: previewSetBounds,
  setVisible: previewSetVisible,
  reload: previewReload,
  takeSnapshot: previewTakeSnapshot,
  openDevtools: previewOpenDevtools,
  onContextMenu: onPreviewContextMenu,
}

// ---------- 桌面端原生 MCP 客户端 IPC（2026-07-28 + 2025-* 双代兼容） ----------

export type DesktopMcpProtocolEra = '2026-07-28' | '2025-11-25' | '2025-06-18' | '2025-03-26'

export type DesktopMcpServerConfig =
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

export type DesktopMcpAuthChallenge = {
  readonly resourceMetadataUrl?: string | null
  readonly scope?: string | null
  readonly error?: string | null
  readonly errorDescription?: string | null
}

export type DesktopMcpServerCapabilities = {
  readonly tools: boolean
  readonly resources: boolean
  readonly prompts: boolean
  readonly completions: boolean
  readonly tasks: boolean
  readonly uiApps: boolean
}

export type DesktopMcpServerInfo = {
  readonly name: string
  readonly version?: string | null
  readonly title?: string | null
  readonly websiteUrl?: string | null
}

export type DesktopMcpConnectResult =
  | {
      readonly status: 'ready'
      readonly era: DesktopMcpProtocolEra
      readonly serverInfo: DesktopMcpServerInfo
      readonly capabilities: DesktopMcpServerCapabilities
      readonly instructions?: string | null
      readonly ttlMs?: number | null
    }
  | {
      readonly status: 'authRequired'
      readonly challenge: DesktopMcpAuthChallenge
    }

export type DesktopMcpPrimitivesSnapshot = {
  readonly tools: readonly Record<string, unknown>[]
  readonly resources: readonly Record<string, unknown>[]
  readonly resourceTemplates: readonly Record<string, unknown>[]
  readonly prompts: readonly Record<string, unknown>[]
  readonly ttlMs?: number | null
  readonly cacheScope?: string | null
}

export type DesktopMcpCallOutcome =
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
      readonly challenge: DesktopMcpAuthChallenge
    }

export type DesktopMcpTaskOutcome =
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
      readonly result: DesktopMcpCallOutcome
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

export type DesktopMcpReadResourceResult = {
  readonly contents: readonly Record<string, unknown>[]
}

export type DesktopMcpGetPromptResult = {
  readonly description?: string | null
  readonly messages: readonly Record<string, unknown>[]
}

export type DesktopMcpCompletionResult = {
  readonly values: readonly string[]
  readonly total?: number | null
  readonly hasMore: boolean
}

export type DesktopMcpSecretPatch = {
  readonly setEnv?: Readonly<Record<string, string>>
  readonly removeEnv?: readonly string[]
  readonly setHeaders?: Readonly<Record<string, string>>
  readonly removeHeaders?: readonly string[]
  readonly clearOauth?: boolean
}

export type DesktopMcpSecretSummary = {
  readonly envKeys: readonly string[]
  readonly headerKeys: readonly string[]
  readonly hasOauthToken: boolean
  readonly oauthExpiresAt?: number | null
  readonly oauthScopes: readonly string[]
}

export type DesktopMcpOAuthStartResult = {
  readonly summary: DesktopMcpSecretSummary
  readonly issuer?: string | null
}

export type DesktopMcpDiagnostics = {
  readonly era?: DesktopMcpProtocolEra | null
  readonly stderr: string
  readonly secrets: DesktopMcpSecretSummary
}

export type DesktopMcpProgressPayload = {
  readonly serverId: string
  readonly requestId?: string | null
  readonly progressToken?: unknown
  readonly progress?: number | null
  readonly total?: number | null
  readonly message?: string | null
}

export type DesktopMcpListChangedPayload = {
  readonly serverId: string
  readonly kind: 'tools' | 'resources' | 'prompts'
}

export type DesktopMcpLegacyElicitationPayload = {
  readonly serverId: string
  readonly rpcId: unknown
  readonly mode: 'form' | 'url'
  readonly message: string
  readonly requestedSchema?: Record<string, unknown> | null
  readonly url?: string | null
  readonly elicitationId?: string | null
}

export const mcpConnect = (
  serverId: string,
  config: DesktopMcpServerConfig
): Promise<DesktopMcpConnectResult> =>
  invoke<DesktopMcpConnectResult>('mcp_connect', { serverId, config })

export const mcpDisconnect = (serverId: string): Promise<void> =>
  invoke<null>('mcp_disconnect', { serverId }).then(() => undefined)

export const mcpListPrimitives = (
  serverId: string,
  config: DesktopMcpServerConfig,
  options: {
    readonly includeTools: boolean
    readonly includeResources: boolean
    readonly includePrompts: boolean
  }
): Promise<DesktopMcpPrimitivesSnapshot> =>
  invoke<DesktopMcpPrimitivesSnapshot>('mcp_list_primitives', {
    serverId,
    config,
    includeTools: options.includeTools,
    includeResources: options.includeResources,
    includePrompts: options.includePrompts,
  })

export const mcpCallTool = (params: {
  readonly serverId: string
  readonly config: DesktopMcpServerConfig
  readonly requestId: string
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly inputResponses?: Record<string, unknown> | null
  readonly requestState?: unknown
}): Promise<DesktopMcpCallOutcome> =>
  invoke<DesktopMcpCallOutcome>('mcp_call_tool', {
    serverId: params.serverId,
    config: params.config,
    requestId: params.requestId,
    name: params.name,
    arguments: params.arguments,
    inputResponses: params.inputResponses ?? null,
    requestState: params.requestState ?? null,
  })

export const mcpCancelRequest = (serverId: string, requestId: string): Promise<void> =>
  invoke<null>('mcp_cancel_request', { serverId, requestId }).then(() => undefined)

export const mcpReadResource = (
  serverId: string,
  config: DesktopMcpServerConfig,
  uri: string
): Promise<DesktopMcpReadResourceResult> =>
  invoke<DesktopMcpReadResourceResult>('mcp_read_resource', { serverId, config, uri })

export const mcpGetPrompt = (
  serverId: string,
  config: DesktopMcpServerConfig,
  name: string,
  args: Readonly<Record<string, string>>
): Promise<DesktopMcpGetPromptResult> =>
  invoke<DesktopMcpGetPromptResult>('mcp_get_prompt', {
    serverId,
    config,
    name,
    arguments: args,
  })

export const mcpComplete = (
  serverId: string,
  config: DesktopMcpServerConfig,
  reference: Record<string, unknown>,
  argumentName: string,
  argumentValue: string
): Promise<DesktopMcpCompletionResult> =>
  invoke<DesktopMcpCompletionResult>('mcp_complete', {
    serverId,
    config,
    reference,
    argumentName,
    argumentValue,
  })

export const mcpTaskAction = (params: {
  readonly serverId: string
  readonly config: DesktopMcpServerConfig
  readonly action: 'get' | 'update' | 'cancel'
  readonly taskId: string
  readonly inputResponses?: Record<string, unknown> | null
}): Promise<DesktopMcpTaskOutcome> =>
  invoke<DesktopMcpTaskOutcome>('mcp_task_action', {
    serverId: params.serverId,
    config: params.config,
    action: params.action,
    taskId: params.taskId,
    inputResponses: params.inputResponses ?? null,
  })

export const mcpRespondLegacyElicitation = (
  serverId: string,
  rpcId: unknown,
  response: Record<string, unknown>
): Promise<void> =>
  invoke<null>('mcp_respond_legacy_elicitation', { serverId, rpcId, response }).then(
    () => undefined
  )

export const mcpSetSecrets = (
  serverId: string,
  patch: DesktopMcpSecretPatch
): Promise<DesktopMcpSecretSummary> =>
  invoke<DesktopMcpSecretSummary>('mcp_set_secrets', {
    serverId,
    patch: {
      setEnv: patch.setEnv ?? {},
      removeEnv: patch.removeEnv ?? [],
      setHeaders: patch.setHeaders ?? {},
      removeHeaders: patch.removeHeaders ?? [],
      clearOauth: patch.clearOauth ?? false,
    },
  })

export const mcpClearSecrets = (serverId: string): Promise<void> =>
  invoke<null>('mcp_clear_secrets', { serverId }).then(() => undefined)

export const mcpOAuthStart = (params: {
  readonly serverId: string
  readonly serverUrl: string
  readonly resourceMetadataUrl?: string | null
  readonly clientId?: string | null
  readonly scopes?: string | null
  readonly cimdUrl?: string | null
}): Promise<DesktopMcpOAuthStartResult> =>
  invoke<DesktopMcpOAuthStartResult>('mcp_oauth_start', {
    serverId: params.serverId,
    serverUrl: params.serverUrl,
    resourceMetadataUrl: params.resourceMetadataUrl ?? null,
    clientId: params.clientId ?? null,
    scopes: params.scopes ?? null,
    cimdUrl: params.cimdUrl ?? null,
  })

export const mcpOAuthCancel = (serverId: string): Promise<void> =>
  invoke<null>('mcp_oauth_cancel', { serverId }).then(() => undefined)

export const mcpGetDiagnostics = (serverId: string): Promise<DesktopMcpDiagnostics> =>
  invoke<DesktopMcpDiagnostics>('mcp_get_diagnostics', { serverId })

export const mcpStageAppHtml = (html: string, csp: string): Promise<string> =>
  invoke<string>('mcp_stage_app_html', { html, csp })

export const onMcpProgress = (handler: (payload: DesktopMcpProgressPayload) => void) =>
  listenEvent<DesktopMcpProgressPayload>('mcp://progress', handler)

export const onMcpListChanged = (handler: (payload: DesktopMcpListChangedPayload) => void) =>
  listenEvent<DesktopMcpListChangedPayload>('mcp://list-changed', handler)

export const onMcpLegacyElicitation = (
  handler: (payload: DesktopMcpLegacyElicitationPayload) => void
) => listenEvent<DesktopMcpLegacyElicitationPayload>('mcp://legacy-elicitation', handler)

export const desktopMcpHost = {
  connect: mcpConnect,
  disconnect: mcpDisconnect,
  listPrimitives: mcpListPrimitives,
  callTool: mcpCallTool,
  cancelRequest: mcpCancelRequest,
  readResource: mcpReadResource,
  getPrompt: mcpGetPrompt,
  complete: mcpComplete,
  taskAction: mcpTaskAction,
  respondLegacyElicitation: mcpRespondLegacyElicitation,
  setSecrets: mcpSetSecrets,
  clearSecrets: mcpClearSecrets,
  startOAuth: mcpOAuthStart,
  cancelOAuth: mcpOAuthCancel,
  getDiagnostics: mcpGetDiagnostics,
  stageAppHtml: mcpStageAppHtml,
  onProgress: onMcpProgress,
  onListChanged: onMcpListChanged,
  onLegacyElicitation: onMcpLegacyElicitation,
}
