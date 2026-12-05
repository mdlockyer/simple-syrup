import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Session } from '@simple-syrup/slice-conversations'
import { memoryStore } from '@simple-syrup/test-support'
import {
  DEFAULT_SIDER_WIDTH,
  INITIAL_SIDER_LAYOUT,
  MAX_SIDER_WIDTH,
  MIN_SIDER_WIDTH,
  clampSiderResizeWidth,
  clampStoredSiderWidth,
  stepSiderLayout,
} from '../layout.js'
import {
  createTestRuntime as createAppRuntime,
  memoryProviderSecrets,
  memorySessionStore,
} from './testRuntime.js'

const savedGlobals = new Map<string, PropertyDescriptor | undefined>()

before(() => {
  for (const [key, value] of Object.entries({
    document: { visibilityState: 'hidden' },
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  })) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
})

after(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc)
    } else {
      Reflect.deleteProperty(globalThis, key)
    }
  }
  savedGlobals.clear()
})

const usage = {
  input_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
}

const makeInstantReplyFetch = () => async (url: string) => {
  if (!url.endsWith('/messages')) {
    throw new Error(`unexpected URL ${url}`)
  }
  const events = [
    { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
    { type: 'message_stop' },
  ]
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}

const sampleSession = (id: string, title = 'Saved chat'): Session => ({
  id,
  title,
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [
    {
      id: 'u1',
      role: 'user',
      content: 'Hi',
      files: [],
      createdAt: 1_000,
    },
  ],
})

describe('stepSiderLayout pure state machine', () => {
  it('enforces unhydrated, absent, collapsed, expanded, and history-replace invariants without closure flags', () => {
    // Ignores sync ticks while unhydrated and ready === false.
    const stillUnhydrated = stepSiderLayout(INITIAL_SIDER_LAYOUT, {
      type: 'sessionsSynced',
      ready: false,
      sessionCount: 5,
    })
    assert.equal(stillUnhydrated, INITIAL_SIDER_LAYOUT)

    // Hydrating with zero sessions transitions to ready + absent.
    const absent = stepSiderLayout(INITIAL_SIDER_LAYOUT, {
      type: 'sessionsSynced',
      ready: true,
      sessionCount: 0,
    })
    assert.equal(absent.phase, 'ready')
    assert.equal(absent.mode, 'absent')

    // Hydrating directly with existing sessions starts expanded.
    const hydratedWithSessions = stepSiderLayout(INITIAL_SIDER_LAYOUT, {
      type: 'sessionsSynced',
      ready: true,
      sessionCount: 2,
    })
    assert.equal(hydratedWithSessions.mode, 'expanded')

    // Cannot expand or collapse while zero sessions exist.
    assert.equal(stepSiderLayout(absent, { type: 'setCollapsed', collapsed: false }), absent)
    assert.equal(stepSiderLayout(absent, { type: 'setCollapsed', collapsed: true }), absent)

    // Idempotent sync with unchanged count returns identical state reference.
    assert.equal(
      stepSiderLayout(absent, { type: 'sessionsSynced', ready: true, sessionCount: 0 }),
      absent
    )

    // Empty history import consumes pendingHistoryReplace without leaking onto a subsequent first send.
    const afterEmptyImport = stepSiderLayout(stepSiderLayout(absent, { type: 'historyReplaced' }), {
      type: 'sessionsSynced',
      ready: true,
      sessionCount: 0,
    })
    assert.equal(afterEmptyImport.mode, 'absent')
    assert.equal(afterEmptyImport.pendingHistoryReplace, false)

    // 0 -> 1 via normal send shows the toolbar with the sidebar collapsed (no layout jump).
    const firstReveal = stepSiderLayout(afterEmptyImport, {
      type: 'sessionsSynced',
      ready: true,
      sessionCount: 1,
    })
    assert.equal(firstReveal.mode, 'collapsed')

    // User expands, then collapses again.
    const expanded = stepSiderLayout(firstReveal, { type: 'setCollapsed', collapsed: false })
    assert.equal(expanded.mode, 'expanded')
    const collapsed = stepSiderLayout(expanded, { type: 'setCollapsed', collapsed: true })
    assert.equal(collapsed.mode, 'collapsed')

    // 0 -> N via history import expands sidebar immediately.
    const imported = stepSiderLayout(stepSiderLayout(absent, { type: 'historyReplaced' }), {
      type: 'sessionsSynced',
      ready: true,
      sessionCount: 3,
    })
    assert.equal(imported.mode, 'expanded')
    assert.equal(imported.pendingHistoryReplace, false)

    // Deleting the last session from either collapsed or expanded returns to absent.
    assert.equal(
      stepSiderLayout(collapsed, { type: 'sessionsSynced', ready: true, sessionCount: 0 }).mode,
      'absent'
    )
    assert.equal(
      stepSiderLayout(expanded, { type: 'sessionsSynced', ready: true, sessionCount: 0 }).mode,
      'absent'
    )
  })
})

describe('AppRuntime sidebar lifecycle & startup hydration', () => {
  it('boots into absent sidebar with no forced API key dialog on fresh zero-session launch', async () => {
    let settingsOpened = 0
    const runtime = createAppRuntime({
      store: memoryStore(),
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
      desktop: {
        openSettingsWindow: async () => {
          settingsOpened += 1
        },
      },
    })

    await runtime.hydrate()

    assert.equal(runtime.slices.conversations.getState().ready, true)
    assert.equal(runtime.slices.conversations.getState().sessions.length, 0)
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })
    assert.equal(
      settingsOpened,
      0,
      'fresh launch must not slam open the Settings window before the user sees the composer'
    )

    // Attempting to expand an empty sidebar is a no-op.
    runtime.layout.setSiderCollapsed(false)
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })
    runtime.dispose()
  })

  it('hydrates existing sessions before first render so returning users start with sidebar expanded', async () => {
    const sessions = memorySessionStore()
    await sessions.saveSession(sampleSession('s-existing', 'Existing chat'))

    const runtime = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-returning' }) },
      sessions,
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })

    // Before hydration finishes, layout stays absent (never flashes an empty rail).
    assert.equal(runtime.layout.getState().mode, 'absent')

    await runtime.hydrate()

    assert.equal(runtime.slices.conversations.getState().ready, true)
    assert.equal(runtime.slices.conversations.getState().sessions.length, 1)
    assert.deepEqual(runtime.layout.getState(), { mode: 'expanded' })
    runtime.dispose()
  })

  it('shows the collapsed toolbar on first message, preserves manual toggles, and hides again when last chat is deleted', async () => {
    const runtime = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-first' }) },
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })

    await runtime.hydrate()
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })

    // Send first message -> toolbar appears with the sidebar collapsed (no sidebar layout jump).
    runtime.slices.conversations.commands.setDraft(null, 'My very first question')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'collapsed' })
    await runtime.slices.conversations.commands.whenIdle()

    // Starting a second chat while collapsed keeps the user's collapsed preference.
    runtime.slices.conversations.commands.newChat()
    runtime.slices.conversations.commands.setDraft(null, 'Second chat')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'collapsed' })
    await runtime.slices.conversations.commands.whenIdle()

    // User opens the sidebar, then collapses it manually.
    runtime.layout.setSiderCollapsed(false)
    assert.deepEqual(runtime.layout.getState(), { mode: 'expanded' })
    runtime.layout.setSiderCollapsed(true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'collapsed' })

    // Delete first of two sessions -> still 1 session left, remains collapsed.
    const [firstId, secondId] = runtime.slices.conversations.getState().sessions.map((s) => s.id)
    assert.ok(firstId && secondId)
    assert.equal(await runtime.slices.conversations.commands.removeSession(firstId), true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'collapsed' })

    // Delete last remaining session -> returns cleanly to absent.
    assert.equal(await runtime.slices.conversations.commands.removeSession(secondId), true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })

    runtime.dispose()
  })

  it('expands the full sidebar immediately when importing history into a zero-session runtime, without leaking on empty imports', async () => {
    const runtime = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-import' }) },
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })

    await runtime.hydrate()
    assert.equal(runtime.layout.getState().mode, 'absent')

    // Importing an empty archive keeps mode absent and must NOT leak onto a later first message.
    await runtime.slices.conversations.replaceSessions(async () => ({ sessions: [], blobs: [] }))
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })

    runtime.slices.conversations.commands.setDraft(null, 'First real message')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    assert.deepEqual(runtime.layout.getState(), { mode: 'collapsed' })
    await runtime.slices.conversations.commands.whenIdle()

    // Clear all chats -> returns to absent.
    await runtime.slices.conversations.replaceSessions(async () => ({ sessions: [], blobs: [] }))
    assert.deepEqual(runtime.layout.getState(), { mode: 'absent' })

    // Import non-empty backup from absent -> expands full sidebar immediately for clear feedback.
    await runtime.slices.conversations.replaceSessions(async () => ({
      sessions: [sampleSession('imp-1', 'Imported 1'), sampleSession('imp-2', 'Imported 2')],
      blobs: [],
    }))
    assert.deepEqual(runtime.layout.getState(), { mode: 'expanded' })

    runtime.dispose()
  })

  it('isolates sidebar layout state across side-by-side runtime instances', async () => {
    const runtimeA = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-a' }) },
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })
    const runtimeB = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-b' }) },
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })

    await Promise.all([runtimeA.hydrate(), runtimeB.hydrate()])
    assert.equal(runtimeA.layout.getState().mode, 'absent')
    assert.equal(runtimeB.layout.getState().mode, 'absent')

    runtimeA.slices.conversations.commands.setDraft(null, 'Only in A')
    assert.equal(runtimeA.slices.conversations.commands.send(null), true)
    assert.deepEqual(runtimeA.layout.getState(), { mode: 'collapsed' })
    assert.deepEqual(runtimeB.layout.getState(), { mode: 'absent' })

    await runtimeA.slices.conversations.commands.whenIdle()
    runtimeA.dispose()
    runtimeB.dispose()
  })

  it('clamps, persists, and isolates desktop sidebar width across runtime instances', () => {
    assert.equal(clampStoredSiderWidth(Number.NaN), DEFAULT_SIDER_WIDTH)
    assert.equal(clampStoredSiderWidth(50), MIN_SIDER_WIDTH)
    assert.equal(clampStoredSiderWidth(900), MAX_SIDER_WIDTH)
    assert.equal(clampStoredSiderWidth(312.6), 313)

    // Viewport and open right-panel clamping keep at least 360px for chat, floored at MIN_SIDER_WIDTH.
    assert.equal(clampSiderResizeWidth(500, 1440, 0), MAX_SIDER_WIDTH)
    assert.equal(clampSiderResizeWidth(500, 800, 0), 360)
    assert.equal(clampSiderResizeWidth(400, 1100, 540), MIN_SIDER_WIDTH)
    assert.equal(clampSiderResizeWidth(340, 1280, 540), 340)

    const storeA = memoryStore({ 'simple-syrup:sider-width': '340' })
    const storeB = memoryStore({ 'simple-syrup:sider-width': 'not-a-number' })
    const runtimeA = createAppRuntime({
      store: storeA,
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })
    const runtimeB = createAppRuntime({
      store: storeB,
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })

    assert.equal(runtimeA.layout.getSiderWidth(), 340)
    assert.equal(runtimeB.layout.getSiderWidth(), DEFAULT_SIDER_WIDTH)

    runtimeA.layout.setSiderWidth(999)
    assert.equal(runtimeA.layout.getSiderWidth(), MAX_SIDER_WIDTH)
    assert.equal(storeA.get('simple-syrup:sider-width'), String(MAX_SIDER_WIDTH))
    assert.equal(runtimeB.layout.getSiderWidth(), DEFAULT_SIDER_WIDTH)

    runtimeA.layout.setSiderResizing(true)
    assert.equal(runtimeA.layout.useStore.getState().resizing, true)
    assert.equal(runtimeB.layout.useStore.getState().resizing, false)
    runtimeA.layout.setSiderResizing(false)
    assert.equal(runtimeA.layout.useStore.getState().resizing, false)

    runtimeA.dispose()
    runtimeB.dispose()
  })

  it('hides the desktop sidebar when the last active chat is archived and reveals it on unarchive', async () => {
    const runtime = createAppRuntime({
      store: memoryStore(),
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-test' }) },
      sessions: memorySessionStore([sampleSession('s1', 'Only chat')]),
      fetch: makeInstantReplyFetch(),
      autoTitle: false,
    })
    await runtime.hydrate()
    assert.equal(runtime.layout.getState().mode, 'expanded')

    assert.equal(
      await runtime.slices.conversations.commands.archiveSession('s1', true, { silent: true }),
      true
    )
    assert.equal(
      runtime.layout.getState().mode,
      'absent',
      'sidebar disappears cleanly when zero active chats remain'
    )
    assert.equal(
      runtime.slices.conversations.getHistoryState().empty,
      false,
      'history is still non-empty for export and delete-all'
    )

    assert.equal(
      await runtime.slices.conversations.commands.archiveSession('s1', false, { silent: true }),
      true
    )
    assert.equal(runtime.layout.getState().mode, 'collapsed')

    runtime.dispose()
  })
})
