/**
 * Thin factory composition root for the Sealed Slice Architecture (Profile 1).
 *
 * Zero module-level slice instances, zero `lateBindings`, zero domain logic: every runtime
 * owns its own Spine `EventLog`, stores, capability registry, slices, and clean `dispose()`.
 */
import type { ModelProvider } from '@simple-syrup/lib-agent'
import {
  createToolRegistry,
  type CompositionPromptNote,
  type ToolCapability,
} from '@simple-syrup/lib-tools'
import {
  IconSearchOutline14,
  copyText,
  createContextMenuCoordinator,
  createNoticeBus,
  createOverlayCoordinator,
  type EditActionHandler,
} from '@simple-syrup/lib-ui'
import { createAskUserSlice, type AskUserSlice } from '@simple-syrup/slice-ask-user'
import {
  createBrowserSlice,
  type BrowserHost,
  type BrowserSlice,
} from '@simple-syrup/slice-browser'
import {
  createConversationsSlice,
  type ChatFile,
  type ConversationsSlice,
  type NativeFileDropPort,
  type SessionStore,
  type SettingsSection,
  type StreamTrace,
} from '@simple-syrup/slice-conversations'
import { createDeepResearchSlice, type DeepResearchSlice } from '@simple-syrup/slice-deep-research'
import {
  createHistoryBackupSlice,
  type HistoryBackupSlice,
} from '@simple-syrup/slice-history-backup'
import { createMcpSlice, type McpHost, type McpSlice } from '@simple-syrup/slice-mcp'
import { createPreferencesSlice, type PreferencesSlice } from '@simple-syrup/slice-preferences'
import { createProjectsSlice, type ProjectsSlice } from '@simple-syrup/slice-projects'
import {
  createProvidersSlice,
  type ProviderSecretStore,
  type ProvidersSlice,
  type SetupHost,
} from '@simple-syrup/slice-providers'
import {
  createPythonSlice,
  type NativePythonHost,
  type PythonSlice,
} from '@simple-syrup/slice-python'
import { createSubagentsSlice, type SubagentsSlice } from '@simple-syrup/slice-subagents'
import {
  createWebResearchSlice,
  type LocalScraper,
  type WebResearchSlice,
} from '@simple-syrup/slice-web-research'
import {
  createWorkspaceFilesSlice,
  type PreviewHost,
  type SessionWorkspaceHost,
  type WorkspaceFilesSlice,
} from '@simple-syrup/slice-workspace-files'
import { createLocaleStore, type LocaleStore } from '@simple-syrup/spine/i18n'
import type { BlobStore, HttpFetch, KeyValueStore, SecretSlot } from '@simple-syrup/spine/ports'
import { EventLog } from '@simple-syrup/spine/runtime'
import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import { createSiderLayoutController, type SiderLayoutController } from './layout.js'
import type { DesktopMenuAction } from './platform/desktop.js'
import { createRightPanelController, type RightPanelController } from './rightPanel/state.js'
import { createId } from './utils/id.js'
import { workspaceViews } from './workspaceViews.js'

export type AppSettingsSection = SettingsSection

export type EnabledSlices = {
  readonly preferences?: boolean
  readonly projects?: boolean
  readonly webResearch?: boolean
  readonly deepResearch?: boolean
  readonly python?: boolean
  readonly workspaceFiles?: boolean
  readonly browser?: boolean
  readonly askUser?: boolean
  readonly mcp?: boolean
  readonly subagents?: boolean
  readonly historyBackup?: boolean
}

export type DesktopHostAdapters = {
  readonly browserHost: BrowserHost
  readonly previewHost: PreviewHost
  readonly sessionWorkspace?: SessionWorkspaceHost
  readonly mcpHost: McpHost
  readonly pythonNative: NativePythonHost
  readonly localScrape: LocalScraper
  readonly firecrawlSecret: SecretSlot
  readonly providerSecrets: ProviderSecretStore
  /** What first run can offer beyond pasting a key: OpenRouter sign-in, keys in the environment. */
  readonly providerSetup?: SetupHost
  readonly openExternal: (url: string) => Promise<void>
  readonly editAction?: EditActionHandler | null
  readonly onMenuAction?: (handler: (action: DesktopMenuAction) => void) => () => void
  readonly fileDrop?: Omit<NativeFileDropPort, 'handlesFolderDrop'>
}

