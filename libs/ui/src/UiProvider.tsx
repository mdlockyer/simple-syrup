import {
  noopNoticePort,
  noopOverlayPort,
  type NoticePort,
  type OverlayPort,
} from '@deepseek-chat/spine/ports'
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react'
import {
  createContextMenuCoordinator,
  type ContextMenuCoordinator,
  type EditActionHandler,
} from './contextMenu.js'
import type { MenuOption } from './Menu.js'
import type { NoticeBus } from './runtime.js'

export type TooltipWarmGroup = {
  isWarm(): boolean
  markOpen(): void
  markClosed(): void
}

const TOOLTIP_WARM_WINDOW_MS = 300

const createTooltipWarmGroup = (): TooltipWarmGroup => {
  let openCount = 0
  let lastClosedAt = 0
  return {
    isWarm: () =>
      openCount > 0 || (lastClosedAt > 0 && Date.now() - lastClosedAt < TOOLTIP_WARM_WINDOW_MS),
    markOpen: () => {
      openCount += 1
    },
    markClosed: () => {
      openCount = Math.max(0, openCount - 1)
      lastClosedAt = Date.now()
    },
  }
}

type UiContextValue = {
  readonly overlay: OverlayPort
  readonly noticePort: NoticePort
  readonly noticeBus: NoticeBus | null
  readonly contextMenu: ContextMenuCoordinator
  readonly editAction: EditActionHandler | null
  readonly tooltipWarm: TooltipWarmGroup
}

const FALLBACK_CONTEXT_MENU = createContextMenuCoordinator()
const FALLBACK_TOOLTIP_WARM = createTooltipWarmGroup()

const DEFAULT_CONTEXT: UiContextValue = {
  overlay: noopOverlayPort,
  noticePort: noopNoticePort,
  noticeBus: null,
  contextMenu: FALLBACK_CONTEXT_MENU,
  editAction: null,
  tooltipWarm: FALLBACK_TOOLTIP_WARM,
}

const UiContext = createContext<UiContextValue>(DEFAULT_CONTEXT)

const isNoticeBus = (value: NoticePort | NoticeBus): value is NoticeBus =>
  'getSnapshot' in value && 'subscribe' in value

/**
 * Provides domain-blind UI runtime capabilities (`OverlayPort`, `NoticePort`/`NoticeBus`,
 * `ContextMenuCoordinator`, optional `editAction` host adapter) to all component kit primitives.
 */
export const UiProvider = ({
  overlay = noopOverlayPort,
  notices = noopNoticePort,
  contextMenu: contextMenuProp,
  editAction = null,
  children,
}: {
  overlay?: OverlayPort
  notices?: NoticePort | NoticeBus
  contextMenu?: ContextMenuCoordinator
  editAction?: EditActionHandler | null
  children?: ReactNode
}) => {
  const defaultContextMenu = useMemo(() => createContextMenuCoordinator(), [])
  const tooltipWarm = useMemo(() => createTooltipWarmGroup(), [])
  const contextMenu = contextMenuProp ?? defaultContextMenu
  const value = useMemo<UiContextValue>(
    () => ({
      overlay,
      noticePort: notices,
      noticeBus: isNoticeBus(notices) ? notices : null,
      contextMenu,
      editAction,
      tooltipWarm,
    }),
    [overlay, notices, contextMenu, editAction, tooltipWarm]
  )
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>
}

export const useOverlayPort = (): OverlayPort => useContext(UiContext).overlay

export const useUiNotice = (): NoticePort => useContext(UiContext).noticePort

export const useNoticeBus = (): NoticeBus | null => useContext(UiContext).noticeBus

export const useContextMenuCoordinator = (): ContextMenuCoordinator =>
  useContext(UiContext).contextMenu

export const useEditAction = (): EditActionHandler | null => useContext(UiContext).editAction

export const useTooltipWarmGroup = (): TooltipWarmGroup => useContext(UiContext).tooltipWarm

export type ContextMenuEventLike = {
  readonly clientX: number
  readonly clientY: number
  readonly button?: number
  readonly currentTarget?: EventTarget | null
  readonly target?: EventTarget | null
  preventDefault(): void
  stopPropagation(): void
}

export type ContextMenuOpenMeta = {
  readonly ariaLabel?: string
  readonly target?: HTMLElement | null
  readonly onClose?: () => void
}

/** Opens or closes the provider-scoped custom context menu from any UI surface. */
export const useContextMenu = () => {
  const coordinator = useContextMenuCoordinator()

  const open = useCallback(
    (event: ContextMenuEventLike, options: readonly MenuOption[], meta?: ContextMenuOpenMeta) => {
      event.preventDefault()
      event.stopPropagation()
      const targetEl =
        meta?.target ??
        (event.target instanceof HTMLElement
          ? event.target
          : event.currentTarget instanceof HTMLElement
            ? event.currentTarget
            : null)
      const openedViaKeyboard = event.clientX === 0 && event.clientY === 0
      const rect = openedViaKeyboard ? targetEl?.getBoundingClientRect() : undefined
      coordinator.open({
        x: rect ? rect.left + Math.min(rect.width / 2, 24) : event.clientX,
        y: rect ? rect.bottom : event.clientY,
        options,
        ariaLabel: meta?.ariaLabel,
        target: targetEl,
        openedViaKeyboard,
        onClose: meta?.onClose,
      })
    },
    [coordinator]
  )

  const openAt = useCallback(
    (x: number, y: number, options: readonly MenuOption[], meta?: ContextMenuOpenMeta) => {
      coordinator.open({
        x,
        y,
        options,
        ariaLabel: meta?.ariaLabel,
        target: meta?.target ?? null,
        openedViaKeyboard: false,
        onClose: meta?.onClose,
      })
    },
    [coordinator]
  )

  const close = useCallback(() => {
    coordinator.close()
  }, [coordinator])

  return { open, openAt, close }
}

/** Acquires an OverlayPort lock while `active` is true and releases it on unmount or close. */
export const useOverlayLock = (active: boolean) => {
  const overlay = useOverlayPort()
  useEffect(() => (active ? overlay.acquire() : undefined), [active, overlay])
}
