import type { BrowserHost } from '@simple-syrup/slice-browser'
import type { Session, SessionStore, SessionSummary } from '@simple-syrup/slice-conversations'
import type { McpHost } from '@simple-syrup/slice-mcp'
import type { ProviderSecretStore } from '@simple-syrup/slice-providers'
import type { NativePythonHost } from '@simple-syrup/slice-python'
import type { LocalScraper } from '@simple-syrup/slice-web-research'
import type { PreviewHost } from '@simple-syrup/slice-workspace-files'
import { memoryBlobStore, memorySecretSlot, memoryStore } from '@simple-syrup/test-support'
import { createAppRuntime, type AppRuntimeConfig, type DesktopHostAdapters } from '../runtime.js'

const collectSessionFileIds = (session: Session): string[] => {
  const ids = new Set<string>()
  for (const message of session.messages) {
    if (message.role === 'user') {
      for (const file of message.files) {
        ids.add(file.id)
      }
      continue
    }
    for (const block of message.blocks) {
      if (block.type === 'tool_result' && block.files) {
        for (const file of block.files) {
          ids.add(file.id)
        }
      }
    }
  }
  return [...ids]
}

type StoredSummary = SessionSummary & { readonly fileIds: readonly string[] }

const storedSummary = (session: Session): StoredSummary => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  ...(session.pinned && !session.archived ? { pinned: true } : {}),
  ...(session.archived ? { archived: true } : {}),
  ...(session.archived && session.archivedAt !== undefined
    ? { archivedAt: session.archivedAt }
    : {}),
  fileIds: collectSessionFileIds(session),
})

const toSummary = ({
  id,
  title,
  createdAt,
  updatedAt,
  pinned,
  archived,
  archivedAt,
}: StoredSummary): SessionSummary => ({
  id,
  title,
  createdAt,
  updatedAt,
  ...(pinned && !archived ? { pinned: true } : {}),
  ...(archived ? { archived: true } : {}),
  ...(archived && archivedAt !== undefined ? { archivedAt } : {}),
})

/** Hermetic in-memory SessionStore for app-shell tests. */
export const memorySessionStore = (initial: readonly Session[] = []): SessionStore => {
  const sessions = new Map<string, Session>()
  const summaries = new Map<string, StoredSummary>()
  for (const session of initial) {
    const copy = structuredClone(session)
    sessions.set(copy.id, copy)
    summaries.set(copy.id, storedSummary(copy))
  }

  return {
    loadSummaries: async () => [...summaries.values()].map(toSummary),
    loadSession: async (id) => {
      const found = sessions.get(id)
      return found ? structuredClone(found) : undefined
    },
    saveSession: async (session) => {
      const copy = structuredClone(session)
      sessions.set(copy.id, copy)
      summaries.set(copy.id, storedSummary(copy))
    },
    renameSession: async (id, title, titleLocked) => {
      const existing = sessions.get(id)
      if (!existing) {
        return
      }
      const next: Session = {
        ...existing,
        title,
        ...(titleLocked !== undefined ? { titleLocked } : {}),
      }
      sessions.set(id, next)
      summaries.set(id, storedSummary(next))
    },
    archiveSession: async (id, archived, options) => {
      const existing = sessions.get(id)
      if (!existing) {
        return
      }
      const next: Session = { ...existing }
      if (archived) {
        next.archived = true
        next.archivedAt = options?.archivedAt ?? Date.now()
        delete next.pinned
      } else {
        delete next.archived
        delete next.archivedAt
        if (options?.pinned) {
          next.pinned = true
        }
      }
      sessions.set(id, next)
      summaries.set(id, storedSummary(next))
    },
    archiveAllActive: async (archivedAt) => {
      for (const [id, existing] of sessions) {
        if (existing.archived) {
          continue
        }
        const next: Session = { ...existing, archived: true, archivedAt }
        delete next.pinned
        sessions.set(id, next)
        summaries.set(id, storedSummary(next))
      }
    },
    unarchiveAllArchived: async () => {
      for (const [id, existing] of sessions) {
        if (!existing.archived) {
          continue
        }
        const next: Session = { ...existing }
        delete next.archived
        delete next.archivedAt
        sessions.set(id, next)
        summaries.set(id, storedSummary(next))
      }
    },
    deleteSession: async (id) => {
      const summary = summaries.get(id)
      sessions.delete(id)
      summaries.delete(id)
      const remaining = new Set<string>()
      for (const item of summaries.values()) {
        for (const fileId of item.fileIds) {
          remaining.add(fileId)
        }
      }
      return (summary?.fileIds ?? []).filter((fileId) => !remaining.has(fileId))
    },
    replaceAll: async (nextSessions) => {
      sessions.clear()
      summaries.clear()
      const list: SessionSummary[] = []
      for (const session of nextSessions) {
        const copy = structuredClone(session)
        const summary = storedSummary(copy)
        sessions.set(copy.id, copy)
        summaries.set(copy.id, summary)
        list.push(toSummary(summary))
      }
      return list
    },
  }
}