export type AppRuntimeConfig = {
  readonly store: KeyValueStore
  readonly blobs: BlobStore & { close?: () => void }
  readonly sessions: SessionStore
  readonly fetch?: HttpFetch
  /** Optional model provider override for tests (defaults to `providers.createRouter()`). */
  readonly provider?: ModelProvider
  readonly locale?: LocaleStore
  readonly browserLanguage?: string
  readonly enabledSlices?: EnabledSlices
  readonly extraCapabilities?: readonly ToolCapability[]
  readonly desktop: DesktopHostAdapters
  readonly saveFile?: (name: string, blob: Blob) => Promise<void>
  readonly copyText?: (text: string) => Promise<boolean>
  readonly onStreamTrace?: (trace: StreamTrace) => void
  readonly autoTitle?: boolean
  readonly syncDocumentTheme?: boolean
}

export const IMPLIED_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {}

/**
 * Static cross-capability prompt guidance emitted only when all required capabilities are active
 * in the same turn. Keeps standalone slice instructions free of sibling references while staying
 * static for KV-cache reuse.
 */
export const COMPOSITION_PROMPT_NOTES: readonly CompositionPromptNote[] = [
  {
    requires: ['web-research', 'browser'],
    audience: 'reply',
    text: 'Choosing between Web Search and the Built-in Browser: reach for `web_search` and `web_scrape` first when you only need current facts, articles, docs, or clean Markdown from public URLs. Switch to the Built-in Browser when you need interactive page manipulation (clicking, typing, signing in, bypassing client-side loading states) or visual inspection of a live site.',
  },
  {
    requires: ['web-research', 'workspace-files'],
    audience: 'reply',
    text: 'Citations in delivered files: `[ref:N]` citation badges render only inside chat replies. Inside files created with `present_file` or `edit_file`, write standalone Markdown links like `[Source Name](https://...)` rather than `[ref:N]` so the exported document stands on its own.',
  },
  {
    requires: ['python', 'workspace-files'],
    audience: 'reply',
    text: 'Python and Workspace Files: both share this chat’s per-session `outputs/` directory (`outputs_dir()` in Python, plus an `outputs/` symlink when Sandbox is on), while user attachments are mounted read-only under `uploads_dir()`. Python can save charts, CSVs, JSON, or images directly into `outputs/`, HTML files in `outputs/` can reference them by relative path (such as `<img src="chart.png">`), and you can visually inspect them with `preview_screenshot` before calling `present_file` (or call Python’s `present_file()` directly).',
  },
  {
    requires: ['browser', 'workspace-files'],
    audience: 'reply',
    text: 'Local deliverables vs Built-in Browser: never point `browser_navigate` at `file://` or `data:` URLs to preview HTML, Markdown, SVG, or charts you generated. Write drafts into `outputs/`, inspect them visually with `preview_screenshot`, and deliver finished local documents with `present_file` so they open in the dedicated File Preview panel.',
  },
  {
    requires: ['subagents', 'workspace-files'],
    audience: 'reply',
    text: 'Subagents and Workspace Files: clean-context subagents have read-only access to `outputs/` and attachments via `list_files`, `read_file`, and `preview_screenshot`. Name the exact file paths in `task` whenever you know them. For binary PDFs or image attachments when spawning a subagent, either let the subagent call `preview_screenshot` or use `context: "fork"` so it sees the conversation attachments directly.',
  },
  {
    requires: ['deep-research', 'ask-user'],
    audience: 'reply',
    text: 'Research scope clarification: before fanning out on a multi-source `research` investigation, use `ask_user` only when the prompt has genuine scope ambiguity (such as unclear audience, timeframe, or evaluation criteria). Skip `ask_user` when the request is already specific.',
  },
  {
    requires: ['deep-research', 'subagents'],
    audience: 'reply',
    text: 'Research delegation: when a question warrants a multi-source investigation, spawn 3 to 5 concurrent `subagent` runs with `profile: "research"` (1 to 2 for narrow topics), giving each a concise `title`, distinct `boundaries`, and an 8 to 12 call budget (`effort: "standard"` or `"thorough"`). Collect findings incrementally with `wait({ until: "any" })`, cancel a stalled straggler with `stop_subagent` once the other tracks finish, and spawn one clean-context verification `subagent` (`profile: "general"`) on high-stakes or data-heavy reports to audit key numbers and contradictions.',
  },
  {
    requires: ['deep-research', 'workspace-files'],
    audience: 'reply',
    text: 'Research report delivery: when completing a multi-source `research` investigation, deliver the complete standalone report with `present_file` (opening with a 2-sentence top-line summary, using clickable Markdown links `[Source](url)`, and ending with a brief Unresolved section for conflicting or missing data). Keep the chat reply to a concise executive takeaway (citing top sources with `[ref:N]` so the Sources panel populates) plus a pointer to the report in File Preview.',
  },
  {
    requires: ['deep-research', 'browser'],
    audience: 'reply',
    text: 'Research with the Built-in Browser: during a multi-source `research` investigation, if one sub-question requires an interactive, login-gated, or live-rendered page that headless `web_scrape` cannot read, investigate that specific thread directly with the Built-in Browser from the lead while parallel `research` subagents cover public sources.',
  },
  {
    requires: ['mcp', 'workspace-files'],
    audience: 'reply',
    text: "Workspace Files vs External MCP Tools: `write_file`, `edit_file`, `read_file`, `list_files`, `preview_screenshot`, and `present_file` operate on this chat session's private `outputs/` workspace and File Preview panel. External `mcp__*` tools operate on whatever external files, repositories, or services the user's MCP servers expose. Never assume a file written through an MCP server appears in `list_files`, or that `write_file` modifies an external MCP repository.",
  },
  {
    requires: ['mcp', 'python'],
    audience: 'reply',
    text: "Python vs External MCP Tools: when Sandbox is on, `python` runs in an isolated scratch directory with no host filesystem or network access, so keep work on external services or host files in `mcp__*` tools and reserve `python` for isolated computation, plotting, or analyzing uploaded chat files. When Sandbox is off, `python` runs directly on the user's machine and can inspect local files and run local CLI tools alongside `mcp__*` tools.",
  },
  {
    requires: ['mcp', 'subagents'],
    audience: 'reply',
    text: 'Subagents and External MCP Tools: child subagents only inherit MCP tools that declare `readOnlyHint: true` (unless Sandbox is off or the server runs without prompts), because background workers cannot open approval prompts in the composer dock. Pass exact read-only `mcp__*` tool names in `tools: [...]` when you want a subagent to call them immediately without a search round, or omit `tools` so the child can discover eligible deferred tools via `tool_search`. Run any mutating, shell, or unannotated `mcp__*` tools directly from the lead.',
  },
]

