/**
 * Thin factory composition root for the Sealed Slice Architecture (Profile 1).
 *
 * Zero module-level slice instances, zero `lateBindings`, zero domain logic: every runtime
 * owns its own Spine `EventLog`, stores, capability registry, slices, and clean `dispose()`.
 */
import { createDeepSeekProvider, type ModelProvider } from '@deepseek-chat/lib-agent'
import {
  createToolRegistry,
  type CompositionPromptNote,
  type ToolCapability,
} from '@deepseek-chat/lib-tools'
import {
  IconSearchOutline14,
  copyText,
  createContextMenuCoordinator,
  createNoticeBus,
  createOverlayCoordinator,
  type EditActionHandler,
} from '@deepseek-chat/lib-ui'
import { createAccountSlice, type AccountSlice } from '@deepseek-chat/slice-account'
import { createAskUserSlice, type AskUserSlice } from '@deepseek-chat/slice-ask-user'
import {
  createBrowserSlice,
  type BrowserHost,
  type BrowserSlice,
} from '@deepseek-chat/slice-browser'
import {
  createConversationsSlice,
  type ChatFile,
  type ConversationsSlice,
  type SessionStore,
  type SettingsSection,
  type StreamTrace,
} from '@deepseek-chat/slice-conversations'
import { createDeepResearchSlice, type DeepResearchSlice } from '@deepseek-chat/slice-deep-research'
import {
  createHistoryBackupSlice,
  type HistoryBackupSlice,
} from '@deepseek-chat/slice-history-backup'
import { createMcpSlice, type McpHost, type McpSlice } from '@deepseek-chat/slice-mcp'
import { createPreferencesSlice, type PreferencesSlice } from '@deepseek-chat/slice-preferences'
import {
  createProvidersSlice,
  type ProviderSecretStore,
  type ProvidersSlice,
} from '@deepseek-chat/slice-providers'
import {
  createPythonSlice,
  type NativePythonHost,
  type PythonSlice,
} from '@deepseek-chat/slice-python'
import { createSubagentsSlice, type SubagentsSlice } from '@deepseek-chat/slice-subagents'
import { createVoiceSlice, type VoiceSlice } from '@deepseek-chat/slice-voice'
import {
  createWebResearchSlice,
  type LocalScraper,
  type WebResearchSlice,
} from '@deepseek-chat/slice-web-research'
import {
  createWorkspaceFilesSlice,
  type PreviewHost,
  type WorkspaceFilesSlice,
} from '@deepseek-chat/slice-workspace-files'
import { createLocaleStore, type LocaleStore } from '@deepseek-chat/spine/i18n'
import type { BlobStore, HttpFetch, KeyValueStore, SecretSlot } from '@deepseek-chat/spine/ports'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { createElement, type ComponentType } from 'react'
import { create } from 'zustand'
import { createSiderLayoutController, type SiderLayoutController } from './layout.js'
import type { DesktopMenuAction } from './platform/desktop.js'
import { createRightPanelController, type RightPanelController } from './rightPanel/state.js'
import { createId } from './utils/id.js'
import { workspaceViews } from './workspaceViews.js'

const PYODIDE_VERSION = '314.0.8'

export type AppSettingsSection = SettingsSection | 'mcp'

export type EnabledSlices = {
  readonly preferences?: boolean
  readonly providers?: boolean
  readonly voice?: boolean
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
  readonly browserHost?: BrowserHost | null
  readonly previewHost?: PreviewHost | null
  readonly mcpHost?: McpHost | null
  readonly pythonNative?: NativePythonHost | null
  readonly localScrape?: LocalScraper | null
  readonly accountSecret?: SecretSlot | null
  readonly firecrawlSecret?: SecretSlot | null
  readonly providerSecrets?: ProviderSecretStore | null
  readonly openExternal?: (url: string) => Promise<void>
  readonly editAction?: EditActionHandler | null
  readonly openSettingsWindow?: (section?: AppSettingsSection) => Promise<void>
  readonly onMenuAction?: (handler: (action: DesktopMenuAction) => void) => () => void
}

