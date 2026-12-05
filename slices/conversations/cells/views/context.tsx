import type { ModelProvider } from '@simple-syrup/lib-agent'
import type { ToolRegistry } from '@simple-syrup/lib-tools'
import type { BlobStore } from '@simple-syrup/spine/ports'
import { createContext, createElement, useContext, type ComponentType } from 'react'
import type {
  ConversationsKernelState,
  DraftsPort,
  LinkedMessage,
  ReadingPositions,
  SessionSearchEntry,
  UploadsPort,
  WelcomeGreetingKey,
} from '../../kernel/index.js'
import type { ConversationsViewDeps } from './views.js'

export type ChatFindState = {
  readonly open: boolean
  readonly focusNonce: number
  readonly stepNonce: number
  readonly stepDirection: 1 | -1
}

export type ActivityTargetRef = {
  readonly sessionId: string
  readonly messageId: string
  readonly tab: 'activity' | 'sources'
  readonly callId?: string
}

export type ArchiveSessionOptions = {
  readonly archivedAt?: number
  readonly restorePinned?: boolean
  readonly reselectOnUnarchive?: boolean
  readonly silent?: boolean
}

/** Narrow runtime surface consumed by the conversations view cell (zero coupling to `src/runtime.ts`). */
export type ConversationsViewRuntime = {
  readonly deps: { readonly ui: ConversationsViewDeps }
  readonly tools: ToolRegistry
  readonly blobs: BlobStore
  /** The model that answers next; `label` names its provider, `billingUrl` links 402 notices. */
  readonly provider: Pick<ModelProvider, 'defaultModel' | 'modelSpec' | 'label' | 'billingUrl'>
  /** The stored reasoning effort preset (`0..`), clamped per model only for display. */
  readonly useReasoningEffort: <T>(selector: (state: { effort: number }) => T) => T
  readonly setReasoningEffort: (effort: number) => void
  readonly uploads: UploadsPort
  readonly drafts: DraftsPort
  readonly useChatState: <T>(selector: (state: ConversationsKernelState) => T) => T
  readonly getChatState: () => ConversationsKernelState
  readonly subscribeChatState: (
    listener: (state: ConversationsKernelState, previous: ConversationsKernelState) => void
  ) => () => void
  readonly useMobileSider: <T>(selector: (state: { open: boolean }) => T) => T
  readonly openMobileSider: () => void
  readonly closeMobileSider: () => void
  readonly useChatSearch: <T>(selector: (state: { open: boolean }) => T) => T
  readonly openChatSearch: () => void
  readonly closeChatSearch: () => void
  readonly loadSearchIndex: () => Promise<ReadonlyMap<string, SessionSearchEntry>>
  readonly selectSearchHit: (sessionId: string, matchedTurnId?: string) => void
  readonly useChatFind: <T>(selector: (state: ChatFindState) => T) => T
  readonly openChatFind: () => void
  readonly closeChatFind: () => void
  readonly findNextInChat: () => void
  readonly findPreviousInChat: () => void
  readonly showNotice: (notice: LinkedMessage) => void
  readonly ensureApiKey: () => boolean
  readonly bindChatPersistence: () => () => void
  readonly retrySaveSessions: () => void
  readonly initChat: () => Promise<void>
  readonly newChat: () => void
  readonly selectSession: (id: string) => void
  readonly renameSession: (id: string, title: string) => void
  readonly pinSession: (id: string, pinned: boolean) => void
  readonly archiveSession: (
    id: string,
    archived: boolean,
    options?: ArchiveSessionOptions
  ) => Promise<boolean>
  readonly exportSessionMarkdown: (id: string) => Promise<boolean>
  readonly removeSession: (id: string) => Promise<boolean>
  readonly sendMessage: (sessionId: string | null) => boolean
  readonly regenerateReply: (sessionId: string, messageId?: string) => void
  readonly editMessage: (sessionId: string, messageId: string, content: string) => boolean
  readonly selectMessageVersion: (sessionId: string, messageId: string) => void
  readonly continueReply: (sessionId: string, messageId: string) => void
  readonly retryUpload: (sessionId: string, messageId: string) => void
  readonly stopReply: (sessionId: string) => void
  readonly compactSession: (
    sessionId: string
  ) => Promise<'compacted' | 'notNeeded' | 'cancelled' | 'failed'>
  readonly requestTurnInspection: (
    sessionId: string,
    messageId: string,
    tab: 'activity' | 'sources',
    callId?: string
  ) => void
  readonly activity: {
    readonly useActiveTarget: () => ActivityTargetRef | null
    readonly HeaderToggle: ComponentType<{ readonly sessionId: string }>
  } | null
  readonly reading: ReadingPositions
  readonly pickWelcomeGreeting: (now?: Date) => WelcomeGreetingKey
}

const ConversationsContext = createContext<ConversationsViewRuntime | null>(null)

export const ConversationsProvider = ConversationsContext.Provider

export const useConversations = (): ConversationsViewRuntime => {
  const runtime = useContext(ConversationsContext)
  if (!runtime) {
    throw new Error('Conversations UI components must be rendered through a slice instance.')
  }
  return runtime
}

/** Wraps a view component so it always binds to its owning slice runtime instance. */
export const bindView = <P extends object>(
  runtime: ConversationsViewRuntime,
  Component: ComponentType<P>
): ComponentType<P> => {
  const Bound = (props: P) =>
    createElement(ConversationsProvider, { value: runtime }, createElement(Component, props))
  Bound.displayName = `Conversations(${Component.displayName ?? Component.name ?? 'View'})`
  return Bound
}
