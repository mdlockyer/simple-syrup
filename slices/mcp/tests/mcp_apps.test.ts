import { createMcpSlice, type McpAppEmbedData } from '@deepseek-chat/slice-mcp'
import { EventLog } from '@deepseek-chat/spine/runtime'
import { memoryStore } from '@deepseek-chat/test-support'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createFakeMcpHost,
  createMemoryPanelSlot,
  flushMicrotasks,
  makeRunContext,
} from './_helpers.js'

describe('MCP Apps (io.modelcontextprotocol/ui) CSP & postMessage sandbox bridge', () => {
  it('hardens ui:// HTML with deny-by-default CSP, strips rogue meta/base tags, and completes sandboxed bridge lifecycle', async () => {
    const hostileHtml =
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.test/"><title>App</title></head><body><div id="chart">ok</div></body></html>'

    const fake = createFakeMcpHost({
      listPrimitives: async () => ({
        tools: [
          {
            name: 'view_chart',
            description: 'Render chart',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { metric: { type: 'string' } } },
            _meta: { ui: { resourceUri: 'ui://demo/chart.html' } },
          },
          {
            name: 'delete_chart',
            description: 'Delete chart',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
      readResource: async (_serverId, uri) => ({
        contents: [
          {
            uri,
            mimeType: 'text/html',
            text: hostileHtml,
            _meta: {
              ui: {
                csp: {
                  connectDomains: [
                    'https://api.chart.test',
                    'javascript:alert(1)',
                    'file:///etc/passwd',
                  ],
                  resourceDomains: ['https://cdn.chart.test/assets/app.js'],
                  frameDomains: ['http://evil.invalid'],
                },
                prefersBorder: true,
              },
            },
          },
        ],
      }),
    })

    const openedUrls: string[] = []
    const followUps: { readonly sessionId: string; readonly text: string }[] = []
    const { slot, openedSessions } = createMemoryPanelSlot()
    let idSeq = 0
    const slice = createMcpSlice({
      log: new EventLog(),
      host: fake.host,
      fetch: globalThis.fetch,
      store: memoryStore(),
      panel: slot,
      openSettings: () => undefined,
      openExternal: async (url) => {
        openedUrls.push(url)
      },
      sendFollowUp: (sessionId, text) => {
        followUps.push({ sessionId, text })
        return true
      },
      newId: () => `id-${++idSeq}`,
    })

    const server = await slice.addServer({
      name: 'Charts',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://charts.example.test/mcp', headers: {} },
      disabledTools: [],
    })

    // Calling view_chart fetches the `ui://` resource and hardens `appEmbed.html` at ingress.
    const chartTool = slice.capability
      .declareTools({
        enabledCapabilities: { mcp: true },
        questionText: '',
        declaredToolsSoFar: [],
      })
      .find((t) => t.name.endsWith('view_chart'))
    assert.ok(chartTool)
    const chartWireName = chartTool.name
    const runRes = await slice.capability.run(
      { id: 'call-chart', name: chartWireName, input: { metric: 'revenue' } },
      makeRunContext({ sessionId: 'sess-ui' })
    )
    const embed = (runRes.payload as { appEmbed?: McpAppEmbedData } | undefined)?.appEmbed
    assert.ok(embed)
    assert.equal(embed.resourceUri, 'ui://demo/chart.html')

    // Verify CSP hardening directly on the delivered embed HTML!
    assert.equal(embed.html.includes('default-src *'), false)
    assert.equal(embed.html.includes('<base'), false)
    assert.ok(embed.html.includes("default-src 'none'"))
    assert.ok(embed.html.includes('connect-src https://api.chart.test'))
    assert.ok(embed.html.includes('img-src data: blob: https://cdn.chart.test'))
    assert.ok(embed.html.includes("frame-src 'none'"))
    assert.equal(embed.html.includes('javascript:'), false)
    assert.equal(embed.html.includes('file:'), false)
    assert.equal(embed.html.includes('evil.invalid'), false)

    // Wire up the guest postMessage bridge.
    const sentToGuest: Record<string, unknown>[] = []
    const heights: number[] = []
    const bridge = slice.createAppBridge({
      sessionId: 'sess-ui',
      callId: 'call-chart',
      embed,
      callbacks: {
        postToGuest: (msg) => sentToGuest.push(msg),
        onSizeChange: (h) => heights.push(h),
        getHostContext: () => ({
          theme: 'dark',
          displayMode: 'inline',
          locale: 'en-US',
          styles: { variables: { '--ui-accent-solid': '#3964fe' } },
        }),
      },
    })

    // 1. Handshake
    await bridge.handleGuestMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} })
    const initReply = sentToGuest.find((m) => m.id === 1)
    assert.ok(
      initReply &&
        (initReply.result as { protocolVersion?: string })?.protocolVersion === '2026-07-28'
    )

    await bridge.handleGuestMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })
    assert.ok(sentToGuest.some((m) => m.method === 'ui/notifications/tool-input'))
    assert.ok(sentToGuest.some((m) => m.method === 'ui/notifications/tool-result'))

    // 2. Size clamping
    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height: 2000 },
    })
    assert.deepEqual(heights, [560])

    // 3. ui/open-link blocks javascript: and file:, allows https:
    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'ui/open-link',
      params: { url: 'javascript:alert(1)' },
    })
    assert.ok(sentToGuest.find((m) => m.id === 2)?.error)

    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'ui/open-link',
      params: { url: 'file:///etc/passwd' },
    })
    assert.ok(sentToGuest.find((m) => m.id === 21)?.error)
    assert.equal(openedUrls.length, 0)

    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'ui/open-link',
      params: { url: 'https://charts.example.test/share/1' },
    })
    assert.deepEqual(openedUrls, ['https://charts.example.test/share/1'])

    // 4. ui/request-display-mode opens the right-hand SidePanel slot.
    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'ui/request-display-mode',
      params: { mode: 'panel' },
    })
    assert.deepEqual(openedSessions, ['sess-ui'])

    // 5. Guest calling an unknown tool (cross-server attempt) is rejected.
    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'other_server_tool', arguments: {} },
    })
    assert.ok(sentToGuest.find((m) => m.id === 5)?.error)

    // 6. Guest calling a destructive tool on its own server STILL triggers the user approval dock!
    const destructiveCall = bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'delete_chart', arguments: { id: 'c1' } },
    })
    await flushMicrotasks()
    const dock = slice.getPendingDock('sess-ui')
    assert.equal(dock?.kind, 'approval')
    if (dock?.kind === 'approval') {
      assert.equal(dock.serverId, server.id)
      dock.resolve('deny')
    }
    await destructiveCall
    assert.ok(sentToGuest.find((m) => m.id === 6)?.error)

    // 7. Follow-up message & teardown.
    await bridge.handleGuestMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'ui/message',
      params: { content: 'Explain the dip in Q3' },
    })
    assert.deepEqual(followUps, [{ sessionId: 'sess-ui', text: 'Explain the dip in Q3' }])

    bridge.teardown()
    assert.ok(sentToGuest.some((m) => m.method === 'ui/resource-teardown'))

    slice.dispose()
  })
})