export type AppRuntimeConfig = {
  readonly store: KeyValueStore
  readonly blobs: BlobStore & { close?: () => void }
  readonly sessions: SessionStore
  readonly fetch?: HttpFetch
  readonly apiOrigin?: string
  /** Optional model provider override (defaults to DeepSeek Messages API over `fetch`/`apiOrigin`). */
  readonly provider?: ModelProvider
  readonly platform?: 'desktop' | 'web'
  readonly locale?: LocaleStore
  readonly browserLanguage?: string
  readonly pyodideIndexURL?: string
  readonly enabledSlices?: EnabledSlices
  readonly extraCapabilities?: readonly ToolCapability[]
  readonly desktop?: DesktopHostAdapters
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
    text: 'Python and Workspace Files: user attachments and the latest version of files created with `present_file` or `edit_file` are mounted read-only under `uploads/` in the Python sandbox. Files saved through `show()` in Python are delivered into the chat and open in the File Preview panel automatically.',
  },
  {
    requires: ['browser', 'workspace-files'],
    audience: 'reply',
    text: 'Local deliverables vs Built-in Browser: never point `browser_navigate` at `file://` or `data:` URLs to preview HTML, Markdown, SVG, or charts you generated. Deliver local documents with `present_file` and update them with `edit_file` so they open in the dedicated File Preview panel.',
  },
  {
    requires: ['subagents', 'workspace-files'],
    audience: 'reply',
    text: 'Subagents and Workspace Files: clean-context subagents can discover and inspect UTF-8 text attachments and workspace artifacts with `list_files` and `read_file`. Name the exact file paths in `task` whenever you know them. For binary PDFs or image attachments, use `context: "fork"` so the subagent sees the conversation attachments directly.',
  },
  {
    requires: ['deep-research', 'ask-user'],
    audience: 'reply',
    text: 'Deep Research scope clarification: before fanning out on a Deep Research investigation, use `ask_user` only when the prompt has genuine scope ambiguity (such as unclear audience, timeframe, or evaluation criteria). Skip `ask_user` when the request is already specific.',
  },
  {
    requires: ['deep-research', 'subagents'],
    audience: 'reply',
    text: 'Deep Research delegation: when running a Deep Research investigation, spawn 3 to 5 concurrent `subagent` runs with `profile: "research"` (1 to 2 for narrow topics), giving each a concise `title`, distinct `boundaries`, and an 8 to 12 call budget (`effort: "standard"` or `"thorough"`). Collect findings incrementally with `wait({ until: "any" })`, cancel a stalled straggler with `stop_subagent` once the other tracks finish, and spawn one clean-context verification `subagent` (`profile: "general"`) on high-stakes or data-heavy reports to audit key numbers and contradictions.',
  },
  {
    requires: ['deep-research', 'workspace-files'],
    audience: 'reply',
    text: 'Deep Research report delivery: when completing a Deep Research investigation, deliver the complete standalone report with `present_file` (opening with a 2-sentence top-line summary, using clickable Markdown links `[Source](url)`, and ending with a brief Unresolved section for conflicting or missing data). Keep the chat reply to a concise executive takeaway (citing top sources with `[ref:N]` so the Sources panel populates) plus a pointer to the report in File Preview.',
  },
  {
    requires: ['deep-research', 'browser'],
    audience: 'reply',
    text: 'Deep Research with the Built-in Browser: during a Deep Research investigation, if one research sub-question requires an interactive, login-gated, or live-rendered page that headless `web_scrape` cannot read, investigate that specific thread directly with the Built-in Browser from the lead while parallel subagents cover public sources.',
  },
  {
    requires: ['mcp', 'workspace-files'],
    audience: 'reply',
    text: "Workspace Files vs External MCP Tools: `present_file`, `edit_file`, `read_file`, and `list_files` operate only on the chat app's local preview store (rendered in the File Preview side panel and saved inside this conversation). External `mcp__*` tools operate on whatever real files, repositories, or services the user's MCP servers expose. Never assume a file written through an MCP server appears in `list_files`, or that `present_file` writes to disk.",
  },
  {
    requires: ['mcp', 'python'],
    audience: 'reply',
    text: "Python Sandbox vs External MCP Tools: the built-in `python` tool runs in an isolated per-session scratch sandbox with no host filesystem or shell access, whereas local MCP servers run directly on the user's machine or external services. Files created or inspected through `mcp__*` tools are not mounted inside Python's sandbox (and vice versa), so keep work on host files in the MCP server's tools and reserve `python` for isolated computation, plotting, or analyzing uploaded chat files.",
  },
  {
    requires: ['mcp', 'subagents'],
    audience: 'reply',
    text: 'Subagents and External MCP Tools: child subagents only inherit MCP tools that declare `readOnlyHint: true` (and only when their server is not set to `Ask every time`), because background workers cannot open approval prompts in the composer dock. Pass exact read-only `mcp__*` tool names in `tools: [...]` when you want a subagent to call them immediately without a search round, or omit `tools` so the child can discover read-only deferred tools via `tool_search`. Run any mutating, shell, or unannotated `mcp__*` tools directly from the lead.',
  },
]