export const memoryProviderSecrets = (initial?: Record<string, string>): ProviderSecretStore => {
  const map = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    get: async (id) => map.get(id) ?? null,
    set: async (id, key) => {
      if (key?.trim()) {
        map.set(id, key.trim())
      } else {
        map.delete(id)
      }
    },
    listIds: async () => [...map.keys()].sort(),
  }
}

const stubBrowserHost = (): BrowserHost => ({
  setOptions: async () => undefined,
  createTab: async () => undefined,
  closeTab: async () => undefined,
  setActiveTab: async () => undefined,
  setBounds: async () => undefined,
  setZoom: async (_tabId, zoom) => zoom,
  setVisible: async () => undefined,
  navigate: async (_tabId, url) => url,
  history: async () => undefined,
  getState: async () => ({ url: 'about:blank', canGoBack: false, canGoForward: false }),
  evalJs: async () => 'null',
  takeSnapshot: async () => ({ dataUrl: 'data:image/png;base64,', width: 1, height: 1 }),
  clearData: async () => undefined,
  openDevtools: async () => undefined,
  onState: () => () => undefined,
  onNewTabRequested: () => () => undefined,
  onNavigationBlocked: () => () => undefined,
  onDownloadBlocked: () => () => undefined,
})

const stubPreviewHost = (): PreviewHost => ({
  setContent: async () => undefined,
  setBounds: async () => undefined,
  setVisible: async () => undefined,
  reload: async () => undefined,
  takeSnapshot: async () => ({ dataUrl: 'data:image/png;base64,', width: 1, height: 1 }),
  capture: async (req) => ({
    dataUrl: 'data:image/jpeg;base64,',
    width: req.width ?? 1280,
    height: req.height ?? 800,
    scrollWidth: req.width ?? 1280,
    scrollHeight: req.height ?? 800,
    consoleErrors: [],
  }),
  openDevtools: async () => undefined,
  onContextMenu: () => () => undefined,
})

const stubMcpHost = (): McpHost => ({
  connect: async () => ({
    status: 'ready',
    era: '2026-07-28',
    serverInfo: { name: 'Stub MCP' },
    capabilities: {
      tools: false,
      resources: false,
      prompts: false,
      completions: false,
      tasks: false,
      uiApps: false,
    },
  }),
  disconnect: async () => undefined,
  listPrimitives: async () => ({
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
  }),
  callTool: async () => ({ kind: 'complete', content: [], isError: false }),
  cancelRequest: async () => undefined,
  readResource: async () => ({ contents: [] }),
  getPrompt: async () => ({ messages: [] }),
  complete: async () => ({ values: [], hasMore: false }),
  taskAction: async () => ({ kind: 'cancelled', taskId: 'stub' }),
  respondLegacyElicitation: async () => undefined,
  setSecrets: async () => ({
    envKeys: [],
    headerKeys: [],
    hasOauthToken: false,
    oauthScopes: [],
  }),
  clearSecrets: async () => undefined,
  startOAuth: async () => ({
    summary: { envKeys: [], headerKeys: [], hasOauthToken: false, oauthScopes: [] },
  }),
  cancelOAuth: async () => undefined,
  getDiagnostics: async () => ({
    stderr: '',
    secrets: { envKeys: [], headerKeys: [], hasOauthToken: false, oauthScopes: [] },
  }),
  onProgress: () => () => undefined,
  onListChanged: () => () => undefined,
  onLegacyElicitation: () => () => undefined,
})

const stubPythonNative = (): NativePythonHost => ({
  run: async () => ({
    stdout: '',
    result: null,
    error: null,
    interrupted: false,
    restarted: false,
    images: [],
    dropped: 0,
    files: [],
  }),
  interrupt: async () => undefined,
  reset: async () => undefined,
  stageUpload: async (_sessionId, _fileId, name) => `uploads/${name}`,
  onPhase: () => () => undefined,
  runtimeStatus: async () => ({ ready: true, version: '3.13', venvPython: null, packages: [] }),
  resetRuntime: async () => undefined,
})

const stubLocalScrape: LocalScraper = async (url) => ({
  url,
  title: null,
  markdown: '',
  source: 'http',
})

export type TestRuntimeOverrides = Omit<Partial<AppRuntimeConfig>, 'desktop'> & {
  readonly desktop?: Partial<DesktopHostAdapters>
}

export const createTestRuntime = (overrides: TestRuntimeOverrides = {}) => {
  const { desktop, ...rest } = overrides
  return createAppRuntime({
    store: rest.store ?? memoryStore(),
    blobs: rest.blobs ?? memoryBlobStore(),
    sessions: rest.sessions ?? memorySessionStore(),
    ...rest,
    desktop: {
      browserHost: stubBrowserHost(),
      previewHost: stubPreviewHost(),
      mcpHost: stubMcpHost(),
      pythonNative: stubPythonNative(),
      localScrape: stubLocalScrape,
      firecrawlSecret: memorySecretSlot(),
      providerSecrets: memoryProviderSecrets(),
      openExternal: async () => undefined,
      ...desktop,
    },
  })
}
