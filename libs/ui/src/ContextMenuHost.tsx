import clsx from 'clsx'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import {
  computeContextMenuPosition,
  type ContextMenuPosition,
  type ContextMenuState,
} from './contextMenu.js'
import { IconCheckOutline16 } from './icons.js'
import menuStyles from './Menu.module.css'
import { uiMessages } from './messages.js'
import popoverStyles from './Popover.module.css'
import { usePresence } from './runtime.js'
import { useContextMenuCoordinator, useOverlayLock } from './UiProvider.js'

const EXIT_DURATION_MS = 140

const getEnabledButtons = (root: HTMLElement | null): HTMLButtonElement[] =>
  root
    ? Array.from(
        root.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)')
      )
    : []

/**
 * Single floating context menu host bound to the nearest `UiProvider`'s `ContextMenuCoordinator`.
 * Preserves focus on underlying inputs/editors when opened by mouse right-click, supports full
 * keyboard navigation, portals into the nearest open `<dialog>` top layer, and acquires an
 * `OverlayPort` lock while mounted so native desktop child webviews never occlude the menu.
 */
export const ContextMenuHost = () => {
  const t = uiMessages.useTranslate()
  const coordinator = useContextMenuCoordinator()
  const activeState = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getSnapshot,
    () => null
  )
  const open = activeState !== null
  const { mounted, exiting } = usePresence(open, EXIT_DURATION_MS)
  const lastStateRef = useRef<ContextMenuState | null>(null)
  if (activeState !== null) {
    lastStateRef.current = activeState
  }
  const shown = activeState ?? lastStateRef.current
  const floatingRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<ContextMenuPosition | null>(null)
  const keyboardMovedFocusRef = useRef(false)

  useOverlayLock(mounted)

  const updatePosition = useCallback(() => {
    const floating = floatingRef.current
    const current = activeState ?? lastStateRef.current
    if (!floating || !current) {
      return
    }
    const next = computeContextMenuPosition({
      point: { x: current.x, y: current.y },
      floating: {
        width: floating.offsetWidth,
        height: floating.offsetHeight,
        scrollHeight: floating.scrollHeight,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    })
    setPosition((previous) =>
      previous &&
      previous.top === next.top &&
      previous.left === next.left &&
      previous.right === next.right &&
      previous.maxHeight === next.maxHeight &&
      previous.resolvedSide === next.resolvedSide &&
      previous.resolvedAlign === next.resolvedAlign
        ? previous
        : next
    )
  }, [activeState])

  useLayoutEffect(() => {
    if (!mounted) {
      setPosition(null)
      return
    }
    updatePosition()
  }, [mounted, activeState?.id, activeState?.x, activeState?.y, updatePosition])

  useLayoutEffect(() => {
    if (!mounted) {
      return
    }
    const floating = floatingRef.current
    if (!floating || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => updatePosition())
    observer.observe(floating)
    return () => observer.disconnect()
  }, [mounted, updatePosition])

  useEffect(() => {
    keyboardMovedFocusRef.current = false
    if (!open || !activeState?.openedViaKeyboard) {
      return
    }
    const frame = requestAnimationFrame(() => {
      const first = getEnabledButtons(floatingRef.current)[0]
      if (first) {
        keyboardMovedFocusRef.current = true
        first.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open, activeState?.id, activeState?.openedViaKeyboard])

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      const target = activeState?.target ?? null
      const shouldRestore = restoreFocus && keyboardMovedFocusRef.current && target !== null
      coordinator.close()
      if (shouldRestore) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }))
      }
    },
    [activeState?.target, coordinator]
  )

  useEffect(() => {
    if (!open) {
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null
      if (node && floatingRef.current?.contains(node)) {
        return
      }
      closeMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
        return
      }
      if (event.key === 'Tab') {
        closeMenu(false)
        return
      }
      const items = getEnabledButtons(floatingRef.current)
      if (items.length === 0) {
        return
      }
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        keyboardMovedFocusRef.current = true
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
        items[nextIndex]?.focus({ preventScroll: true })
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        keyboardMovedFocusRef.current = true
        const nextIndex =
          currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length
        items[nextIndex]?.focus({ preventScroll: true })
      } else if (event.key === 'Home' && currentIndex >= 0) {
        event.preventDefault()
        event.stopPropagation()
        items[0]?.focus({ preventScroll: true })
      } else if (event.key === 'End' && currentIndex >= 0) {
        event.preventDefault()
        event.stopPropagation()
        items.at(-1)?.focus({ preventScroll: true })
      }
    }
    const onScroll = (event: Event) => {
      const node = event.target as Node | null
      if (node && floatingRef.current?.contains(node)) {
        return
      }
      closeMenu(false)
    }
    const onWindowBlur = () => closeMenu(false)
    const onWindowResize = () => closeMenu(false)

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('resize', onWindowResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('resize', onWindowResize)
    }
  }, [closeMenu, open])

  if (!mounted || !shown || typeof document === 'undefined') {
    return null
  }

  const portalTarget = shown.target?.closest('dialog') ?? document.body

  return createPortal(
    <div
      ref={floatingRef}
      role="menu"
      aria-label={shown.ariaLabel ?? t('contextMenu')}
      data-ui-floating=""
      data-context-menu=""
      data-side={position?.resolvedSide ?? 'bottom'}
      data-align={position?.resolvedAlign ?? 'start'}
      data-state={exiting ? 'closed' : 'open'}
      className={clsx(popoverStyles.surface, exiting && popoverStyles.exiting, menuStyles.menu)}
      style={
        position
          ? {
              top: position.top,
              left: position.left,
              right: position.right,
              maxHeight: position.maxHeight,
            }
          : { top: 0, left: 0, visibility: 'hidden' }
      }
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {shown.options.map((option) => {
        if (option.type === 'separator') {
          return <hr key={option.key} className={menuStyles.separator} />
        }
        const role =
          option.type === 'radio'
            ? 'menuitemradio'
            : option.type === 'switch'
              ? 'menuitemcheckbox'
              : 'menuitem'
        const checked =
          option.type === 'radio' || option.type === 'switch' ? option.checked : undefined
        const isDanger = (!option.type || option.type === 'command') && option.danger
        const shortcut =
          !option.type || option.type === 'command'
            ? option.shortcut
            : option.type === 'radio'
              ? option.detail
              : undefined
        const keepOpen = option.type === 'switch' && option.keepOpen

        return (
          <button
            key={option.key}
            type="button"
            role={role}
            aria-checked={checked}
            disabled={option.disabled}
            className={clsx(menuStyles.item, isDanger && menuStyles.danger)}
            onMouseDown={(event) => {
              // Keep focus & selection intact on underlying inputs/composer until click runs.
              event.preventDefault()
            }}
            onClick={() => {
              const target = shown.target ?? null
              const hadKeyboardFocus = keyboardMovedFocusRef.current
              if (!keepOpen) {
                coordinator.close()
              }
              if (hadKeyboardFocus && target) {
                target.focus({ preventScroll: true })
              }
              option.onSelect()
            }}
          >
            {option.icon ? <span className={menuStyles.icon}>{option.icon}</span> : null}
            <span className={menuStyles.label}>{option.label}</span>
            {shortcut ? <span className={menuStyles.shortcut}>{shortcut}</span> : null}
            {checked ? (
              <span className={menuStyles.check}>
                <IconCheckOutline16 />
              </span>
            ) : null}
          </button>
        )
      })}
    </div>,
    portalTarget
  )
}