const defaultPyodideUrl = () => {
  if (
    typeof __PYODIDE_LOCAL__ === 'boolean' &&
    __PYODIDE_LOCAL__ &&
    typeof document !== 'undefined'
  ) {
    return new URL('pyodide/', document.baseURI).href
  }
  return `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`
}

const defaultApiOrigin = () =>
  typeof __API_ORIGIN__ === 'string' ? __API_ORIGIN__ : 'https://api.deepseek.com'

export const createAppRuntime = (config: AppRuntimeConfig) => {
  const enabled: Required<EnabledSlices> = {
    preferences: config.enabledSlices?.preferences ?? true,
    providers: config.enabledSlices?.providers ?? true,
    voice: config.enabledSlices?.voice ?? true,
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

  const { store, blobs, sessions } = config
  const httpFetch: HttpFetch = config.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const apiOrigin = config.apiOrigin ?? defaultApiOrigin()
  const platform = config.platform ?? 'web'
  const desktop = config.desktop ?? {}
  const saveFile = config.saveFile ?? (async () => {})
  const copy = config.copyText ?? copyText
  const openExternal =
    desktop.openExternal ??
    (async (url: string) => {
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    })

  // ---------- Spine + app-shell controllers ----------
  const log = new EventLog()
  const locale: LocaleStore = config.locale ?? createLocaleStore()
  const notices = createNoticeBus()
  const overlays = createOverlayCoordinator()
  const contextMenu = createContextMenuCoordinator()
  const rightPanel: RightPanelController = createRightPanelController(store, log)

  const useSettingsDialog = create<{ open: boolean; section: AppSettingsSection }>(() => ({
    open: false,
    section: 'general',
  }))
  const usesNativeSettingsWindow = Boolean(desktop.openSettingsWindow)
  const openSettings = (section: AppSettingsSection = 'general') => {
    if (desktop.openSettingsWindow) {
      void desktop.openSettingsWindow(section).catch(() => undefined)
      return
    }
    useSettingsDialog.setState({ open: true, section })
  }
  const closeSettings = () => useSettingsDialog.setState({ open: false })
  const openSettingsFromShortcut = () => {
    if (desktop.openSettingsWindow) {
      void desktop.openSettingsWindow().catch(() => undefined)
      return
    }
    if (!useSettingsDialog.getState().open) {
      openSettings('general')
    }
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

  const account: AccountSlice = createAccountSlice({
    store,
    secret: desktop.accountSecret ?? null,
    fetch: httpFetch,
    apiOrigin,
  })

  const providers: ProvidersSlice | null =
    enabled.providers !== false
      ? createProvidersSlice({
          store,
          fetch: httpFetch,
          secrets: desktop.providerSecrets ?? null,
          isDeepSeekConfigured: () => Boolean(account.getApiKey()?.trim()),
          openExternal,
        })
      : null

  const primaryProvider: ModelProvider =
    config.provider ??
    createDeepSeekProvider({
      fetch: httpFetch,
      apiOrigin,
      getApiKey: () => account.getApiKey(),
    })

  const provider: ModelProvider =
    config.provider ?? (providers ? providers.createRouter(primaryProvider) : primaryProvider)

  const voice: VoiceSlice | null = enabled.voice
    ? createVoiceSlice({
        log,
        fetch: httpFetch,
        apiOrigin,
        apiKey: () => account.getApiKey(),
        store,
        notify: notices,
      })
    : null

  const webResearch: WebResearchSlice | null = enabled.webResearch
    ? createWebResearchSlice({
        fetch: httpFetch,
        store,
        secret: desktop.firecrawlSecret ?? null,
        localScrape: desktop.localScrape ?? null,
      })
    : null

  const deepResearch: DeepResearchSlice | null = enabled.deepResearch
    ? createDeepResearchSlice({ store })
    : null

  const python: PythonSlice | null = enabled.python
    ? createPythonSlice({
        log,
        native: desktop.pythonNative ?? null,
        pyodideIndexURL: config.pyodideIndexURL ?? defaultPyodideUrl(),
        store,
        blobs,
        notify: notices,
        newId: createId,
      })
    : null

  const workspaceFiles: WorkspaceFilesSlice | null = enabled.workspaceFiles
    ? createWorkspaceFilesSlice({
        log,
        panel: rightPanel.createSlot('preview'),
        host: desktop.previewHost ?? null,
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
        host: desktop.browserHost ?? null,
        panel: rightPanel.createSlot('browser'),
        store,
        openExternal,
        notify: notices,
        newId: createId,
      })
    : null

  const askUser: AskUserSlice | null = enabled.askUser ? createAskUserSlice({ log }) : null

  const mcp: McpSlice | null = enabled.mcp
    ? createMcpSlice({
        log,
        host: desktop.mcpHost ?? null,
        fetch: httpFetch,
        store,
        blobs,
        panel: rightPanel.createSlot('mcp-app'),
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

  const conversations: ConversationsSlice = createConversationsSlice({
    log,
    locale,
    provider,
    store,
    blobs,
    sessions,
    tools: toolRegistry,
    activityPanel: rightPanel.createSlot('activity'),
    platform,
    getLocationLabel: (locale) => preferences?.getLocationLabel(locale) ?? '',
    getCustomInstructions: () => preferences?.getEffectiveCustomInstructions() ?? '',
    onStreamTrace: config.onStreamTrace,
    autoTitle: config.autoTitle,
    notify: notices,
    newId: createId,
    ui: {
      voice: voice
        ? {
            useVoiceInput: voice.useVoiceInput,
            VoiceButton: voice.VoiceButton,
            Spectrum: voice.Spectrum,
            ReadAloudButton: voice.ReadAloudButton,
          }
        : null,
      headerActions,
      composerDock: ComposerDock,
      useHasComposerDock,
      composerModelChooser: providers
        ? {
            isAvailable: providers.hasModelChoice,
            subscribe: providers.subscribe,
            List: providers.ModelList,
          }
        : undefined,
      composerActions: mcp?.composerActions,
      composerSwitches: preferences ? [preferences.customInstructionsSwitch] : undefined,
      slashCommands: mcp?.slashCommands,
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
      useNeedsApiKey: () => {
        if (config.provider) {
          return !config.provider.isConfigured()
        }
        const state = account.useState()
        const providersState = providers?.useState()
        if (providersState?.enabled && provider.isConfigured()) {
          return false
        }
        return state.status === 'ready' && !state.apiKey
      },
      openSettings,
      openInApp: browser?.available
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
          describeReplyNotice: conversations.describeReplyNotice,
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
        serializeToolBlock: toolRegistry.serializeForArchive,
        notify: notices,
        saveFile,
      })
    : null

  const hydrate = async (): Promise<void> => {
    await Promise.all([
      account.hydrate(),
      providers?.hydrate() ?? Promise.resolve(),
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
    deepResearch?.dispose()
    webResearch?.dispose()
    voice?.dispose()
    providers?.dispose()
    account.dispose()
    preferences?.dispose()
    rightPanel.dispose()
  }

  return {
    platform,
    enabled,
    syncDocumentTheme: config.syncDocumentTheme ?? false,
    usesNativeSettingsWindow,
    onMenuAction: desktop.onMenuAction ?? null,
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
    settingsDialog: {
      useStore: useSettingsDialog,
      open: openSettings,
      close: closeSettings,
      openFromShortcut: openSettingsFromShortcut,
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
      account,
      providers,
      voice,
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
