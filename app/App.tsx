import { MarkdownTheme } from '@deepseek-chat/lib-markdown'
import { ContextMenuHost, ToastViewport, UiProvider, usePresence } from '@deepseek-chat/lib-ui'
import type { SiderMode } from '@deepseek-chat/slice-conversations'
import { PANEL_DURATION_MS } from '@deepseek-chat/spine/design'
import { useLocale } from '@deepseek-chat/spine/i18n'
import clsx from 'clsx'
import { useCallback, useEffect, useRef, type CSSProperties } from 'react'
import { AppErrorBoundary } from './AppErrorBoundary.js'
import styles from './App.module.css'
import { createFallbackContextMenuHandler } from './contextMenu.js'
import { useTranslate } from './i18n/index.js'
import { RightPanel } from './rightPanel/RightPanel.js'
import { useAppRuntime } from './RuntimeContext.js'
import { SettingsDialog } from './settings/SettingsDialog.js'
import { matchAppShortcut, type AppShortcutAction } from './shortcuts.js'
import { SiderResizer } from './sider/SiderResizer.js'
import { useRuntimeTheme } from './theme.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'

/**
 * Pure App Shell component bound to the nearest `<AppRuntimeProvider>`.
 * Supports both full-window production rendering and embedded multi-instance rendering
 * (e.g. side-by-side instances in the dev SSA Workbench).
 */
