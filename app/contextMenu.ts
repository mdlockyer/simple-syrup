import {
  copyText,
  describeEditableTarget,
  findEditableTarget,
  resolveEditableMenuState,
  runDomEditAction,
  type ContextMenuCoordinator,
  type EditAction,
  type EditActionHandler,
  type EditableMenuState,
  type MenuOption,
} from '@deepseek-chat/lib-ui'
import type { NoticePort } from '@deepseek-chat/spine/ports'

export type ContextLinkInfo = {
  readonly href: string
  readonly isHttp: boolean
  readonly forceExternal: boolean
}

export type FallbackMenuLabels = {
  readonly cut: string
  readonly copy: string
  readonly paste: string
  readonly selectAll: string
  readonly copySelection: string
  readonly openInBuiltInBrowser: string
  readonly openInDefaultBrowser: string
  readonly openLink: string
  readonly copyLinkAddress: string
  readonly linkCopied: string
  readonly copyFailed: string
}

export type FallbackMenuActions = {
  readonly runEdit: (action: EditAction) => void
  readonly openInApp?: (url: string) => void
  readonly openExternal: (url: string) => void
  readonly copy: (text: string, copiedNotice?: string) => void
}

const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/** Parses a link attribute string into a safe external/in-app link descriptor. */
export const parseContextLinkUrl = (
  rawHref: string,
  {
    baseUrl = 'https://localhost/',
    forceExternal = false,
  }: { baseUrl?: string; forceExternal?: boolean } = {}
): ContextLinkInfo | null => {
  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith('#')) {
    return null
  }
  try {
    const parsed = new URL(trimmed, baseUrl)
    if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) {
      return null
    }
    return {
      href: parsed.href,
      isHttp: parsed.protocol === 'http:' || parsed.protocol === 'https:',
      forceExternal,
    }
  } catch {
    return null
  }
}

/** Finds the nearest safe link (`a[href]` or `[data-context-href]`) for a DOM event target. */
export const resolveContextLink = (target: EventTarget | null): ContextLinkInfo | null => {
  if (!(target instanceof Node)) {
    return null
  }
  const el = target instanceof Element ? target : target.parentElement
  if (!el) {
    return null
  }
  const anchor = el.closest('a[href], [data-context-href]')
  if (!(anchor instanceof HTMLElement)) {
    return null
  }
  if (anchor instanceof HTMLAnchorElement && anchor.hasAttribute('download')) {
    return null
  }
  const rawHref =
    anchor instanceof HTMLAnchorElement
      ? (anchor.getAttribute('href') ?? '')
      : (anchor.dataset.contextHref ?? '')
  return parseContextLinkUrl(rawHref, {
    baseUrl: typeof location !== 'undefined' ? location.href : 'https://localhost/',
    forceExternal: anchor.dataset.externalBrowser === 'true',
  })
}

/**
 * Pure builder for the global fallback context menu in strict priority order:
 * 1. Editable control (`<input>`, `<textarea>`, `[contenteditable]`) -> Cut / Copy / Paste / Select all
 * 2. Link (`a[href]` or `[data-context-href]`) -> Open in built-in / default browser, Copy link
 * 3. Non-empty text selection -> Copy
 * 4. Anything else -> empty (native menu suppressed silently)
 */
