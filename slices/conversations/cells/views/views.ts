import type { DeliveredFileRef } from '@deepseek-chat/lib-tools'
import type { Locale } from '@deepseek-chat/spine/i18n'
import type { ComponentType, ReactNode } from 'react'

export type VoiceAnalyser = {
  readonly frequencyBinCount: number
  readonly fftSize: number
  readonly context: { readonly sampleRate: number }
  getFloatFrequencyData(array: Float32Array<ArrayBuffer>): void
}

/** Voice input in the composer and read-aloud on replies (optional: null when voice slice is unmounted). */
export type VoiceViews = {
  readonly useVoiceInput: (onTranscript: (text: string) => void) => {
    readonly status: 'idle' | 'recording' | 'transcribing'
    readonly seconds: number
    readonly available: boolean
    readonly getAnalyser: () => VoiceAnalyser | null
    readonly toggle: () => Promise<void> | void
    readonly cancel: () => void
  }
  readonly VoiceButton: ComponentType<{
    status: 'idle' | 'recording' | 'transcribing'
    disabled?: boolean
    seconds: number
    onClick: () => void
  }>
  readonly Spectrum: ComponentType<{ getAnalyser: () => VoiceAnalyser | null }>
  readonly ReadAloudButton: ComponentType<{ messageId: string; text: string }>
}

/** A file shown in a chat: one a tool delivered, or one the user attached. */
export type ChatFile =
  | { readonly kind: 'delivered'; readonly file: DeliveredFileRef }
  | { readonly kind: 'upload'; readonly fileId: string }

export type SettingsSection = 'general' | 'apiKey' | 'data'

/**
 * Visual presence of the desktop session rail: absent when no sessions exist (no toolbar), or
 * collapsed / expanded under a toolbar that stays pinned after the traffic lights.
 */
export type SiderMode = 'absent' | 'collapsed' | 'expanded'

/** Domain-blind handle letting composer slots insert text or attach files into the active draft. */
export type ComposerDraftBridge = {
  readonly sessionId: string | null
  readonly replaceText: (text: string) => void
  readonly insertText: (text: string) => void
  readonly attachFiles: (files: File[]) => void
}

/** Domain-blind menu item contributed into the composer's `+` menu by an optional slice. */
export type ComposerActionSlot = {
  readonly id: string
  readonly icon: ReactNode
  readonly label: (locale: Locale) => string
  readonly isVisible: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  readonly onSelect: (draft: ComposerDraftBridge) => void
  /** Optional modal/picker owned by the contributing slice, rendered beside the composer. */
  readonly Overlay?: ComponentType<{ readonly draft: ComposerDraftBridge }>
}

/** Domain-blind toggle switch contributed into the composer's Tools menu by an optional slice. */
export type ComposerSwitchSlot = {
  readonly id: string
  readonly icon: ReactNode
  readonly label: (locale: Locale) => string
  readonly isVisible: () => boolean
  readonly isChecked: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  readonly onToggle: () => void
}

/**
 * Domain-blind model choice contributed into the composer's run menu by an optional slice. The
 * menu shows the active model itself (from the conversation's `ModelProvider`); the slot decides
 * whether it can be changed and renders the list to change it on the menu's model page.
 */
export type ComposerModelChooserSlot = {
  /** Whether a different model can be picked; when `false` the model shows as plain text. */
  readonly isAvailable: () => boolean
  /** Notifies when the active model or the set of models that can be picked changes. */
  readonly subscribe: (listener: () => void) => () => void
  /** The model page's list. Calls `onPicked` once the user has picked a model. */
  readonly List: ComponentType<{ readonly onPicked: () => void }>
}

/** Domain-blind slash command entry surfaced when the user types `/` at the start of a draft. */
export type SlashCommandItem = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

/** Domain-blind slash-command provider for the composer (omitted when no slice supplies commands). */
export type SlashCommandSource = {
  readonly getMatches: (query: string) => readonly SlashCommandItem[]
  readonly subscribe: (listener: () => void) => () => void
  readonly onSelect: (item: SlashCommandItem, draft: ComposerDraftBridge) => void
}

/** What the chat UI needs from the app shell around it. Optional ports degrade cleanly when omitted. */
export type ConversationsViewDeps = {
  readonly voice: VoiceViews | null
  /** Optional header toggle buttons contributed by mounted slices (e.g. files, browser). */
  readonly headerActions?: readonly ComponentType<{ readonly sessionId: string }>[]
  /** Optional interactive dock rendered in place of the composer when active (e.g. ask-user). */
  readonly composerDock?: ComponentType<{
    readonly sessionId: string
    readonly onStopReply: () => void
  }>
  /** Optional model choice shown on the run menu's model page (BYOK). */
  readonly composerModelChooser?: ComposerModelChooserSlot
  readonly useHasComposerDock?: (sessionId: string) => boolean
  /** Optional extra items rendered inside the composer's `+` menu. */
  readonly composerActions?: readonly ComposerActionSlot[]
  /** Optional extra switches rendered inside the composer's Tools menu. */
  readonly composerSwitches?: readonly ComposerSwitchSlot[]
  /** Optional slash-command provider queried when a draft starts with `/`. */
  readonly slashCommands?: SlashCommandSource
  /** Optional preview opener for delivered/uploaded files; falls back to `saveFile` when absent. */
  readonly openFile?: (sessionId: string, file: ChatFile) => void
  readonly useIsFileShown?: (sessionId: string, file: ChatFile) => boolean
  /** Optional reactive readout of whether an API key still needs to be configured (false while hydrating). */
  readonly useNeedsApiKey?: () => boolean
  readonly openSettings: (section: SettingsSection) => void
  /** Opens a link inside the app (desktop: built-in browser); `null`: ordinary links. */
  readonly openInApp: ((url: string) => void) | null
  /** Saves a file for the user (desktop: save dialog; web: download). */
  readonly saveFile: (name: string, blob: Blob) => Promise<void>
}
