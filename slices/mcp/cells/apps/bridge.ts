import {
  INLINE_APP_MAX_HEIGHT,
  INLINE_APP_MIN_HEIGHT,
  evaluateToolApproval,
  isSafeExternalLink,
  type McpAppEmbedData,
  type McpClientPort,
} from '../../kernel/index.js'

const FOLLOW_UP_COOLDOWN_MS = 2000

export type McpAppHostContext = {
  readonly theme: 'light' | 'dark'
  readonly displayMode: 'inline' | 'panel'
  readonly locale: string
  readonly styles: { readonly variables: Readonly<Record<string, string>> }
}

export type McpAppBridgeCallbacks = {
  readonly postToGuest: (message: Record<string, unknown>) => void
  readonly onSizeChange?: (height: number) => void
  readonly onDisplayModeRequest?: (mode: 'inline' | 'panel') => void
  readonly getHostContext: () => McpAppHostContext
}

/**
 * Pure JSON-RPC 2.0 `postMessage` bridge for MCP Apps (`io.modelcontextprotocol/ui`).
 * Scopes `tools/call` and `resources/read` strictly to `embed.serverId`, enforces the server's
 * approval policy on every guest tool call, and validates external links before opening.
 */
export const createMcpAppBridge = (params: {
  readonly sessionId: string
  readonly callId: string
  readonly embed: McpAppEmbedData
  readonly client: McpClientPort
  readonly callbacks: McpAppBridgeCallbacks
}) => {
  const { sessionId, callId, embed, client, callbacks } = params
  let lastFollowUpAt = 0
  let disposed = false
  const activeControllers = new Set<AbortController>()

  const replyOk = (id: unknown, result: unknown) => {
    if (!disposed) {
      callbacks.postToGuest({ jsonrpc: '2.0', id, result })
    }
  }

  const replyErr = (id: unknown, code: number, message: string) => {
    if (!disposed) {
      callbacks.postToGuest({ jsonrpc: '2.0', id, error: { code, message } })
    }
  }

  const notify = (method: string, payload: Record<string, unknown>) => {
    if (!disposed) {
      callbacks.postToGuest({ jsonrpc: '2.0', method, params: payload })
    }
  }

  const pushHostContext = () => {
    notify('ui/notifications/host-context-changed', callbacks.getHostContext())
  }

  const handleGuestMessage = async (raw: unknown): Promise<void> => {
    if (disposed || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return
    }
    const msg = raw as Record<string, unknown>
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return
    }
    const id = msg.id
    const hasId = id !== undefined && id !== null
    const reqParams =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {}

    switch (msg.method) {
      case 'ui/initialize': {
        if (hasId) {
          replyOk(id, {
            protocolVersion: '2026-07-28',
            hostInfo: { name: 'deepseek-chat', version: '0.5.0' },
            hostCapabilities: {
              openLinks: {},
              serverTools: {},
              serverResources: {},
              message: client.sendFollowUp ? {} : undefined,
              displayModes: ['inline', 'panel'],
            },
            hostContext: callbacks.getHostContext(),
          })
        }
        return
      }

      case 'ui/notifications/initialized': {
        notify('ui/notifications/tool-input', { arguments: embed.toolInput })
        notify('ui/notifications/tool-result', {
          content: embed.toolResult.content,
          ...(embed.toolResult.structuredContent !== undefined
            ? { structuredContent: embed.toolResult.structuredContent }
            : {}),
          ...(embed.toolResult.isError !== undefined ? { isError: embed.toolResult.isError } : {}),
        })
        return
      }

      case 'ui/notifications/size-changed': {
        const rawHeight = typeof reqParams.height === 'number' ? reqParams.height : NaN
        if (Number.isFinite(rawHeight) && rawHeight > 0) {
          const clamped = Math.max(
            INLINE_APP_MIN_HEIGHT,
            Math.min(INLINE_APP_MAX_HEIGHT, Math.round(rawHeight))
          )
          callbacks.onSizeChange?.(clamped)
        }
        return
      }

      case 'ui/open-link': {
        const url = typeof reqParams.url === 'string' ? reqParams.url.trim() : ''
        if (!isSafeExternalLink(url)) {
          if (hasId) {
            replyErr(id, -32602, 'Only http:// and https:// URLs can be opened')
          }
          return
        }
        try {
          await client.openExternal(url)
          if (hasId) {
            replyOk(id, { opened: true })
          }
        } catch (error) {
          if (hasId) {
            replyErr(id, -32000, error instanceof Error ? error.message : String(error))
          }
        }
        return
      }

      case 'ui/request-display-mode': {
        const mode = reqParams.mode === 'panel' ? 'panel' : 'inline'
        if (mode === 'panel') {
          client.openAppInPanel(sessionId, callId, embed)
        } else {
          callbacks.onDisplayModeRequest?.('inline')
        }
        if (hasId) {
          replyOk(id, { mode })
        }
        return
      }

      case 'ui/message': {
        if (!client.sendFollowUp) {
          if (hasId) {
            replyErr(id, -32601, 'Host does not support follow-up messages here')
          }
          return
        }
        const now = Date.now()
        if (now - lastFollowUpAt < FOLLOW_UP_COOLDOWN_MS) {
          if (hasId) {
            replyErr(id, -32000, 'Please wait a moment before sending another message')
          }
          return
        }
        const rawContent = reqParams.content
        const text =
          typeof rawContent === 'string'
            ? rawContent.trim()
            : rawContent &&
                typeof rawContent === 'object' &&
                typeof (rawContent as { text?: unknown }).text === 'string'
              ? (rawContent as { text: string }).text.trim()
              : ''
        if (!text) {
          if (hasId) {
            replyErr(id, -32602, 'Message text cannot be empty')
          }
          return
        }
        lastFollowUpAt = now
        const sent = client.sendFollowUp(sessionId, text)
        if (hasId) {
          replyOk(id, { accepted: sent })
        }
        return
      }

      case 'ui/update-model-context': {
        if (hasId) {
          replyOk(id, { accepted: true })
        }
        return
      }

      case 'tools/call': {
        const toolName = typeof reqParams.name === 'string' ? reqParams.name.trim() : ''
        const args =
          reqParams.arguments &&
          typeof reqParams.arguments === 'object' &&
          !Array.isArray(reqParams.arguments)
            ? (reqParams.arguments as Record<string, unknown>)
            : {}
        if (!toolName) {
          if (hasId) {
            replyErr(id, -32602, 'Tool name is required')
          }
          return
        }
        const server = client.getServers().find((s) => s.id === embed.serverId)
        const runtime = client.getRuntime(embed.serverId)
        if (!server || !server.enabled || runtime.phase !== 'ready') {
          if (hasId) {
            replyErr(id, -32000, 'Originating MCP server is not connected')
          }
          return
        }
        const spec = runtime.tools.find((t) => t.name === toolName)
        if (!spec || server.disabledTools.includes(toolName)) {
          if (hasId) {
            replyErr(id, -32602, `Tool "${toolName}" is not available on ${server.name}`)
          }
          return
        }
        const controller = new AbortController()
        activeControllers.add(controller)
        try {
          const check = evaluateToolApproval({
            policy: server.approvalPolicy,
            annotations: spec.annotations,
            grantedForSession: client.isToolGrantedForSession(sessionId, server.id, toolName),
          })
          if (check.decision === 'ask') {
            const decision = await client.requestApproval({
              sessionId,
              serverId: server.id,
              serverName: server.name,
              toolName,
              toolTitle: spec.title || spec.annotations?.title || toolName,
              arguments: args,
              allowSessionGrant: check.allowSessionGrant,
              signal: controller.signal,
            })
            if (decision === 'deny' || decision === 'aborted') {
              if (hasId) {
                replyErr(id, -32000, 'Tool call declined by user')
              }
              return
            }
          }
          const exec = await client.executeTool({
            sessionId,
            serverId: server.id,
            toolName,
            arguments: args,
            signal: controller.signal,
          })
          if (!exec.outcome) {
            if (hasId) {
              replyErr(id, -32000, exec.error ?? 'Tool execution did not complete')
            }
            return
          }
          if (hasId) {
            replyOk(id, {
              content: exec.outcome.content,
              ...(exec.outcome.structuredContent !== undefined
                ? { structuredContent: exec.outcome.structuredContent }
                : {}),
              isError: exec.outcome.isError,
            })
          }
        } finally {
          activeControllers.delete(controller)
        }
        return
      }

      case 'resources/read': {
        const uri = typeof reqParams.uri === 'string' ? reqParams.uri.trim() : ''
        if (!uri) {
          if (hasId) {
            replyErr(id, -32602, 'Resource URI is required')
          }
          return
        }
        try {
          const result = await client.readResource(embed.serverId, uri)
          if (hasId) {
            replyOk(id, result)
          }
        } catch (error) {
          if (hasId) {
            replyErr(id, -32000, error instanceof Error ? error.message : String(error))
          }
        }
        return
      }

      default: {
        if (hasId) {
          replyErr(id, -32601, `Unsupported host method: ${msg.method}`)
        }
      }
    }
  }

  const teardown = () => {
    if (disposed) {
      return
    }
    notify('ui/resource-teardown', {})
    disposed = true
    for (const ctrl of activeControllers) {
      ctrl.abort()
    }
    activeControllers.clear()
  }

  return {
    handleGuestMessage,
    pushHostContext,
    teardown,
  }
}
