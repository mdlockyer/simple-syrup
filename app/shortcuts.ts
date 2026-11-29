import type { DesktopMenuAction } from './platform/desktop.js'

export type AppShortcutAction = DesktopMenuAction | 'open-settings'

export type ShortcutKeyEvent = {
  readonly key: string
  readonly code?: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly defaultPrevented?: boolean
  readonly isComposing?: boolean
}

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

/**
 * Resolves a global keyboard shortcut to its app action, or `null` if unhandled.
 *
 * On macOS desktop, the native Tauri menu bar already owns these accelerators and emits
 * `app://menu-action` / `open-settings` directly, so DOM handling is skipped to prevent
 * double-firing toggle actions. On web builds (and non-macOS), DOM handling drives the full set.
 *
 * Explicitly leaves `Mod+B` / `Mod+I` (MarkdownComposer), `Mod+L` (BrowserPanel omnibox),
 * `Mod+U` (ComposerMenu upload), and bare `Escape` untouched.
 */
export const matchAppShortcut = (
  event: ShortcutKeyEvent,
  {
    platform,
    isMac = isMacPlatform(),
  }: {
    readonly platform: 'desktop' | 'web'
    readonly isMac?: boolean
  }
): AppShortcutAction | null => {
  if (event.defaultPrevented || event.isComposing) {
    return null
  }
  if (platform === 'desktop' && isMac) {
    return null
  }

  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!mod) {
    return null
  }

  const key = event.key.toLowerCase()
  const code = event.code ?? ''

  if (!event.altKey && !event.shiftKey) {
    if (key === ',') {
      return 'open-settings'
    }
    if (key === 'n') {
      return 'new-chat'
    }
    if (key === 'k') {
      return 'search-chats'
    }
    if (key === 'f') {
      return 'find-in-chat'
    }
    if (key === 'g') {
      return 'find-next'
    }
    if (key === '\\' || code === 'Backslash') {
      return 'toggle-sidebar'
    }
    if (key === '.' || code === 'Period') {
      return 'stop-reply'
    }
    return null
  }

  if (event.shiftKey && !event.altKey) {
    if (key === 'e') {
      return 'export-markdown'
    }
    if (key === 'g') {
      return 'find-previous'
    }
    if (key === 'c') {
      return 'copy-last-response'
    }
    return null
  }

  if (event.altKey && !event.shiftKey) {
    if (code === 'Digit1' || key === '1') {
      return 'toggle-activity'
    }
    if (code === 'Digit2' || key === '2') {
      return 'toggle-files'
    }
    if (code === 'Digit3' || key === '3') {
      return 'toggle-browser'
    }
  }

  return null
}

/** Formats a modifier shortcut concisely for tooltips and menu hints (`⌘K` vs `Ctrl+K`). */
export const formatAppShortcut = (
  spec: { readonly key: string; readonly shift?: boolean; readonly alt?: boolean },
  isMac = isMacPlatform()
): string => {
  if (isMac) {
    return `${spec.alt ? '⌥' : ''}${spec.shift ? '⇧' : ''}⌘${spec.key}`
  }
  return `Ctrl+${spec.alt ? 'Alt+' : ''}${spec.shift ? 'Shift+' : ''}${spec.key}`
}