export const createAppRuntime = (config: AppRuntimeConfig) => {
  const enabled: Required<EnabledSlices> = {
    preferences: config.enabledSlices?.preferences ?? true,
    projects: config.enabledSlices?.projects ?? true,
    webResearch: config.enabledSlices?.webResearch ?? true,
    deepResearch: config.enabledSlices?.deepResearch ?? true,
    python: config.enabledSlices?.python ?? true,
    workspaceFiles: config.enabledSlices?.workspaceFiles ?? true,
    browser: config.enabledSlices?.browser ?? true,
    askUser: config.enabledSlices?.askUser ?? true,
    mcp: config.enabledSlices?.mcp ?? true,
    subagents: config.enabledSlices?.subagents ?? true,
    historyBackup: config.enabledSlices?.historyBackup ?? true,
  }

  const { store, blobs, sessions, desktop } = config
  const httpFetch: HttpFetch = config.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const saveFile = config.saveFile ?? (async () => {})
  const copy = config.copyText ?? copyText
  const openExternal = desktop.openExternal

  // ---------- Spine + app-shell controllers ----------
  const log = new EventLog()
  const locale: LocaleStore = config.locale ?? createLocaleStore()
  const notices = createNoticeBus()
  const overlays = createOverlayCoordinator()
  const contextMenu = createContextMenuCoordinator()
  const rightPanel: RightPanelController = createRightPanelController(store, log)

  let settingsState: { readonly open: boolean; readonly section: AppSettingsSection } = {
    open: false,
    section: 'general',
  }
  const settingsListeners = new Set<() => void>()
  const emitSettings = () => {
    for (const listener of settingsListeners) {
      listener()
    }
  }
  const subscribeSettings = (listener: () => void) => {
    settingsListeners.add(listener)
    return () => {
      settingsListeners.delete(listener)
    }
  }
  const getSettingsState = () => settingsState
  const useSettingsStore = <T>(selector: (state: typeof settingsState) => T): T =>
    useSyncExternalStore(
      subscribeSettings,
      () => selector(settingsState),
      () => selector(settingsState)
    )
  const openSettings = (section: AppSettingsSection = 'general') => {
    settingsState = { open: true, section }
    emitSettings()
  }
  const openSettingsFromShortcut = () => {
    settingsState = { open: true, section: settingsState.section }
    emitSettings()
  }
  const closeSettings = () => {
    if (!settingsState.open) {
      return
    }
    settingsState = { ...settingsState, open: false }
    emitSettings()
  }

  let releaseUiOverlay: (() => void) | null = null
  const unsubOverlays = overlays.subscribe((open) => {
    if (open) {
      if (!releaseUiOverlay) {
        releaseUiOverlay = rightPanel.acquireOverlayLock()
      }
    } else {
      releaseUiOverlay?.()
      releaseUiOverlay = null
    }
  })

  // ---------- Core + optional slices ----------
  const preferences: PreferencesSlice | null = enabled.preferences
    ? createPreferencesSlice({
        store,
        locale,
        browserLanguage:
          config.browserLanguage ??
          (typeof navigator === 'undefined' ? 'en-US' : navigator.language),
      })
    : null

  const providers: ProvidersSlice = createProvidersSlice({
    store,
    fetch: httpFetch,
    secrets: desktop.providerSecrets,
    openExternal,
    setupHost: desktop.providerSetup,
  })

  const provider: ModelProvider = config.provider ?? providers.createRouter()

  const sandboxPort = preferences
    ? {
        get: () => preferences.getSandboxEnabled(),
        subscribe: preferences.subscribe,
      }
    : undefined

  const webResearch: WebResearchSlice | null = enabled.webResearch
    ? createWebResearchSlice({
        fetch: httpFetch,
        store,
        secret: desktop.firecrawlSecret,
        localScrape: desktop.localScrape,
      })
    : null

  const deepResearch: DeepResearchSlice | null = enabled.deepResearch
    ? createDeepResearchSlice()
    : null

  const projects: ProjectsSlice | null = enabled.projects
    ? createProjectsSlice({
        store,
        pickFolder: desktop.pythonNative.pickFolder,
        newId: createId,
      })
    : null

  const python: PythonSlice | null = enabled.python
    ? createPythonSlice({
        log,
        native: desktop.pythonNative,
        store,
        blobs,
        sandbox: sandboxPort,
        projects: projects
          ? {
              list: projects.list,
              get: projects.get,
              subscribe: projects.subscribe,
            }
          : undefined,
        notify: notices,
        newId: createId,
      })
    : null

  const workspaceHostDirs = python
    ? (sessionId: string): readonly string[] => {
        if (sandboxPort?.get() ?? true) {
          return []
        }
        const ws = python.workspace(sessionId)
        if (ws.kind === 'project') {
          return ws.dirs
        }
        return ws.dir ? [ws.dir] : []
      }
    : undefined

  const workspaceFiles: WorkspaceFilesSlice | null = enabled.workspaceFiles
    ? createWorkspaceFilesSlice({
        log,
        panel: rightPanel.createSlot('preview'),
        host: desktop.previewHost,
        workspace: desktop.sessionWorkspace,
        getHostDirs: workspaceHostDirs,
        blobs,
        saveFile,
        copyText: copy,
        views: workspaceViews,
        notify: notices,
        newId: createId,
      })
    : null

  const browser: BrowserSlice | null = enabled.browser
    ? createBrowserSlice({
        log,
        host: desktop.browserHost,
        panel: rightPanel.createSlot('browser'),
        store,
        sandbox: sandboxPort,
        openExternal,
        notify: notices,
        newId: createId,
      })
    : null

  const askUser: AskUserSlice | null = enabled.askUser ? createAskUserSlice({ log }) : null

  const mcpRootsPort = python
    ? {
        getRoots: (sessionId: string | null) => {
          if (sandboxPort?.get() ?? true) {
            return []
          }
          const ws = python.workspace(sessionId)
          if (ws.kind === 'project') {
            return ws.dirs.map((dir) => ({
              path: dir,
              ...(ws.dirs.length === 1 ? { name: ws.projectName } : {}),
            }))
          }
          return [{ path: ws.dir || '~' }]
        },
        subscribe: (listener: () => void) => {
          const unsubWs = python.subscribeWorkspace(listener)
          const unsubSb = sandboxPort?.subscribe(listener) ?? (() => {})
          return () => {
            unsubWs()
            unsubSb()
          }
        },
      }
    : undefined

  const mcp: McpSlice | null = enabled.mcp
    ? createMcpSlice({
        log,
        host: desktop.mcpHost,
        store,
        blobs,
        panel: rightPanel.createSlot('mcp-app'),
        sandbox: sandboxPort,
        roots: mcpRootsPort,
        openExternal,
        sendFollowUp: (sessionId, text) => {
          conversations.commands.setDraft(sessionId, text)
          return conversations.commands.send(sessionId)
        },
        notify: notices,
        newId: createId,
      })
    : null

  // Non-subagent capabilities form the eager read-only host for child agents (non-recursive by construction).
  const baseCapabilities: ToolCapability[] = [
    ...(workspaceFiles ? [workspaceFiles.capability] : []),
    ...(askUser ? [askUser.capability] : []),
    ...(webResearch ? [webResearch.capability] : []),
    ...(deepResearch ? [deepResearch.capability] : []),
    ...(python ? [python.capability] : []),
    ...(browser ? [browser.capability] : []),
    ...(mcp ? [mcp.capability] : []),
    ...(config.extraCapabilities ?? []),
  ]
  const toolRegistryOptions = { toolSearchIcon: createElement(IconSearchOutline14) }
  const childToolHost = createToolRegistry(
    baseCapabilities,
    COMPOSITION_PROMPT_NOTES,
    IMPLIED_CAPABILITIES,
    toolRegistryOptions
  )
  const subagents: SubagentsSlice | null = enabled.subagents
    ? createSubagentsSlice({
        log,
        provider,
        toolHost: childToolHost,
        store,
        newId: createId,
      })
    : null
  const toolRegistry = subagents
    ? createToolRegistry(
        [...baseCapabilities, subagents.capability],
        COMPOSITION_PROMPT_NOTES,
        IMPLIED_CAPABILITIES,
        toolRegistryOptions
      )
    : childToolHost

  const headerActions: ComponentType<{ readonly sessionId: string }>[] = [
    ...(workspaceFiles ? [workspaceFiles.HeaderToggle] : []),
    ...(browser ? [browser.HeaderToggle] : []),
    ...(mcp ? [mcp.HeaderToggle] : []),
  ]

  const useHasComposerDock =
    askUser || mcp
      ? (sessionId: string) => {
          const hasAsk = askUser ? askUser.useHasPending(sessionId) : false
          const hasMcp = mcp ? mcp.useHasPendingDock(sessionId) : false
          return hasAsk || hasMcp
        }
      : undefined

  const ComposerDock:
    | ComponentType<{ readonly sessionId: string; readonly onStopReply: () => void }>
    | undefined =
    askUser || mcp
      ? ({ sessionId, onStopReply }) => {
          const hasAsk = askUser ? askUser.useHasPending(sessionId) : false
          if (hasAsk && askUser) {
            return createElement(askUser.ComposerDock, { sessionId, onStopReply })
          }
          return mcp ? createElement(mcp.ComposerDock, { sessionId, onStopReply }) : null
        }
      : undefined

  /** True once provider secrets have hydrated and no configured model can answer. */
  const useNeedsModel = (): boolean => {
    const providersState = providers.useState()
    if (config.provider) {
      return !config.provider.isConfigured()
    }
    return providersState.ready && !provider.isConfigured()
  }

  const conversations: ConversationsSlice = createConversationsSlice({
    log,
    locale,
    provider,
    store,
    blobs,
    sessions,
    tools: toolRegistry,
    activityPanel: rightPanel.createSlot('activity'),
    getLocationLabel: (locale) => preferences?.getLocationLabel(locale) ?? '',
    getEnvironmentDetails: python ? python.environmentDetails : undefined,
    getCustomInstructions: () => preferences?.getEffectiveCustomInstructions() ?? '',
    onStreamTrace: config.onStreamTrace,
    autoTitle: config.autoTitle,
    notify: notices,
    newId: createId,
    ui: {
      headerActions,
      composerDock: ComposerDock,
      useHasComposerDock,
      composerModelChooser: {
        isAvailable: providers.hasModelChoice,
        subscribe: providers.subscribe,
        List: providers.ModelList,
      },
      composerActions: mcp?.composerActions,
      composerLeading: python ? [python.WorkingDirPicker] : undefined,
      composerSwitches: preferences ? [preferences.sandboxSwitch] : undefined,
      slashCommands: mcp?.slashCommands,
      fileDrop: desktop.fileDrop
        ? {
            ...desktop.fileDrop,
            handlesFolderDrop: python ? python.acceptsFolderDrop : undefined,
          }
        : undefined,
      openFile: workspaceFiles
        ? (sessionId: string, file: ChatFile) => {
            if (file.kind === 'delivered') {
              workspaceFiles.openDeliveredFile(sessionId, file.file)
            } else {
              workspaceFiles.openUploadFile(sessionId, file.fileId)
            }
          }
        : undefined,
      useIsFileShown: workspaceFiles
        ? (sessionId: string, file: ChatFile) =>
            file.kind === 'delivered'
              ? workspaceFiles.useIsDeliveredFileShown(sessionId, file.file)
              : workspaceFiles.useIsUploadFileShown(sessionId, file.fileId)
        : undefined,
      useNeedsApiKey: useNeedsModel,
      openSettings,
      openInApp: browser
        ? (url: string) => {
            void browser.openUrl(url, { initiator: 'user' })
          }
        : null,
      saveFile,
    },
  })

  const layout: SiderLayoutController = createSiderLayoutController(store, log, conversations)

  const historyBackup: HistoryBackupSlice | null = enabled.historyBackup
    ? createHistoryBackupSlice({
        blobs,
        sessions: {
          snapshotForExport: conversations.snapshotForExport,
          replaceHistory: conversations.replaceSessions,
          useState: conversations.useHistoryState,
        },
        preferences: preferences
          ? {
              snapshotForExport: () => {
                const text = preferences.getCustomInstructions()
                return text ? { text, enabled: preferences.getCustomInstructionsEnabled() } : null
              },
              restoreFromImport: ({ text, enabled }) => {
                preferences.setCustomInstructions(text)
                preferences.setCustomInstructionsEnabled(enabled)
              },
            }
          : undefined,
        notify: notices,
        saveFile,
      })
    : null

  const hydrate = async (): Promise<void> => {
    await Promise.all([
      providers.hydrate(),
      webResearch?.hydrate() ?? Promise.resolve(),
      mcp?.hydrate() ?? Promise.resolve(),
      conversations.commands.init(),
    ])
  }

  let disposed = false
  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    contextMenu.close()
    unsubOverlays()
    releaseUiOverlay?.()
    releaseUiOverlay = null
    layout.dispose()
    historyBackup?.dispose()
    conversations.dispose()
    subagents?.dispose()
    mcp?.dispose()
    askUser?.dispose()
    browser?.dispose()
    workspaceFiles?.dispose()
    python?.dispose()
    projects?.dispose()
    deepResearch?.dispose()
    webResearch?.dispose()
    providers.dispose()
    preferences?.dispose()
    rightPanel.dispose()
  }

  return {
    enabled,
    syncDocumentTheme: config.syncDocumentTheme ?? false,
    onMenuAction: desktop.onMenuAction ?? null,
    useNeedsModel,
    openExternal,
    editAction: desktop.editAction ?? null,
    copyText: copy,
    log,
    locale,
    notices,
    overlays,
    contextMenu,
    blobs,
    provider,
    tools: toolRegistry,
    rightPanel,
    layout: {
      useStore: layout.useStore,
      getState: layout.getState,
      getSiderWidth: layout.getSiderWidth,
      setSiderCollapsed: layout.setSiderCollapsed,
      setSiderWidth: layout.setSiderWidth,
      setSiderResizing: layout.setSiderResizing,
    },
    settings: {
      useStore: useSettingsStore,
      getState: getSettingsState,
      open: openSettings,
      openFromShortcut: openSettingsFromShortcut,
      close: closeSettings,
      ensureApiKey: () => {
        if (provider.isConfigured()) {
          return true
        }
        openSettings('apiKey')
        return false
      },
    },
    slices: {
      preferences,
      projects,
      providers,
      webResearch,
      deepResearch,
      python,
      workspaceFiles,
      browser,
      askUser,
      mcp,
      subagents,
      conversations,
      historyBackup,
    },
    hydrate,
    dispose,
  }
}

export type AppRuntime = ReturnType<typeof createAppRuntime>