export const buildFallbackContextMenu = ({
  editable,
  link,
  selectedText,
  labels,
  actions,
}: {
  readonly editable: EditableMenuState
  readonly link: ContextLinkInfo | null
  readonly selectedText: string
  readonly labels: FallbackMenuLabels
  readonly actions: FallbackMenuActions
}): MenuOption[] => {
  if (editable.editable) {
    return [
      {
        key: 'edit-cut',
        label: labels.cut,
        disabled: !editable.canCut,
        onSelect: () => actions.runEdit('cut'),
      },
      {
        key: 'edit-copy',
        label: labels.copy,
        disabled: !editable.canCopy,
        onSelect: () => actions.runEdit('copy'),
      },
      {
        key: 'edit-paste',
        label: labels.paste,
        disabled: !editable.canPaste,
        onSelect: () => actions.runEdit('paste'),
      },
      { type: 'separator', key: 'edit-sep' },
      {
        key: 'edit-select-all',
        label: labels.selectAll,
        disabled: !editable.canSelectAll,
        onSelect: () => actions.runEdit('selectAll'),
      },
    ]
  }

  if (link) {
    const items: MenuOption[] = []
    if (link.isHttp && actions.openInApp && !link.forceExternal) {
      items.push({
        key: 'link-open-in-app',
        label: labels.openInBuiltInBrowser,
        onSelect: () => actions.openInApp?.(link.href),
      })
    }
    items.push({
      key: 'link-open-external',
      label: link.isHttp ? labels.openInDefaultBrowser : labels.openLink,
      onSelect: () => actions.openExternal(link.href),
    })
    items.push({
      key: 'link-copy-url',
      label: labels.copyLinkAddress,
      onSelect: () => actions.copy(link.href, labels.linkCopied),
    })
    if (selectedText) {
      items.push({ type: 'separator', key: 'link-sel-sep' })
      items.push({
        key: 'link-copy-selection',
        label: labels.copySelection,
        onSelect: () => actions.copy(selectedText),
      })
    }
    return items
  }

  if (selectedText) {
    return [
      {
        key: 'selection-copy',
        label: labels.copy,
        onSelect: () => actions.copy(selectedText),
      },
    ]
  }

  return []
}

export type FallbackContextMenuDeps = {
  readonly coordinator: ContextMenuCoordinator
  readonly notices: NoticePort
  readonly getLabels: () => FallbackMenuLabels
  readonly editAction: EditActionHandler | null
  readonly openInApp?: (url: string) => void
  readonly openExternal: (url: string) => Promise<void> | void
  readonly copy?: (text: string) => Promise<boolean>
}

/**
 * Bubble-phase `contextmenu` handler mounted on `window` (or `[data-app-shell]` when embedded).
 * Always suppresses the native browser/system menu when no deeper slice handler handled the event.
 */
export const createFallbackContextMenuHandler = (deps: FallbackContextMenuDeps) => {
  const doCopy = deps.copy ?? copyText

  return (event: MouseEvent) => {
    if (event.defaultPrevented) {
      return
    }
    event.preventDefault()

    const editableEl = findEditableTarget(event.target)
    const editableState = resolveEditableMenuState(describeEditableTarget(editableEl))
    const link = editableState.editable ? null : resolveContextLink(event.target)
    const selectedText = editableState.editable
      ? ''
      : ((typeof window !== 'undefined' ? window.getSelection()?.toString() : '') ?? '')
    const labels = deps.getLabels()

    const executeEdit = (action: EditAction) => {
      if (editableEl && document.activeElement !== editableEl) {
        editableEl.focus({ preventScroll: true })
      }
      void Promise.resolve(deps.editAction?.(action))
        .catch(() => false)
        .then((handled) => {
          if (!handled) {
            return runDomEditAction(action, editableEl)
          }
          return true
        })
    }

    const options = buildFallbackContextMenu({
      editable: editableState,
      link,
      selectedText: selectedText.trim() ? selectedText : '',
      labels,
      actions: {
        runEdit: executeEdit,
        openInApp: deps.openInApp,
        openExternal: (url) => {
          void deps.openExternal(url)
        },
        copy: (text, copiedNotice) => {
          void doCopy(text).then((ok) => {
            if (!ok) {
              deps.notices.show({ text: () => labels.copyFailed })
            } else if (copiedNotice) {
              deps.notices.show({ text: () => copiedNotice })
            }
          })
        },
      },
    })

    if (options.length === 0) {
      deps.coordinator.close()
      return
    }

    const targetEl =
      editableEl ??
      (event.target instanceof HTMLElement
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null)
    const openedViaKeyboard = event.clientX === 0 && event.clientY === 0
    const rect = openedViaKeyboard ? targetEl?.getBoundingClientRect() : undefined

    deps.coordinator.open({
      x: rect ? rect.left + Math.min(rect.width / 2, 24) : event.clientX,
      y: rect ? rect.bottom : event.clientY,
      options,
      target: targetEl,
      openedViaKeyboard,
    })
  }
}
