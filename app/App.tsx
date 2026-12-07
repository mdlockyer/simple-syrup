import { MarkdownTheme } from '@simple-syrup/lib-markdown'
import {
  ContextMenuHost,
  ToastViewport,
  UiProvider,
  useIsMobile,
  usePresence,
} from '@simple-syrup/lib-ui'
import type { SiderMode } from '@simple-syrup/slice-conversations'
import { PANEL_DURATION_MS } from '@simple-syrup/spine/design'
import { useLocale } from '@simple-syrup/spine/i18n'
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

/** Pure App Shell component bound to the nearest `<AppRuntimeProvider>`. */
export const App = () => {
  const runtime = useAppRuntime()
  const { browser, conversations, preferences, providers } = runtime.slices
  const FirstRun = providers.FirstRun
  const { ChatMain, ChatSaveBanner, ChatSearchDialog, MobileSider, Sider, SiderToolbar } =
    conversations

  const isMobile = useIsMobile()
  const dark = useRuntimeTheme(preferences) === 'dark'
  const locale = useLocale()
  const t = useTranslate()
  const siderLayoutMode = runtime.layout.useStore((state) => state.mode)
  const storedSiderWidth = runtime.layout.useStore((state) => state.width)
  const siderResizing = runtime.layout.useStore((state) => state.resizing)
  const siderGroupRef = useRef<HTMLDivElement>(null)
  const formatSiderWidth = (width: number) => `min(${width}px, calc(100vw - 360px))`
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
    [runtime.layout]
  )
  const siderMode: SiderMode = isMobile ? 'absent' : siderLayoutMode
  // The toolbar fades out when the last chat is deleted; it keeps showing the mode it had.
  const lastToolbarModeRef = useRef<'collapsed' | 'expanded'>('collapsed')
  if (siderMode !== 'absent') {
    lastToolbarModeRef.current = siderMode
  }
  const activeId = conversations.useActiveSessionId()
  const needsModel = runtime.useNeedsModel()
  const { mounted: showToolbar, exiting: toolbarExiting } = usePresence(
    siderMode !== 'absent',
    PANEL_DURATION_MS
  )

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = t('appName')
  }, [locale, t])

  conversations.useChatLifecycle()

  useEffect(() => (browser ? browser.start() : undefined), [browser])

  useEffect(() => {
    const dispatchAction = (action: AppShortcutAction) => {
      const currentActiveId = conversations.getState().activeId
      switch (action) {
        case 'open-settings':
          runtime.settings.openFromShortcut()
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
          if (currentActiveId && browser) {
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
      const matched = matchAppShortcut(event)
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
  }, [browser, conversations, runtime, t])

  useEffect(() => {
    const handler = createFallbackContextMenuHandler({
      coordinator: runtime.contextMenu,
      notices: runtime.notices,
      editAction: runtime.editAction,
      openInApp: browser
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

    window.addEventListener('contextmenu', handler)
    return () => window.removeEventListener('contextmenu', handler)
  }, [browser, runtime, t])

  return (
    <UiProvider
      notices={runtime.notices}
      overlay={runtime.overlays}
      contextMenu={runtime.contextMenu}
      editAction={runtime.editAction}
    >
      <MarkdownTheme dark={dark}>
        <div data-app-shell className={styles.frame}>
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
                <SiderResizer width={storedSiderWidth} onPreviewWidth={handlePreviewSiderWidth} />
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
                {FirstRun ? (
                  <FirstRun needsModel={needsModel} chatOpen={activeId !== null}>
                    <ChatMain siderMode={siderMode} />
                  </FirstRun>
                ) : (
                  <ChatMain siderMode={siderMode} />
                )}
              </AppErrorBoundary>
            </div>
          </main>
          <RightPanel />
        </div>
        <ChatSearchDialog />
        <SettingsDialog />
        <ContextMenuHost />
        <ToastViewport />
      </MarkdownTheme>
    </UiProvider>
  )
}