export const App = ({ embedded = false }: { embedded?: boolean }) => {
  const runtime = useAppRuntime()
  const { browser, conversations, preferences } = runtime.slices
  const { ChatMain, ChatSaveBanner, MobileSider, Sider, SiderToolbar } = conversations

  const isMobile = useIsMobile() && !embedded
  const dark = useRuntimeTheme(preferences) === 'dark'
  const locale = useLocale()
  const t = useTranslate()
  const siderLayoutMode = runtime.layout.useStore((state) => state.mode)
  const storedSiderWidth = runtime.layout.useStore((state) => state.width)
  const siderResizing = runtime.layout.useStore((state) => state.resizing)
  const siderGroupRef = useRef<HTMLDivElement>(null)
  const formatSiderWidth = useCallback(
    (width: number) => (embedded ? `${width}px` : `min(${width}px, calc(100vw - 360px))`),
    [embedded]
  )
  const handlePreviewSiderWidth = useCallback(
    (width: number | null) => {
      const el = siderGroupRef.current
      if (!el) {
        return
      }
      el.style.setProperty(
        '--sider-width',
        formatSiderWidth(width ?? runtime.layout.getSiderWidth())
      )
    },
    [formatSiderWidth, runtime.layout]
  )
  const siderMode: SiderMode = isMobile ? 'absent' : siderLayoutMode
  // The toolbar fades out when the last chat is deleted; it keeps showing the mode it had.
  const lastToolbarModeRef = useRef<'collapsed' | 'expanded'>('collapsed')
  if (siderMode !== 'absent') {
    lastToolbarModeRef.current = siderMode
  }
  const frameRef = useMobileViewport(isMobile)
  const embeddedShellRef = useRef<HTMLDivElement>(null)
  const activeId = conversations.useActiveSessionId()
  const { mounted: showToolbar, exiting: toolbarExiting } = usePresence(
    siderMode !== 'absent',
    PANEL_DURATION_MS
  )

  usePreventPageScroll(isMobile && !embedded)

  useEffect(() => {
    if (embedded) {
      return
    }
    document.documentElement.lang = locale
    document.title = t('appName')
  }, [embedded, locale, t])

  conversations.useChatLifecycle()

  useEffect(() => (browser ? browser.start() : undefined), [browser])

  useEffect(() => {
    if (embedded) {
      return
    }
    const dispatchAction = (action: AppShortcutAction) => {
      const currentActiveId = conversations.getState().activeId
      switch (action) {
        case 'open-settings':
          runtime.settingsDialog.openFromShortcut()
          return
        case 'new-chat':
          conversations.commands.newChat()
          return
        case 'toggle-sidebar': {
          const mode = runtime.layout.getState().mode
          if (mode !== 'absent') {
            runtime.layout.setSiderCollapsed(mode === 'expanded')
          }
          return
        }
        case 'toggle-activity':
          if (currentActiveId) {
            conversations.activity?.togglePanel(currentActiveId)
          }
          return
        case 'toggle-files':
          if (currentActiveId) {
            runtime.slices.workspaceFiles?.togglePanel(currentActiveId)
          }
          return
        case 'toggle-browser':
          if (currentActiveId && browser?.available) {
            void browser.togglePanel(currentActiveId)
          }
          return
        case 'stop-reply':
          if (currentActiveId) {
            conversations.stopReply(currentActiveId)
          }
          return
        case 'copy-last-response': {
          if (!currentActiveId) {
            return
          }
          const messages = conversations.getChatMessages(currentActiveId)
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const msg = messages[i]
            if (msg?.role !== 'assistant') {
              continue
            }
            const prose = msg.blocks
              .flatMap((block) => (block.type === 'text' && !block.isTemplate ? [block.text] : []))
              .join('\n\n')
              .trim()
            const text = prose || conversations.describeReplyNotice(msg) || ''
            if (text) {
              void runtime.copyText(text).then((ok) => {
                runtime.notices.show({
                  text: () => t(ok ? 'responseCopied' : 'copyFailed'),
                })
              })
            }
            break
          }
          return
        }
        case 'export-markdown':
          if (currentActiveId) {
            void conversations.commands.exportSessionMarkdown(currentActiveId)
          }
          return
        case 'search-chats':
          conversations.commands.openSearch()
          return
        case 'find-in-chat':
          conversations.commands.openFind()
          return
        case 'find-next':
          conversations.commands.findNext()
          return
        case 'find-previous':
          conversations.commands.findPrevious()
          return
      }
    }

    const unlistenMenu = runtime.onMenuAction
      ? runtime.onMenuAction((action) => dispatchAction(action))
      : () => {}
    const onKeyDown = (event: KeyboardEvent) => {
      const matched = matchAppShortcut(event, { platform: runtime.platform })
      if (!matched) {
        return
      }
      event.preventDefault()
      dispatchAction(matched)
    }
    window.addEventListener('keydown', onKeyDown)
    // Tauri's macOS drag-region script returns early on double-click `mousedown` (deferring
    // maximize to `mouseup`) without calling `preventDefault()`, which lets WebKit start a stray
    // selection on nearby chrome. Cancelling `mousedown` here stops selection while preserving
    // Tauri's `mouseup` maximize trigger.
    const onDragRegionMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail < 2 || !(event.target instanceof HTMLElement)) {
        return
      }
      const dragRegion = event.target.closest<HTMLElement>('[data-tauri-drag-region]')
      if (!dragRegion || dragRegion.getAttribute('data-tauri-drag-region') === 'false') {
        return
      }
      if (
        event.target.closest(
          'a, button, input, select, textarea, label, summary, [contenteditable]:not([contenteditable="false"])'
        )
      ) {
        return
      }
      event.preventDefault()
    }
    window.addEventListener('mousedown', onDragRegionMouseDown)
    return () => {
      unlistenMenu()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', onDragRegionMouseDown)
    }
  }, [browser, conversations, embedded, runtime, t])

  useEffect(() => {
    const handler = createFallbackContextMenuHandler({
      coordinator: runtime.contextMenu,
      notices: runtime.notices,
      editAction: runtime.editAction,
      openInApp: browser?.available
        ? (url) => {
            void browser.openUrl(url, { initiator: 'user' })
          }
        : undefined,
      openExternal: runtime.openExternal,
      copy: runtime.copyText,
      getLabels: () => ({
        cut: t('cut'),
        copy: t('copy'),
        paste: t('paste'),
        selectAll: t('selectAll'),
        copySelection: t('copySelection'),
        openInBuiltInBrowser: t('openInBuiltInBrowser'),
        openInDefaultBrowser: t('openInDefaultBrowser'),
        openLink: t('openLink'),
        copyLinkAddress: t('copyLinkAddress'),
        linkCopied: t('linkCopied'),
        copyFailed: t('copyFailed'),
      }),
    })

    if (embedded) {
      const shell = embeddedShellRef.current
      if (!shell) {
        return
      }
      shell.addEventListener('contextmenu', handler)
      return () => shell.removeEventListener('contextmenu', handler)
    }

    window.addEventListener('contextmenu', handler)
    return () => window.removeEventListener('contextmenu', handler)
  }, [browser, embedded, runtime, t])

  return (
    <UiProvider
      notices={runtime.notices}
      overlay={runtime.overlays}
      contextMenu={runtime.contextMenu}
      editAction={runtime.editAction}
    >
      <MarkdownTheme dark={dark}>
        <div
          ref={embedded ? embeddedShellRef : frameRef}
          data-app-shell
          className={clsx(
            styles.frame,
            runtime.platform === 'desktop' && !embedded && styles.desktop
          )}
        >
          {isMobile ? (
            <MobileSider />
          ) : (
            <div
              ref={siderGroupRef}
              style={
                {
                  display: 'contents',
                  '--sider-width': formatSiderWidth(storedSiderWidth),
                } as CSSProperties
              }
            >
              <Sider collapsed={siderMode !== 'expanded'} resizing={siderResizing} />
              {siderMode === 'expanded' ? (
                <SiderResizer
                  width={storedSiderWidth}
                  embedded={embedded}
                  onPreviewWidth={handlePreviewSiderWidth}
                />
              ) : null}
              {showToolbar ? (
                <SiderToolbar
                  siderMode={lastToolbarModeRef.current}
                  exiting={toolbarExiting}
                  resizing={siderResizing}
                  onSetCollapsed={runtime.layout.setSiderCollapsed}
                />
              ) : null}
            </div>
          )}
          <main className={styles.main}>
            <ChatSaveBanner />
            <div className={styles.content}>
              <AppErrorBoundary resetKey={activeId}>
                <ChatMain siderMode={siderMode} />
              </AppErrorBoundary>
            </div>
          </main>
          <RightPanel />
        </div>
        {runtime.usesNativeSettingsWindow ? null : <SettingsDialog />}
        <ContextMenuHost />
        {embedded ? null : <ToastViewport />}
      </MarkdownTheme>
    </UiProvider>
  )
}
