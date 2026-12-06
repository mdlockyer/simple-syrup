import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { PanelLayout, PanelSlot } from '@simple-syrup/spine/ports'
import type { BrowserControlTakenOver } from '@simple-syrup/spine/facts/browser'
import type {
  ActiveSessionChanged,
  ReplyLifecycleChanged,
  SessionDeleted,
  SessionHistoryReplaced,
} from '@simple-syrup/spine/facts/session'
import { memoryStore } from '@simple-syrup/test-support'
import { EventLog } from '@simple-syrup/spine/runtime'
import {
  createBrowserSlice,
  type BrowserHost,
  type BrowserTabStatePayload,
} from '@simple-syrup/slice-browser'

// ---------- helpers & fakes ----------

const isHttp = (value: string): boolean => {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

const seededBrowser = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SNAPSHOT = {
  ok: true,
  url: 'https://example.com/',
  title: 'Example',
  readyState: 'complete',
  scroll: { x: 0, y: 0, width: 800, height: 600, viewportWidth: 800, viewportHeight: 600 },
  focused: null,
  totalInteractiveCount: 0,
  elements: [],
  pageText: 'Hello page',
}

type AsyncFn = new (body: string) => () => Promise<string>
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as AsyncFn

/** Deterministic zero-delay scheduler for slice timers that still honors AbortSignal. */
const instantWait = (_ms: number, signal: AbortSignal): Promise<void> => {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearImmediate(id)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const id = setImmediate(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const flush = async () => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Desktop host double: records IPC calls; pages load cleanly after navigation. */
const fakeHost = () => {
  const calls: { name: string; args: unknown[] }[] = []
  const scripts: { tabId: string; script: string; isolated: boolean }[] = []
  const stateHandlers = new Set<(p: BrowserTabStatePayload) => void>()
  const lastActive: { tabId: string | null; visible: boolean | null } = {
    tabId: null,
    visible: null,
  }
  let onDriverEval: ((tabId: string, script: string) => string | Promise<string>) | null = null

  const record =
    (name: string, result: unknown = undefined) =>
    (...args: unknown[]) => {
      calls.push({ name, args })
      return Promise.resolve(result)
    }

  const host: BrowserHost = {
    setOptions: record('setOptions') as BrowserHost['setOptions'],
    createTab: record('createTab') as BrowserHost['createTab'],
    closeTab: record('closeTab') as BrowserHost['closeTab'],
    setActiveTab: (tabId, bounds, visible, zoom) => {
      calls.push({ name: 'setActiveTab', args: [tabId, bounds, visible, zoom] })
      lastActive.tabId = tabId
      lastActive.visible = visible
      return Promise.resolve()
    },
    setBounds: record('setBounds') as BrowserHost['setBounds'],
    setZoom: (tabId, zoom) => {
      calls.push({ name: 'setZoom', args: [tabId, zoom] })
      return Promise.resolve(zoom)
    },
    setVisible: (visible) => {
      calls.push({ name: 'setVisible', args: [visible] })
      lastActive.visible = visible
      return Promise.resolve()
    },
    navigate: (tabId, url, initiator) => {
      calls.push({ name: 'navigate', args: [tabId, url, initiator] })
      queueMicrotask(() => {
        for (const handler of stateHandlers) {
          handler({
            tabId,
            url,
            title: 'Example',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
          })
        }
      })
      return Promise.resolve(url)
    },
    history: record('history') as BrowserHost['history'],
    getState: record('getState', {
      url: '',
      canGoBack: false,
      canGoForward: false,
    }) as BrowserHost['getState'],
    evalJs: async (tabId, script, isolated) => {
      scripts.push({ tabId, script, isolated })
      if (!isolated) {
        return new AsyncFunction(script)()
      }
      if (onDriverEval) {
        return onDriverEval(tabId, script)
      }
      return JSON.stringify(SNAPSHOT)
    },
    takeSnapshot: record('takeSnapshot', {
      dataUrl: 'data:image/png;base64,AA',
      width: 1,
      height: 1,
    }) as BrowserHost['takeSnapshot'],
    clearData: record('clearData') as BrowserHost['clearData'],
    openDevtools: record('openDevtools') as BrowserHost['openDevtools'],
    onState: (handler) => {
      stateHandlers.add(handler)
      return () => {
        stateHandlers.delete(handler)
      }
    },
    onNewTabRequested: () => () => {},
    onNavigationBlocked: () => () => {},
    onDownloadBlocked: () => () => {},
  }
  const emitState = (payload: BrowserTabStatePayload) => {
    for (const handler of stateHandlers) {
      handler(payload)
    }
  }
  const named = (name: string) => calls.filter((call) => call.name === name)
  const setDriverEval = (
    fn: ((tabId: string, script: string) => string | Promise<string>) | null
  ) => {
    onDriverEval = fn
  }
  return { host, calls, scripts, lastActive, named, emitState, setDriverEval }
}

/** Right-panel fake implementing PanelSlot rules (one kind per chat, open animation). */
const fakePanel = () => {
  const shown = new Map<string, 'browser' | 'other'>()
  let layout: PanelLayout = {
    activeSessionId: null,
    animating: false,
    resizing: false,
    overlayLocked: false,
    width: 540,
  }
  const listeners = new Set<() => void>()
  const update = (next: Partial<PanelLayout>) => {
    layout = { ...layout, ...next }
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const slot: PanelSlot = {
    useStageSize: () => null,
    setStageSize: () => {},
    setResizing: (resizing) => update({ resizing }),
    isResizing: () => layout.resizing,
    isOpen: (sessionId) => sessionId !== null && shown.get(sessionId) === 'browser',
    open: (sessionId) => {
      const wasEmpty = !shown.has(sessionId)
      shown.set(sessionId, 'browser')
      update(wasEmpty && layout.activeSessionId === sessionId ? { animating: true } : {})
    },
    reveal: (sessionId) => {
      if (shown.has(sessionId)) {
        return
      }
      shown.set(sessionId, 'browser')
      update(layout.activeSessionId === sessionId ? { animating: true } : {})
    },
    close: (sessionId) => {
      if (shown.get(sessionId) === 'browser') {
        shown.delete(sessionId)
        update(layout.activeSessionId === sessionId ? { animating: false } : {})
      }
    },
    setAnimating: (animating) => update({ animating }),
    getLayout: () => layout,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    useLayout: (select) => select(layout),
  }
  return {
    slot,
    setActive: (sessionId: string | null) => {
      const isShown = (id: string | null) => id !== null && shown.has(id)
      const animating = isShown(layout.activeSessionId) !== isShown(sessionId)
      update({ activeSessionId: sessionId, animating })
    },
    finishAnimation: () => update({ animating: false }),
    setOverlayLocked: (overlayLocked: boolean) => update({ overlayLocked }),
    showOther: (sessionId: string) => {
      shown.set(sessionId, 'other')
      update({})
    },
  }
}

let counter = 0
const setup = (
  options: {
    store?: ReturnType<typeof memoryStore>
    wait?: (ms: number, signal: AbortSignal) => Promise<void>
  } = {}
) => {
  const host = fakeHost()
  const panel = fakePanel()
  const log = new EventLog()
  const opened: string[] = []
  const browser = createBrowserSlice({
    log,
    host: host.host,
    panel: panel.slot,
    store: options.store ?? memoryStore(),
    openExternal: async (url) => {
      opened.push(url)
    },
    newId: () => `id${++counter}`,
    wait: options.wait ?? instantWait,
  })
  const activate = (sessionId: string | null) => {
    panel.setActive(sessionId)
    log.publishSticky<ActiveSessionChanged>('unit', { type: 'ActiveSessionChanged', sessionId })
  }
  return { browser, host, panel, log, opened, activate }
}

const signal = () => new AbortController().signal

const withVisiblePage = async (
  options: { wait?: (ms: number, signal: AbortSignal) => Promise<void> } = {}
) => {
  const env = setup(options)
  env.browser.start()
  env.activate('s1')
  await env.browser.openUrl('https://example.com/', { initiator: 'model' })
  env.panel.finishAnimation()
  await flush()
  return env
}

// ---------- tests ----------

describe('browser: tool declaration', () => {
  it('declares all eleven browser tools only when enabled', () => {
    const { browser } = setup()
    const names = browser.declareTools({ enabled: true }).map((tool) => tool.name)

    assert.deepEqual(names.sort(), [
      'browser_click',
      'browser_eval',
      'browser_navigate',
      'browser_observe',
      'browser_press_key',
      'browser_scroll',
      'browser_select',
      'browser_set_viewport',
      'browser_tabs',
      'browser_type',
      'browser_wait',
    ])
    assert.deepEqual(browser.declareTools({ enabled: false }), [])
    assert.equal(browser.handles('browser_click'), true)
    assert.equal(browser.handles('web_search'), false)
    browser.dispose()
  })
})

describe('browser: per-chat ownership and tabs', () => {
  it('cannot open the panel or create tabs on the new-chat screen', async () => {
    const { browser, activate } = setup()
    activate(null)

    assert.equal(await browser.openPanel(), false)
    await assert.rejects(() => browser.tabs.create('about:blank'))
    browser.dispose()
  })

  it('keeps tabs, open state, and active tab separate per chat', async () => {
    const { browser, activate } = setup()
    activate('a')
    assert.equal(await browser.openPanel('a'), true)
    const firstA = browser.getSession('a').tabs[0]
    assert.ok(firstA, 'opening an empty panel creates a blank tab')
    const secondA = await browser.tabs.create('about:blank', { sessionId: 'a', activate: true })

    activate('b')
    assert.deepEqual(browser.getSession('b'), { panelOpen: false, tabs: [], activeTabId: null })
    assert.equal(browser.getSession('a').panelOpen, true)
    assert.equal(browser.getSession('a').tabs.length, 2)
    assert.equal(browser.getSession('a').activeTabId, secondA.id)

    await browser.openPanel('b')
    assert.notEqual(browser.getSession('b').tabs[0]?.id, firstA.id)
    browser.dispose()
  })

  it('activates the neighbour when the active tab closes, and closes the panel with the last tab', async () => {
    const { browser, activate } = setup()
    activate('s')
    await browser.openPanel('s')
    const first = browser.getSession('s').tabs[0]
    assert.ok(first)
    const second = await browser.tabs.create('about:blank', { sessionId: 's', activate: true })

    await browser.tabs.close(second.id)
    assert.equal(browser.getSession('s').activeTabId, first.id)
    assert.equal(browser.getSession('s').panelOpen, true)

    await browser.tabs.close(first.id)
    assert.deepEqual(browser.getSession('s'), { panelOpen: false, tabs: [], activeTabId: null })
    browser.dispose()
  })

  it("activates the tab that takes the closed active tab's place", async () => {
    const { browser, activate } = setup()
    activate('s')
    await browser.openPanel('s')
    const middle = await browser.tabs.create('about:blank', { sessionId: 's', activate: true })
    const last = await browser.tabs.create('about:blank', { sessionId: 's', activate: false })

    await browser.tabs.close(middle.id)
    assert.equal(browser.getSession('s').activeTabId, last.id)
    browser.dispose()
  })
})

describe('browser: native webview visibility', () => {
  it('shows the page once the panel is open, settled, and showing a loaded tab', async () => {
    const { host, browser } = await withVisiblePage()
    assert.equal(host.lastActive.visible, true)
    browser.dispose()
  })

  it('hides while the panel opens (animates) and shows when it settles', async () => {
    const env = setup()
    env.browser.start()
    env.activate('s1')
    await env.browser.openUrl('https://example.com/', { initiator: 'model' })
    await flush()
    assert.equal(env.host.lastActive.visible, false, 'still animating open')

    env.panel.finishAnimation()
    await flush()
    assert.equal(env.host.lastActive.visible, true)
    env.browser.dispose()
  })

  it('hides while the panel is resized', async () => {
    const { host, panel, browser } = await withVisiblePage()
    panel.slot.setResizing(true)
    await flush()
    assert.equal(host.lastActive.visible, false)
    panel.slot.setResizing(false)
    await flush()
    assert.equal(host.lastActive.visible, true)
    browser.dispose()
  })

  it('hides under panel overlay lock (capturing a snapshot on lock) and shows again when released', async () => {
    const { host, panel, browser } = await withVisiblePage()
    const snapshotsBefore = host.named('takeSnapshot').length

    panel.setOverlayLocked(true)
    await flush()
    assert.equal(host.lastActive.visible, false)
    const snapshots = host.named('takeSnapshot')
    assert.ok(
      snapshots.length > snapshotsBefore,
      'captures a still snapshot when an overlay opens over a visible webview'
    )
    assert.equal(
      snapshots.at(-1)?.args[2],
      false,
      'user overlay lock snapshot must pass isModel=false so localhost pages still freeze cleanly'
    )

    panel.setOverlayLocked(false)
    await flush()
    assert.equal(host.lastActive.visible, true)
    browser.dispose()
  })

  it('publishes BrowserControlTakenOver when the user takes over control', () => {
    const { browser, log } = setup()
    const takenOver: string[] = []
    log.subscribe<BrowserControlTakenOver>('BrowserControlTakenOver', ({ fact }) => {
      takenOver.push(fact.sessionId)
    })

    browser.takeOver('s1')
    assert.deepEqual(takenOver, ['s1'])
    browser.dispose()
  })

  it('hides when the user leaves the chat, and when the panel shows something else', async () => {
    const env = await withVisiblePage()
    env.activate(null)
    await flush()
    assert.equal(env.host.lastActive.visible, false)

    env.activate('s1')
    await flush()
    assert.equal(env.host.lastActive.visible, false, 'panel animates back in')
    env.panel.finishAnimation()
    await flush()
    assert.equal(env.host.lastActive.visible, true)

    env.panel.showOther('s1')
    await flush()
    assert.equal(env.host.lastActive.visible, false)
    assert.equal(env.browser.getSession('s1').panelOpen, false, 'replaced panel counts as closed')

    const bgObserve = await env.browser.run(
      'browser_observe',
      {},
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(bgObserve.status, 'ok')
    assert.equal(env.panel.slot.isOpen('s1'), false, 'other panel was not hijacked')
    assert.equal(env.host.lastActive.visible, false, 'native webview stays hidden while displaced')
    env.browser.dispose()
  })
})

describe('browser: lifecycle facts & orphan cleanup (SPEC 5, 7)', () => {
  it('drops a deleted chat and closes its native tabs; history replacement drops all', async () => {
    const env = await withVisiblePage()
    await env.browser.openPanel('s2')
    await env.browser.openUrl('https://two.example/', { sessionId: 's2', initiator: 'model' })
    await flush()
    const tabOne = env.browser.getSession('s1').tabs[0]?.id

    env.log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    await flush()
    assert.deepEqual(env.browser.getSession('s1').tabs, [])
    assert.ok(env.host.named('closeTab').some((call) => call.args[0] === tabOne))
    assert.equal(env.browser.getSession('s2').tabs.length, 1)

    env.log.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
    await flush()
    assert.deepEqual(env.browser.getSession('s2').tabs, [])
    env.browser.dispose()
  })

  it('hides the agent cursor on ReplyLifecycleChanged settled only for the owning session', async () => {
    const env = await withVisiblePage()
    const tabId = env.browser.getSession('s1').tabs[0]?.id
    assert.ok(tabId)
    env.host.setDriverEval(() =>
      JSON.stringify({
        ...SNAPSHOT,
        moved: true,
        x: 120,
        y: 80,
        vw: 800,
        expectsNavigation: false,
      })
    )

    // A page click places the agent cursor on this tab.
    const click = await env.browser.run(
      'browser_click',
      { x: 120, y: 80 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(click.status, 'ok')

    // Started phase and unrelated sessions do not emit cursor-hide scripts.
    const scriptsBefore = env.host.scripts.length
    env.log.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId: 's1',
      messageId: 'm1',
      phase: 'started',
    })
    env.log.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId: 'other-session',
      messageId: 'm2',
      phase: 'settled',
    })
    await flush()
    assert.equal(env.host.scripts.length, scriptsBefore)

    // Settled phase for s1 hides the cursor on s1's tab.
    env.log.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId: 's1',
      messageId: 'm1',
      phase: 'settled',
    })
    await flush()
    assert.equal(env.host.scripts.length, scriptsBefore + 1)
    assert.equal(env.host.scripts.at(-1)?.tabId, tabId)
    env.browser.dispose()
  })

  it('closes an orphaned native webview immediately if its session is deleted while createTab is in flight', async () => {
    const env = setup()
    env.browser.start()
    env.activate('s1')

    let resolveCreate: (() => void) | null = null
    let createdTabId: string | null = null
    env.host.host.createTab = (opts) => {
      createdTabId = opts.tabId
      return new Promise<void>((resolve) => {
        resolveCreate = resolve
      })
    }

    const createPromise = env.browser.tabs.create('https://slow.example/', {
      sessionId: 's1',
      activate: true,
    })
    await flush()
    assert.ok(createdTabId && resolveCreate, 'createTab should be suspended in flight')

    // Delete the session while native.createTab is still unresolved.
    env.log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    await flush()

    // Once createTab resolves, controller must immediately close the orphaned native tab.
    ;(resolveCreate as () => void)()
    await createPromise.catch(() => undefined)
    await flush()

    assert.ok(
      env.host.named('closeTab').some((call) => call.args[0] === createdTabId),
      `expected orphaned native tab ${createdTabId} to be closed immediately`
    )
    env.browser.dispose()
  })
})

describe('browser: links and preferences', () => {
  it('opens links externally on the new-chat screen', async () => {
    const { browser, opened, activate } = setup()
    activate(null)
    assert.equal(await browser.openUrl('https://example.com/'), null)
    assert.deepEqual(opened, ['https://example.com/'])
    browser.dispose()
  })

  it('sends the saved localhost choice to the host on start', async () => {
    const store = memoryStore({ 'simple-syrup:browser-allow-localhost': 'true' })
    const { browser, host } = setup({ store })
    browser.start()
    await flush()
    assert.deepEqual(
      host.named('setOptions').map((call) => call.args[0]),
      [true]
    )
    browser.dispose()
  })
})

describe('browser: tool runs, framing, deltas, stale refs, and navigation settle', () => {
  it('returns page text wrapped as untrusted content', async () => {
    const { browser } = await withVisiblePage()
    const result = await browser.run('browser_observe', {}, { signal: signal(), sessionId: 's1' })

    assert.equal(result.status, 'ok')
    assert.match(
      result.text,
      /<untrusted_webpage_content[^>]*>[\s\S]*Hello page[\s\S]*<\/untrusted_webpage_content>/
    )
    assert.equal(result.meta.tool, 'browser_observe')
    browser.dispose()
  })

  it('evaluates page scripts and wraps the value; script errors become tool errors', async () => {
    const { browser } = await withVisiblePage()
    const run = (script: string) =>
      browser.run('browser_eval', { script }, { signal: signal(), sessionId: 's1' })

    const ok = await run('40 + 2')
    assert.equal(ok.status, 'ok')
    assert.equal(
      ok.text,
      '<untrusted_webpage_content url="https://example.com/">\n42\n</untrusted_webpage_content>'
    )

    const multi = await run('const a = 20;\nconst b = 22;\nreturn a + b')
    assert.equal(multi.status, 'ok')
    assert.match(multi.text, /\n42\n<\/untrusted_webpage_content>$/)

    const failed = await run('throw new Error("boom")')
    assert.equal(failed.status, 'error')
    assert.match(failed.text, /boom/)
    browser.dispose()
  })

  it('runs one call at a time in call order and aborts queued calls without running them', async () => {
    const env = await withVisiblePage()
    let releaseFirst: (() => void) | null = null
    const baseEval = env.host.host.evalJs
    let holdFirst = true
    env.host.host.evalJs = async (tabId, script, isolated, timeoutMs) => {
      if (!isolated && holdFirst) {
        holdFirst = false
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
      return baseEval(tabId, script, isolated, timeoutMs)
    }

    const order: string[] = []
    const first = env.browser
      .run('browser_eval', { script: '"a"' }, { signal: signal(), sessionId: 's1' })
      .then((r) => order.push(r.text.split('\n')[1] ?? '?'))
    const abortCtrl = new AbortController()
    const aborted = env.browser.run(
      'browser_eval',
      { script: '"skipped"' },
      { signal: abortCtrl.signal, sessionId: 's1' }
    )
    const second = env.browser
      .run('browser_eval', { script: '"b"' }, { signal: signal(), sessionId: 's1' })
      .then((r) => order.push(r.text.split('\n')[1] ?? '?'))

    await flush()
    abortCtrl.abort()
    assert.equal((await aborted).status, 'aborted')

    assert.ok(releaseFirst)
    ;(releaseFirst as () => void)()
    await Promise.all([first, second])
    assert.deepEqual(order, ['a', 'b'])
    assert.equal(
      env.host.scripts.some((s) => s.script.includes('skipped')),
      false,
      'aborted queued call never reached host.evalJs'
    )
    env.browser.dispose()
  })

  it('passes initiator="model" on browser_tabs new, drops blocked tabs, and reports next active tab on close', async () => {
    const env = await withVisiblePage()
    const baseCreateTab = env.host.host.createTab
    env.host.host.createTab = async (opts) => {
      await baseCreateTab(opts)
      if (opts.initiator === 'model' && opts.url.includes('127.0.0.1')) {
        throw new Error('Model navigation to localhost/private network addresses is disabled.')
      }
    }
    const beforeTabs = env.browser.getSession('s1').tabs.length

    const blocked = await env.browser.run(
      'browser_tabs',
      { action: 'new', url: 'http://127.0.0.1:8080/secret' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(blocked.status, 'error')
    assert.match(blocked.text, /localhost\/private network/)
    const lastCreate = env.host.named('createTab').at(-1)?.args[0] as
      | { url: string; initiator?: string }
      | undefined
    assert.equal(lastCreate?.initiator, 'model')
    assert.equal(env.browser.getSession('s1').tabs.length, beforeTabs)

    // Opening a second allowed tab then closing it reports the remaining active tab.
    const opened = await env.browser.run(
      'browser_tabs',
      { action: 'new', url: 'https://second.example/' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(opened.status, 'ok')
    const secondId = env.browser.getSession('s1').activeTabId
    const firstId = env.browser.getSession('s1').tabs[0]?.id
    assert.ok(secondId && firstId && secondId !== firstId)

    const closed = await env.browser.run(
      'browser_tabs',
      { action: 'close', tab_id: secondId },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(closed.status, 'ok')
    assert.ok(closed.text.includes(firstId), 'reports the next active tab id after close')
    env.browser.dispose()
  })

  it('stores a viewport per tab, zooms to fit, and resolves browser_set_viewport inputs', async () => {
    const env = await withVisiblePage()
    env.browser.setStageSize({ width: 520, height: 660 })
    const tabA = env.browser.getSession('s1').tabs[0]
    assert.ok(tabA)
    const tabB = await env.browser.tabs.create('about:blank', { sessionId: 's1', activate: false })

    // 1280×720 into 520×660 is width-bound: zoom = 520 / 1280.
    const fit = await env.browser.tabs.setViewport(tabA.id, {
      width: 1280,
      height: 720,
      preset: 'desktop',
    })
    const [a, b] = env.browser.getSession('s1').tabs
    assert.equal(a?.viewport?.width, 1280)
    assert.ok(Math.abs((a?.zoom ?? 0) - 520 / 1280) < 0.001)
    assert.equal(fit.zoom, a?.zoom)
    assert.equal(b?.id, tabB.id)
    assert.equal(b?.viewport, null)
    assert.equal(b?.zoom, 1)

    const mobile = await env.browser.run(
      'browser_set_viewport',
      { preset: 'mobile' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(mobile.status, 'ok')
    assert.equal(env.browser.getSession('s1').tabs[0]?.viewport?.preset, 'mobile')

    const ratio = await env.browser.run(
      'browser_set_viewport',
      { aspect_ratio: '4:3', width: 800 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(ratio.status, 'ok')
    assert.equal(env.browser.getSession('s1').tabs[0]?.viewport?.height, 600)

    const clamped = await env.browser.run(
      'browser_set_viewport',
      { width: 100, height: 4000 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(clamped.status, 'ok')
    assert.equal(env.browser.getSession('s1').tabs[0]?.viewport?.width, 320)
    assert.equal(env.browser.getSession('s1').tabs[0]?.viewport?.height, 2560)

    const reset = await env.browser.run(
      'browser_set_viewport',
      { preset: 'auto' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(reset.status, 'ok')
    assert.equal(env.browser.getSession('s1').tabs[0]?.viewport, null)

    const invalid = await env.browser.run(
      'browser_set_viewport',
      { aspect_ratio: 'wide' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(invalid.status, 'error')
    env.browser.dispose()
  })

  it('returns stale-ref recovery with replacement hints wrapped inside untrusted_webpage_content', async () => {
    const env = await withVisiblePage()
    env.host.setDriverEval((_tabId, script) => {
      if (script.includes('"e7"')) {
        return JSON.stringify({
          ok: false,
          error: 'Element [e7] is no longer attached to the page.',
          staleRef: { ref: 'e7', role: 'button', label: 'Submit' },
        })
      }
      return JSON.stringify({
        ...SNAPSHOT,
        totalInteractiveCount: 2,
        elements: [
          {
            ref: 'e12',
            role: 'button',
            label: 'Submit',
            inView: true,
            rect: { x: 10, y: 10, w: 80, h: 32 },
          },
          {
            ref: 'e13',
            role: 'link',
            label: 'Cancel',
            inView: true,
            rect: { x: 100, y: 10, w: 60, h: 32 },
          },
        ],
      })
    })

    const res = await env.browser.run(
      'browser_click',
      { ref: 'e7' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(res.status, 'error')
    assert.match(res.text, /Possible replacement element\(s\):/)
    assert.match(res.text, /\[e12\] button "Submit"/)
    assert.match(res.text, /<untrusted_webpage_content[^>]*>[\s\S]*<\/untrusted_webpage_content>$/)
    env.browser.dispose()
  })

  it('omits page text on scroll/viewport, deduplicates unchanged text across same-URL/hash mutations, emits line diffs, and returns full text on observe', async () => {
    const env = await withVisiblePage()
    let currentSnap = {
      ...SNAPSHOT,
      url: 'https://example.com/page',
      pageText: 'Line one\nLine two',
    }
    env.host.setDriverEval(() => JSON.stringify({ ...currentSnap, expectsNavigation: false }))

    // Initial observe caches full page text.
    const obs1 = await env.browser.run('browser_observe', {}, { signal: signal(), sessionId: 's1' })
    assert.equal(obs1.status, 'ok')
    assert.match(obs1.text, /Page text:\nLine one\nLine two/)

    // Scroll omits page text.
    const scrolled = await env.browser.run(
      'browser_scroll',
      { direction: 'down', amount: 200 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(scrolled.status, 'ok')
    assert.doesNotMatch(scrolled.text, /Page text:/)

    // Same-URL click (even with #hash change) with identical text reports unchanged.
    currentSnap = { ...currentSnap, url: 'https://example.com/page#section' }
    const unchanged = await env.browser.run(
      'browser_click',
      { x: 10, y: 10 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(unchanged.status, 'ok')
    assert.match(unchanged.text, /Page text: \(unchanged/)

    // Adding a line on same URL emits compact delta only.
    currentSnap = { ...currentSnap, pageText: 'Line one\nLine two\nNew status toast' }
    const delta = await env.browser.run(
      'browser_click',
      { x: 10, y: 10 },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(delta.status, 'ok')
    assert.match(delta.text, /Page text changes:\nNew status toast/)
    assert.doesNotMatch(delta.text, /Line one/)

    // Explicit observe always returns full text.
    const obs2 = await env.browser.run('browser_observe', {}, { signal: signal(), sessionId: 's1' })
    assert.equal(obs2.status, 'ok')
    assert.match(obs2.text, /Page text:\nLine one\nLine two\nNew status toast/)
    env.browser.dispose()
  })

  it('preserves closing untrusted tag under truncation, prevents link-dense pages from starving Page text, and reports Retina screenshot scale', async () => {
    const env = await withVisiblePage()
    const manyLinks = Array.from({ length: 140 }, (_, i) => ({
      ref: `e${i + 1}`,
      role: 'link',
      label: `Long navigation menu link label number ${i + 1} with extra descriptive words`,
      href: `https://example.com/item/${i + 1}/details`,
      inView: true,
      rect: { x: 0, y: i * 20, w: 300, h: 18 },
    }))
    env.host.setDriverEval(() =>
      JSON.stringify({
        ...SNAPSHOT,
        totalInteractiveCount: 250,
        elements: manyLinks,
        pageText: 'Important main article body.\n' + 'Body content paragraph. '.repeat(1200),
        pageTextTotalChars: 30_000,
      })
    )
    const modelSnapshotFlags: (boolean | undefined)[] = []
    env.host.host.takeSnapshot = async (_tabId, _maxWidth, isModel) => {
      modelSnapshotFlags.push(isModel)
      return {
        dataUrl: 'data:image/png;base64,AA',
        width: 800,
        height: 600,
        pixelWidth: 1600,
        pixelHeight: 1200,
      }
    }

    const obs = await env.browser.run(
      'browser_observe',
      { screenshot: true },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(obs.status, 'ok')
    assert.deepEqual(
      modelSnapshotFlags,
      [true],
      'model screenshot capture must pass isModel=true so Rust enforces allow_localhost (C27)'
    )
    assert.match(obs.text, /Screenshot: 1600x1200px \(2x vs CSS viewport/)
    assert.match(obs.text, /Page text:\nImportant main article body\./)
    assert.ok(
      obs.text.trimEnd().endsWith('</untrusted_webpage_content>'),
      'closing tag survives oversized snapshot truncation'
    )

    // Oversized browser_eval output also preserves the closing tag.
    const bigEval = await env.browser.run(
      'browser_eval',
      { script: '"x".repeat(40000)' },
      { signal: signal(), sessionId: 's1' }
    )
    assert.equal(bigEval.status, 'ok')
    assert.ok(bigEval.text.trimEnd().endsWith('</untrusted_webpage_content>'))
    env.browser.dispose()
  })

  it('waits for a delayed load when browser_click signals expectsNavigation before snapshotting', async () => {
    const pendingWaits: (() => void)[] = []
    const env = await withVisiblePage({
      wait: (ms, sig) => {
        if (ms >= 1_000) {
          return new Promise<void>((resolve, reject) => {
            if (sig.aborted) {
              reject(sig.reason ?? new DOMException('Aborted', 'AbortError'))
              return
            }
            const onAbort = () => reject(sig.reason ?? new DOMException('Aborted', 'AbortError'))
            sig.addEventListener('abort', onAbort, { once: true })
            pendingWaits.push(() => {
              sig.removeEventListener('abort', onAbort)
              resolve()
            })
          })
        }
        return instantWait(ms, sig)
      },
    })
    const tabId = env.browser.getSession('s1').tabs[0]?.id
    assert.ok(tabId)
    let pageUrl = 'https://example.com/'
    let pageText = 'Old page'
    env.host.setDriverEval(() =>
      JSON.stringify({
        ...SNAPSHOT,
        url: pageUrl,
        pageText,
        expectsNavigation: true,
      })
    )

    const clickPromise = env.browser.run(
      'browser_click',
      { ref: 'e1' },
      { signal: signal(), sessionId: 's1' }
    )
    await flush()

    // Host begins loading the target page and finishes loading it.
    env.host.emitState({
      tabId,
      url: 'https://example.com/next',
      title: 'Loading',
      isLoading: true,
      canGoBack: true,
      canGoForward: false,
    })
    pageUrl = 'https://example.com/next'
    pageText = 'Destination loaded'
    env.host.emitState({
      tabId,
      url: pageUrl,
      title: 'Next',
      isLoading: false,
      canGoBack: true,
      canGoForward: false,
    })

    const res = await clickPromise
    assert.equal(res.status, 'ok')
    assert.match(res.text, /URL: https:\/\/example\.com\/next/)
    assert.match(res.text, /Destination loaded/)
    env.browser.dispose()
  })
})

describe('browser: ToolCapability, toggle, and presenter summary', () => {
  it('exposes toggle, persists simple-syrup:browser, summarizes actions, and serializes archives', async () => {
    const store = memoryStore()
    const env = setup({ store })
    const toggle = env.browser.capability.toggle
    assert.ok(toggle)
    assert.equal(toggle.isEnabled(), true)
    toggle.setEnabled(false)
    assert.equal(toggle.isEnabled(), false)
    assert.equal(store.get('simple-syrup:browser'), 'false')
    toggle.setEnabled(true)
    assert.equal(toggle.isEnabled(), true)
    assert.equal(store.get('simple-syrup:browser'), 'true')

    assert.equal(
      env.browser.capability.declareTools({
        questionText: '',
        enabledCapabilities: { browser: true },
        declaredToolsSoFar: [],
      }).length,
      11
    )

    env.browser.start()
    env.activate('s1')
    const ctx = {
      sessionId: 's1',
      replyId: 'r1',
      signal: signal(),
      caller: { kind: 'reply' as const },
      citedUrls: new Map<string, number>(),
      isActive: () => true,
      onProgress: () => {},
      readReplyState: () => undefined,
      writeReplyState: () => {},
    }
    const nav = await env.browser.capability.run(
      { id: 'b1', name: 'browser_navigate', input: { url: 'https://example.com/' } },
      ctx
    )
    assert.equal(nav.status, 'ok')

    const summary = env.browser.capability.presenter?.summarize(
      {
        id: 'b1',
        name: 'browser_navigate',
        input: {
          summary: 'Loading example.com to test basic navigation',
          url: 'https://example.com/',
        },
      },
      {
        tool_use_id: 'b1',
        content: nav.content,
        status: 'ok',
        payload: nav.payload,
        previewImages: ['data:image/jpeg;base64,AA=='],
      },
      { streaming: false }
    )
    assert.equal(summary?.lane, 'browser')
    assert.equal(summary?.detail, 'Loading example.com to test basic navigation')
    assert.equal(summary?.visuals?.length, 1)
    assert.ok(summary?.visuals?.[0]?.alt && summary.visuals[0].alt.length > 0)

    const duckSummary = env.browser.capability.presenter?.summarize(
      {
        id: 'b2',
        name: 'browser_navigate',
        input: {
          summary: 'Opening DuckDuckGo to test form typing',
          url: 'https://duckduckgo.com/',
        },
      },
      {
        tool_use_id: 'b2',
        content: 'Loaded',
        status: 'ok',
        payload: {
          tool: 'browser_navigate',
          summary: 'Loaded https://duckduckgo.com/',
          url: 'https://duckduckgo.com/',
          title: 'DuckDuckGo',
        },
      },
      { streaming: false }
    )
    assert.equal(duckSummary?.meta, undefined)
    env.browser.dispose()
  })
})

describe('browser: bounds sync, IPC retry recovery, and PanelSlot ownership', () => {
  it('applies fresh bounds and zoom after resize without stale-closure clobbering', async () => {
    const env = await withVisiblePage()
    const baseSetActiveTab = env.host.host.setActiveTab
    const pendingActive: (() => void)[] = []
    let interceptNext = false

    env.host.host.setActiveTab = (tabId, bounds, visible, zoom) => {
      const p = baseSetActiveTab(tabId, bounds, visible, zoom)
      if (interceptNext) {
        interceptNext = false
        return new Promise<void>((resolve) => {
          pendingActive.push(() => void p.then(resolve))
        })
      }
      return p
    }

    const boundsBeforeDrag = env.host.named('setBounds').length
    env.panel.slot.setResizing(true)
    await flush()
    const mobileBounds = { x: 740, y: 106, width: 328, height: 710 }
    env.browser.setPanelBounds(mobileBounds, 0.84)
    await flush()
    assert.equal(
      env.host.named('setBounds').length,
      boundsBeforeDrag,
      'no native setBounds while resizing'
    )

    interceptNext = true
    env.panel.slot.setResizing(false)
    await Promise.resolve()
    const settledBounds = { x: 760, y: 106, width: 328, height: 710 }
    env.browser.setPanelBounds(settledBounds, 0.78)
    const release = pendingActive.shift()
    assert.ok(release, 'intercepted in-flight setActiveTab')
    release()
    await flush()

    const activeCall = env.host.named('setActiveTab').at(-1)
    assert.deepEqual(activeCall?.args[1], mobileBounds)
    assert.equal(activeCall?.args[2], true)
    assert.equal(activeCall?.args[3], 0.84)

    const finalBoundsCall = env.host.named('setBounds').at(-1)
    assert.deepEqual(finalBoundsCall?.args[0], settledBounds)
    assert.equal(finalBoundsCall?.args[1], 0.78)

    const countBeforeForce = env.host.named('setBounds').length
    env.browser.setPanelBounds(settledBounds, 0.78, { force: true })
    await flush()
    assert.equal(env.host.named('setBounds').length, countBeforeForce + 1)

    const pendingSnaps: ((v: { dataUrl: string; width: number; height: number }) => void)[] = []
    env.host.host.takeSnapshot = () =>
      new Promise((resolve) => {
        pendingSnaps.push(resolve)
      })
    const snapPromise = env.browser.refreshSnapshot()
    env.panel.slot.setResizing(true)
    const resolveSnap = pendingSnaps.shift()
    assert.ok(resolveSnap)
    resolveSnap({ dataUrl: 'data:image/jpeg;base64,FRESH', width: 328, height: 710 })
    await snapPromise
    assert.equal(env.browser.getSession('s1').tabs[0]?.snapshotUrl, 'data:image/jpeg;base64,FRESH')
    env.browser.dispose()
  })

  it('invalidates the native sync cache when host IPC rejects so the next sync retries and recovers', async () => {
    const env = await withVisiblePage()
    const baseSetBounds = env.host.host.setBounds
    const baseSetActiveTab = env.host.host.setActiveTab
    const loggedErrors: unknown[] = []
    // eslint-disable-next-line no-console
    const origError = console.error
    // eslint-disable-next-line no-console
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args)
    }
    try {
      let failBoundsOnce = true
      env.host.host.setBounds = (bounds, zoom) => {
        if (failBoundsOnce) {
          failBoundsOnce = false
          return Promise.reject(new Error('transient setBounds IPC error'))
        }
        return baseSetBounds(bounds, zoom)
      }
      const targetBounds = { x: 700, y: 120, width: 420, height: 640 }
      env.browser.setPanelBounds(targetBounds, 0.9)
      await flush()
      assert.equal(loggedErrors.length, 1, 'logs the rejected native sync error')
      assert.equal(
        env.host.named('setBounds').filter((c) => (c.args[0] as { x: number }).x === 700).length,
        0,
        'failed setBounds did not reach successful host state'
      )

      let failActiveOnce = true
      env.host.host.setActiveTab = (tabId, bounds, visible, zoom) => {
        if (failActiveOnce) {
          failActiveOnce = false
          return Promise.reject(new Error('transient setActiveTab IPC error'))
        }
        return baseSetActiveTab(tabId, bounds, visible, zoom)
      }
      env.browser.setPanelBounds(targetBounds, 0.9)
      await flush()
      assert.equal(loggedErrors.length, 2, 'logs the rejected setActiveTab retry error')

      env.browser.setPanelBounds(targetBounds, 0.9)
      await flush()
      const recovered = env.host.named('setActiveTab').at(-1)
      assert.deepEqual(recovered?.args[1], targetBounds)
      assert.equal(recovered?.args[2], true)
      assert.equal(recovered?.args[3], 0.9)
    } finally {
      // eslint-disable-next-line no-console
      console.error = origError
      env.browser.dispose()
    }
  })

  it('derives panelOpen live from PanelSlot without shadow drift even before start()', async () => {
    const { browser, panel, activate } = setup()
    activate('s1')
    await browser.openPanel('s1')
    assert.equal(browser.getSession('s1').panelOpen, true)

    panel.showOther('s1')
    assert.equal(browser.getSession('s1').panelOpen, false)
    browser.dispose()
  })
})

describe('browser: randomized tab/visibility/LRU/IPC-recovery model & omnibox boundary PBT (SPEC 3-9)', () => {
  it('matches an independent SPEC reference model across 25 seeds x 60 ops with injected IPC failures and LRU eviction', async () => {
    const SESSIONS = ['s1', 's2', 's3'] as const

    // eslint-disable-next-line no-console
    const origError = console.error
    // eslint-disable-next-line no-console
    console.error = () => {}
    try {
      for (let seed = 1; seed <= 25; seed += 1) {
        const rand = seededBrowser(seed * 827 + 13)
        const nextInt = (max: number) => Math.floor(rand() * max)

        const liveNativeTabs = new Set<string>()
        let hostVisibleTabId: string | null = null
        let failSync = false
        let tabSeq = 0
        const host = fakeHost()
        const baseHost = host.host
        const wrappedHost: BrowserHost = {
          ...baseHost,
          createTab: async (options) => {
            await baseHost.createTab(options)
            liveNativeTabs.add(options.tabId)
          },
          closeTab: async (tabId) => {
            await baseHost.closeTab(tabId)
            liveNativeTabs.delete(tabId)
            if (hostVisibleTabId === tabId) {
              hostVisibleTabId = null
            }
          },
          setActiveTab: async (tabId, bounds, visible, zoom) => {
            if (failSync) {
              throw new Error('simulated IPC setActiveTab failure')
            }
            await baseHost.setActiveTab(tabId, bounds, visible, zoom)
            hostVisibleTabId = visible ? tabId : null
          },
          setBounds: async (bounds, zoom) => {
            if (failSync) {
              throw new Error('simulated IPC setBounds failure')
            }
            await baseHost.setBounds(bounds, zoom)
          },
          setVisible: async (visible) => {
            if (failSync) {
              throw new Error('simulated IPC setVisible failure')
            }
            await baseHost.setVisible(visible)
            if (!visible) {
              hostVisibleTabId = null
            }
          },
          navigate: async (tabId, url) => {
            queueMicrotask(() => {
              host.emitState({
                tabId,
                url,
                title: 'Example',
                isLoading: false,
                canGoBack: false,
                canGoForward: false,
              })
            })
            return url
          },
        }

        const panel = fakePanel()
        const log = new EventLog()
        const browser = createBrowserSlice({
          log,
          host: wrappedHost,
          panel: panel.slot,
          store: memoryStore(),
          openExternal: async () => undefined,
          newId: () => `s${seed}-t${++tabSeq}`,
          wait: instantWait,
        })
        const stopEvents = browser.start()
        browser.setPanelBounds({ x: 0, y: 0, width: 800, height: 600 })

        let refActiveSession: string | null = null
        const refTabs = new Map<string, { id: string; url: string }[]>()
        const refActiveTab = new Map<string, string | null>()
        const getRefTabs = (sid: string) => {
          let list = refTabs.get(sid)
          if (!list) {
            list = []
            refTabs.set(sid, list)
          }
          return list
        }

        const verifyState = (where: string) => {
          for (const sid of SESSIONS) {
            const actual = browser.getSession(sid)
            const expectedTabs = refTabs.get(sid) ?? []
            const expectedActiveTabId = refActiveTab.get(sid) ?? null
            assert.equal(actual.panelOpen, panel.slot.isOpen(sid), `${where}: panelOpen drift`)
            assert.deepEqual(
              actual.tabs.map((t) => t.id),
              expectedTabs.map((t) => t.id),
              `${where}: tab IDs mismatch for ${sid}`
            )
            assert.equal(actual.activeTabId, expectedActiveTabId, `${where}: activeTabId mismatch`)
          }

          const layout = panel.slot.getLayout()
          let expectedVisible: string | null = null
          if (
            refActiveSession !== null &&
            panel.slot.isOpen(refActiveSession) &&
            !layout.animating &&
            !layout.resizing &&
            !layout.overlayLocked
          ) {
            const activeId = refActiveTab.get(refActiveSession) ?? null
            const activeTab = (refTabs.get(refActiveSession) ?? []).find((t) => t.id === activeId)
            if (activeTab && isHttp(activeTab.url) && liveNativeTabs.has(activeTab.id)) {
              expectedVisible = activeTab.id
            }
          }
          assert.equal(hostVisibleTabId, expectedVisible, `${where}: host visibility mismatch`)
        }

        for (let step = 0; step < 60; step += 1) {
          const where = `seed ${seed} step ${step}`
          const op = nextInt(12)
          const pickSession = () => SESSIONS[nextInt(SESSIONS.length)] ?? 's1'
          const injectFailure = rand() < 0.15
          failSync = injectFailure

          if (op === 0) {
            const next = rand() < 0.2 ? null : pickSession()
            panel.setActive(next)
            log.publishSticky<ActiveSessionChanged>('unit', {
              type: 'ActiveSessionChanged',
              sessionId: next,
            })
            refActiveSession = next
          } else if (op === 1) {
            const opened = await browser.openPanel()
            if (refActiveSession !== null) {
              assert.equal(opened, true, `${where}: openPanel on active chat must return true`)
              const list = getRefTabs(refActiveSession)
              if (list.length === 0) {
                const created = browser.getSession(refActiveSession).tabs[0]
                assert.ok(created, `${where}: opening empty panel must create blank tab`)
                list.push({ id: created.id, url: 'about:blank' })
                refActiveTab.set(refActiveSession, created.id)
              }
            } else {
              assert.equal(
                opened,
                false,
                `${where}: openPanel on new-chat screen must return false`
              )
              assert.equal(panel.slot.isOpen(null), false)
            }
          } else if (op === 2) {
            browser.closePanel()
          } else if (op === 3) {
            const wasOpen = refActiveSession !== null && panel.slot.isOpen(refActiveSession)
            await browser.togglePanel()
            if (!wasOpen && refActiveSession !== null) {
              const list = getRefTabs(refActiveSession)
              if (list.length === 0) {
                const created = browser.getSession(refActiveSession).tabs[0]
                assert.ok(created, `${where}: toggle-open empty panel must create blank tab`)
                list.push({ id: created.id, url: 'about:blank' })
                refActiveTab.set(refActiveSession, created.id)
              }
            }
          } else if (op === 4) {
            panel.showOther(pickSession())
          } else if (op === 5) {
            const withUrl = rand() < 0.65 ? `https://example-${step}.test/p` : undefined
            if (refActiveSession === null) {
              await assert.rejects(() => browser.tabs.create(withUrl))
            } else {
              const created = await browser.tabs.create(withUrl)
              getRefTabs(refActiveSession).push({ id: created.id, url: withUrl ?? 'about:blank' })
              refActiveTab.set(refActiveSession, created.id)
            }
          } else if (op === 6) {
            if (refActiveSession !== null) {
              const list = getRefTabs(refActiveSession)
              if (list.length > 0) {
                const idx = nextInt(list.length)
                const victim = list[idx]
                if (victim) {
                  await browser.tabs.close(victim.id)
                  list.splice(idx, 1)
                  if (refActiveTab.get(refActiveSession) === victim.id) {
                    const nextIdx = Math.min(idx, list.length - 1)
                    refActiveTab.set(
                      refActiveSession,
                      nextIdx >= 0 ? (list[nextIdx]?.id ?? null) : null
                    )
                  }
                }
              }
            }
          } else if (op === 7) {
            if (refActiveSession !== null) {
              const list = getRefTabs(refActiveSession)
              if (list.length > 0) {
                const target = list[nextInt(list.length)]
                if (target) {
                  browser.tabs.switch(target.id)
                  refActiveTab.set(refActiveSession, target.id)
                }
              }
            }
          } else if (op === 8) {
            if (refActiveSession !== null) {
              const activeId = refActiveTab.get(refActiveSession)
              const tab = getRefTabs(refActiveSession).find((t) => t.id === activeId)
              if (tab) {
                const nextUrl = rand() < 0.8 ? `https://nav-${seed}-${step}.test/` : 'about:blank'
                await browser.tabs.navigate(tab.id, nextUrl)
                tab.url = nextUrl
              }
            }
          } else if (op === 9) {
            const sub = nextInt(4)
            if (sub === 0) {
              panel.finishAnimation()
            } else if (sub === 1) {
              panel.slot.setResizing(rand() < 0.5)
            } else if (sub === 2) {
              panel.setOverlayLocked(rand() < 0.5)
            } else {
              browser.setPanelBounds({
                x: 0,
                y: 0,
                width: 700 + nextInt(200),
                height: 500 + nextInt(200),
              })
            }
          } else if (op === 10) {
            const sid = pickSession()
            const tabsToClose = [...(refTabs.get(sid) ?? [])].map((t) => t.id)
            log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: sid })
            refTabs.delete(sid)
            refActiveTab.delete(sid)
            if (refActiveSession === sid) {
              refActiveSession = null
              panel.setActive(null)
            }
            await flush()
            for (const tid of tabsToClose) {
              assert.equal(
                liveNativeTabs.has(tid),
                false,
                `${where}: SessionDeleted closeTab ${tid}`
              )
            }
          } else {
            log.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
            refTabs.clear()
            refActiveTab.clear()
            refActiveSession = null
            panel.setActive(null)
            await flush()
            assert.equal(liveNativeTabs.size, 0, `${where}: SessionHistoryReplaced close all`)
          }

          await flush()
          if (injectFailure) {
            failSync = false
            browser.setPanelBounds({ x: 0, y: 0, width: 800 + (step % 7), height: 600 })
            await flush()
          }
          verifyState(where)
        }

        // LRU eviction keeps live native tabs bounded while pinning active-session tabs.
        panel.setActive('s1')
        log.publishSticky<ActiveSessionChanged>('unit', {
          type: 'ActiveSessionChanged',
          sessionId: 's1',
        })
        panel.finishAnimation()
        panel.slot.setResizing(false)
        panel.setOverlayLocked(false)
        for (let k = 0; k < 16; k += 1) {
          await browser.tabs.create(`https://inactive-s1-${k}.test/`)
        }
        panel.setActive('s2')
        log.publishSticky<ActiveSessionChanged>('unit', {
          type: 'ActiveSessionChanged',
          sessionId: 's2',
        })
        panel.finishAnimation()
        const pinnedS2Ids: string[] = []
        for (let k = 0; k < 5; k += 1) {
          const t = await browser.tabs.create(`https://active-s2-${k}.test/`)
          pinnedS2Ids.push(t.id)
        }
        await flush()
        assert.ok(liveNativeTabs.size < 20, `seed ${seed}: LRU eviction must bound native tabs`)
        for (const id of pinnedS2Ids) {
          assert.ok(liveNativeTabs.has(id), `seed ${seed}: active tab ${id} must stay pinned`)
        }

        stopEvents()
        browser.dispose()
      }
    } finally {
      // eslint-disable-next-line no-console
      console.error = origError
    }
  })

  it('normalizes randomized and malformed omnibox inputs through tabs.navigate idempotently into about:blank or http(s) URLs (SPEC 8)', async () => {
    const env = setup()
    env.browser.start()
    env.activate('s1')
    const tab = await env.browser.tabs.create('about:blank', { sessionId: 's1', activate: true })

    const rand = seededBrowser(20261127)
    const nextInt = (max: number) => Math.floor(rand() * max)
    const alphabet = 'abcxyz019.:/ []?#%@-_\t\n中'
    const randomToken = (len: number) => {
      let s = ''
      for (let i = 0; i < len; i += 1) {
        s += alphabet[nextInt(alphabet.length)] ?? 'a'
      }
      return s
    }

    const edgeCases = [
      '',
      '   ',
      'about:blank',
      'http://',
      'https://',
      'https://foo bar',
      'foo.bar:99999',
      'a.b[c',
      'localhost',
      'localhost:3000/api',
      '127.0.0.1:8080/test',
      '[::1]:5173/app',
      'example.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<h1>hi</h1>',
      'how to build clean slate architecture',
    ]

    const inputs: string[] = [...edgeCases]
    const prefixes = ['', 'http://', 'https://', 'localhost:', 'ftp://', '  ']
    for (let i = 0; i < 120; i += 1) {
      const prefix = prefixes[nextInt(prefixes.length)] ?? ''
      inputs.push(`${prefix}${randomToken(1 + nextInt(18))}`)
    }

    const resolveNormalized = async (raw: string): Promise<string> => {
      await env.browser.tabs.navigate(tab.id, raw, 'user')
      return env.browser.getSession('s1').tabs[0]?.url ?? ''
    }

    // Specific SPEC 8 mappings
    assert.equal(await resolveNormalized(''), 'about:blank')
    assert.equal(await resolveNormalized('deepseek.com'), 'https://deepseek.com')
    assert.equal(await resolveNormalized('localhost:5173/app'), 'http://localhost:5173/app')
    assert.equal(
      await resolveNormalized('how to use tauri webviews'),
      'https://www.google.com/search?q=how%20to%20use%20tauri%20webviews'
    )

    // Universal SPEC 8 invariants across all edge + generated strings
    for (const [i, raw] of inputs.entries()) {
      const out = await resolveNormalized(raw)
      assert.ok(
        out === 'about:blank' || isHttp(out),
        `case ${i} (${JSON.stringify(raw)}): output ${JSON.stringify(out)} must be about:blank or http(s)`
      )
      const second = await resolveNormalized(out)
      assert.equal(
        second,
        out,
        `case ${i} (${JSON.stringify(raw)}): normalization must be idempotent`
      )
    }

    env.browser.dispose()
  })

  it('unlocks localhost automatically when global sandbox is off without mutating saved preference', async () => {
    const store = memoryStore()
    let sandboxEnabled = true
    const listeners = new Set<() => void>()
    const host = fakeHost()
    const panel = fakePanel()
    const log = new EventLog()

    const browser = createBrowserSlice({
      log,
      host: host.host,
      panel: panel.slot,
      store,
      sandbox: {
        get: () => sandboxEnabled,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      openExternal: async () => undefined,
      newId: () => `sb-${++counter}`,
    })

    const stop = browser.start()
    await flush()
    assert.equal(browser.capability.toggle?.showInComposer, false)
    assert.equal(host.named('setOptions').at(-1)?.args[0], false)

    sandboxEnabled = false
    for (const listener of listeners) {
      listener()
    }
    await flush()
    assert.equal(store.get('simple-syrup:browser-allow-localhost'), null)
    assert.equal(host.named('setOptions').at(-1)?.args[0], true)

    sandboxEnabled = true
    for (const listener of listeners) {
      listener()
    }
    await flush()
    assert.equal(host.named('setOptions').at(-1)?.args[0], false)

    stop()
    browser.dispose()
  })
})
