import type { ToolStepPresenter } from '@deepseek-chat/lib-tools'
import {
  IconAppWindowOutline14,
  IconAppWindowOutline16,
  IconButton,
  IconCloseOutline16,
  IconPanelExpandOutline14,
  IconRefreshOutline16,
  PanelHeader,
} from '@deepseek-chat/lib-ui'
import { useLocale } from '@deepseek-chat/spine/i18n'
import type { PanelSlot } from '@deepseek-chat/spine/ports'
import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  INLINE_APP_MIN_HEIGHT,
  buildMcpAppCsp,
  injectMcpAppCsp,
  mcpMessages,
  type McpAppEmbedData,
  type McpClientPort,
  type McpToolResultPayload,
} from '../../kernel/index.js'
import { createMcpAppBridge, type McpAppHostContext } from './bridge.js'
import styles from './McpAppFrame.module.css'

const CSS_TOKEN_EXPORTS = [
  '--ui-surface-canvas',
  '--ui-surface-raised-1',
  '--ui-surface-overlay',
  '--ui-text-primary',
  '--ui-text-secondary',
  '--ui-text-muted',
  '--ui-border-default',
  '--ui-accent-solid',
  '--ui-accent-text',
  '--ui-font-sans',
  '--ui-font-mono',
  '--ui-radius-md',
] as const

const readHostThemeVariables = (): {
  readonly theme: 'light' | 'dark'
  readonly variables: Record<string, string>
} => {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { theme: 'light', variables: {} }
  }
  const root = document.documentElement
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light'
  const computed = getComputedStyle(root)
  const variables: Record<string, string> = {}
  for (const name of CSS_TOKEN_EXPORTS) {
    const val = computed.getPropertyValue(name).trim()
    if (val) {
      variables[name] = val
    }
  }
  return { theme, variables }
}

const McpAppSandboxFrame = ({
  sessionId,
  callId,
  embed,
  client,
  displayMode,
  reloadNonce,
  onSizeChange,
}: {
  sessionId: string
  callId: string
  embed: McpAppEmbedData
  client: McpClientPort
  displayMode: 'inline' | 'panel'
  reloadNonce: number
  onSizeChange?: (height: number) => void
}) => {
  const locale = useLocale()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const securedHtml = useMemo(() => injectMcpAppCsp(embed.html, embed.csp), [embed.html, embed.csp])
  const cspHeader = useMemo(() => buildMcpAppCsp(embed.csp), [embed.csp])
  const [stagedUrl, setStagedUrl] = useState<string | null>(null)

  useEffect(() => {
    const stage = client.stageAppHtml
    if (!stage) {
      setStagedUrl(null)
      return
    }
    let cancelled = false
    void stage(securedHtml, cspHeader)
      .then((url) => {
        if (!cancelled) {
          setStagedUrl(url)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStagedUrl(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [client.stageAppHtml, cspHeader, reloadNonce, securedHtml])

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) {
      return
    }
    const bridge = createMcpAppBridge({
      sessionId,
      callId,
      embed,
      client,
      callbacks: {
        postToGuest: (msg) => {
          iframe.contentWindow?.postMessage(msg, '*')
        },
        onSizeChange,
        onDisplayModeRequest: (mode) => {
          if (mode === 'inline') {
            client.closeAppPanel(sessionId)
          }
        },
        getHostContext: (): McpAppHostContext => {
          const { theme, variables } = readHostThemeVariables()
          return { theme, displayMode, locale, styles: { variables } }
        },
      },
    })

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) {
        return
      }
      void bridge.handleGuestMessage(event.data)
    }
    window.addEventListener('message', onMessage)

    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => bridge.pushHostContext())
        : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })

    return () => {
      window.removeEventListener('message', onMessage)
      observer?.disconnect()
      bridge.teardown()
    }
  }, [callId, client, displayMode, embed, locale, onSizeChange, reloadNonce, sessionId, stagedUrl])

  if (client.stageAppHtml && !stagedUrl) {
    return null
  }

  return (
    <iframe
      key={`${reloadNonce}:${stagedUrl ?? 'srcdoc'}`}
      ref={iframeRef}
      title={`${embed.serverName} ${embed.toolTitle}`}
      sandbox="allow-scripts allow-forms"
      src={stagedUrl ?? undefined}
      srcDoc={stagedUrl ? undefined : securedHtml}
      className={clsx(styles.iframe, displayMode === 'panel' && styles.iframePanel)}
    />
  )
}

export const createMcpAppsViews = (client: McpClientPort, panel: PanelSlot) => {
  const InlineAppCard: NonNullable<ToolStepPresenter['renderMessageEmbed']> = ({
    sessionId,
    call,
    result,
  }) => {
    const t = mcpMessages.useTranslate()
    const payload = result.payload as McpToolResultPayload | undefined
    const embed = payload?.appEmbed
    const [height, setHeight] = useState(320)
    const [reloadNonce, setReloadNonce] = useState(0)

    if (!embed) {
      return null
    }

    return (
      <div
        className={clsx(
          styles.inlineCard,
          embed.prefersBorder === false && styles.inlineCardBorderless
        )}
      >
        <div className={styles.inlineHeader}>
          <div className={styles.inlineMeta}>
            <span className={styles.inlineIcon} aria-hidden="true">
              <IconAppWindowOutline14 />
            </span>
            <span className={styles.inlineTitle}>{embed.toolTitle}</span>
            <span className={styles.inlineServer}>{embed.serverName}</span>
          </div>
          <div className={styles.inlineActions}>
            <IconButton
              size="xs"
              icon={<IconRefreshOutline16 />}
              tooltip={t('mcpAppReload')}
              onClick={() => setReloadNonce((n) => n + 1)}
            />
            <IconButton
              size="xs"
              icon={<IconPanelExpandOutline14 />}
              tooltip={t('mcpAppExpand')}
              onClick={() => client.openAppInPanel(sessionId, call.id, embed)}
            />
          </div>
        </div>
        <div
          className={styles.inlineStage}
          style={{ height: `${Math.max(INLINE_APP_MIN_HEIGHT, height)}px` }}
        >
          <McpAppSandboxFrame
            sessionId={sessionId}
            callId={call.id}
            embed={embed}
            client={client}
            displayMode="inline"
            reloadNonce={reloadNonce}
            onSizeChange={setHeight}
          />
        </div>
      </div>
    )
  }

  const HeaderToggle = ({ sessionId }: { readonly sessionId: string }) => {
    const t = mcpMessages.useTranslate()
    const activeApp = useSyncExternalStore(
      client.subscribe,
      () => client.getActiveApp(sessionId),
      () => client.getActiveApp(sessionId)
    )
    const open = panel.useLayout(() => panel.isOpen(sessionId))
    if (!activeApp) {
      return null
    }
    return (
      <IconButton
        size="sm"
        tone={open ? 'primary' : 'tertiary'}
        aria-pressed={open}
        icon={<IconAppWindowOutline16 />}
        tooltip={t('mcpAppHeaderTooltip')}
        tooltipPlacement="bottom"
        onClick={() => {
          if (open) {
            panel.close(sessionId)
          } else {
            panel.open(sessionId)
          }
        }}
      />
    )
  }

  const AppPanel = () => {
    const t = mcpMessages.useTranslate()
    const sessionId = panel.useLayout((layout) => layout.activeSessionId)
    const activeApp = useSyncExternalStore(
      client.subscribe,
      () => (sessionId ? client.getActiveApp(sessionId) : undefined),
      () => (sessionId ? client.getActiveApp(sessionId) : undefined)
    )
    const [reloadNonce, setReloadNonce] = useState(0)

    if (!sessionId || !activeApp) {
      return null
    }
    const { embed, callId } = activeApp

    return (
      <div className={styles.panelRoot}>
        <PanelHeader
          leading={
            <span className={styles.panelIcon} aria-hidden="true">
              <IconAppWindowOutline16 />
            </span>
          }
          title={embed.toolTitle}
          subtitle={embed.serverName}
          actions={
            <>
              <IconButton
                size="xs"
                icon={<IconRefreshOutline16 />}
                tooltip={t('mcpAppReload')}
                tooltipPlacement="bottom"
                onClick={() => setReloadNonce((n) => n + 1)}
              />
              <IconButton
                size="xs"
                icon={<IconCloseOutline16 />}
                tooltip={t('mcpAppClose')}
                tooltipPlacement="bottom"
                onClick={() => panel.close(sessionId)}
              />
            </>
          }
        />
        <div className={styles.panelStage}>
          <McpAppSandboxFrame
            sessionId={sessionId}
            callId={callId}
            embed={embed}
            client={client}
            displayMode="panel"
            reloadNonce={reloadNonce}
          />
        </div>
      </div>
    )
  }

  return {
    InlineAppCard,
    HeaderToggle,
    AppPanel,
  }
}
