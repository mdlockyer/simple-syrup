import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { openDB } from 'idb'
import { createLocaleStore } from '@deepseek-chat/spine/i18n'
import type { PanelLayout, PanelSlot } from '@deepseek-chat/spine/ports'
import { memoryNoticePort } from '@deepseek-chat/test-support'
import {
  createIndexedDbSessionStore,
  type Session,
  type SessionStore,
} from '@deepseek-chat/slice-conversations'
import { createTestSlice } from './harness.js'
import { memorySessionStore } from './memorySessionStore.js'
import { createStoreEnv } from './store_harness.js'

const makeBranchedSession = (overrides: Partial<Session> = {}): Session => ({
  id: 's-md',
  title: 'Q3/Budget: Plan*?',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_050_000,
  rootMessageId: 'u1',
  messages: [
    {
      id: 'u1',
      parentId: null,
      selectedChildId: 'a1-visible',
      role: 'user',
      content: 'Compare quarterly revenue for Acme Corp',
      files: [
        {
          id: 'blob-csv',
          serverId: null,
          name: 'q3_revenue_report.csv',
          size: 512,
          isImage: false,
          mimeType: 'text/csv',
        },
      ],
      createdAt: 1_700_000_000_000,
    },
    {
      id: 'a1-hidden',
      parentId: 'u1',
      role: 'assistant',
      createdAt: 1_700_000_010_000,
      model: 'deepseek-chat',
      thinking: false,
      status: 'done',
      blocks: [{ type: 'text', text: 'HIDDEN_BRANCH_SECRET_TOKEN' }],
    },
    {
      id: 'a1-visible',
      parentId: 'u1',
      selectedChildId: 'u2',
      role: 'assistant',
      createdAt: 1_700_000_020_000,
      model: 'deepseek-chat',
      thinking: true,
      status: 'done',
      blocks: [
        { type: 'thinking', thinking: 'HIDDEN_REASONING_NEVER_EXPORTED', startedAt: 1, endedAt: 2 },
        {
          type: 'tool_use',
          id: 'tc-search',
          name: 'web_search',
          input: { query: 'acme revenue' },
        },
        {
          type: 'tool_result',
          tool_use_id: 'tc-search',
          content: 'ok',
          status: 'ok',
          sources: [
            {
              title: 'Acme Q3 Filing',
              url: 'https://investor.acme.example/q3',
              snippet: 'Revenue rose 18%',
              siteName: 'Acme Investor',
              publishedAt: null,
            },
            {
              title: 'Market Recap',
              url: 'https://news.example/acme-q3',
              snippet: 'Strong quarter',
              siteName: null,
              publishedAt: null,
            },
          ],
        },
        {
          type: 'tool_use',
          id: 'tc-file',
          name: 'present_file',
          input: { path: 'summary.md' },
        },
        {
          type: 'tool_result',
          tool_use_id: 'tc-file',
          content: 'presented',
          status: 'ok',
          files: [
            {
              id: 'blob-deliv',
              name: 'summary.md',
              title: 'Executive Summary',
              mimeType: 'text/markdown',
              size: 1024,
            },
          ],
        },
        {
          type: 'text',
          text: 'Revenue grew 18% [citation:1] beating consensus [ref:2].',
        },
      ],
    },
    {
      id: 'u2',
      parentId: 'a1-visible',
      selectedChildId: 'a2-error',
      role: 'user',
      content: 'Retry the forecast',
      files: [],
      createdAt: 1_700_000_030_000,
    },
    {
      id: 'a2-error',
      parentId: 'u2',
      role: 'assistant',
      createdAt: 1_700_000_040_000,
      model: 'deepseek-chat',
      thinking: false,
      status: 'error',
      error: { kind: 'http', status: 429, message: 'rate limited' },
      blocks: [],
    },
  ],
  ...overrides,
})

describe('conversations: pinning invariants', () => {
  it('pins and unpins loaded and unloaded sessions in IndexedDB without mutating updatedAt', async () => {
    const dbName = `deepseek-pin-test-${Date.now()}-${Math.random()}`
    const idb = createIndexedDbSessionStore(dbName)
    const slice = createTestSlice({ sessions: idb })
    await slice.commands.init()

    const s1 = makeBranchedSession({ id: 's-pin-1', title: 'First', updatedAt: 10_000 })
    const s2 = makeBranchedSession({ id: 's-pin-2', title: 'Second', updatedAt: 20_000 })
    await slice.replaceSessions(async () => ({ sessions: [s1, s2], blobs: [] }))

    // Pin unloaded session s1 and loaded session s2
    slice.commands.selectSession('s-pin-2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    slice.commands.pinSession('s-pin-1', true)
    slice.commands.pinSession('s-pin-2', true)
    await new Promise((resolve) => setTimeout(resolve, 30))

    const pinnedSummaries = slice.getState().sessions
    assert.equal(pinnedSummaries.find((s) => s.id === 's-pin-1')?.pinned, true)
    assert.equal(pinnedSummaries.find((s) => s.id === 's-pin-1')?.updatedAt, 10_000)
    assert.equal(pinnedSummaries.find((s) => s.id === 's-pin-2')?.pinned, true)
    assert.equal(pinnedSummaries.find((s) => s.id === 's-pin-2')?.updatedAt, 20_000)

    // Unpin s2 and verify persistence across a fresh slice instance sharing the same DB
    slice.commands.pinSession('s-pin-2', false)
    await new Promise((resolve) => setTimeout(resolve, 30))
    slice.dispose()

    const idb2 = createIndexedDbSessionStore(dbName)
    const slice2 = createTestSlice({ sessions: idb2 })
    await slice2.commands.init()
    const reloaded = slice2.getState().sessions
    assert.equal(reloaded.find((s) => s.id === 's-pin-1')?.pinned, true)
    assert.equal(reloaded.find((s) => s.id === 's-pin-1')?.updatedAt, 10_000)
    assert.equal(Boolean(reloaded.find((s) => s.id === 's-pin-2')?.pinned), false)
    assert.equal(reloaded.find((s) => s.id === 's-pin-2')?.updatedAt, 20_000)
    slice2.dispose()
    idb2.close?.()
    idb.close?.()
  })
})

describe('conversations: standalone Markdown export', () => {
  it('exports active visible branch with linked citations, sources, files, sanitized filename, and notice fallback', async () => {
    const saved: { name: string; text: string }[] = []
    const locale = createLocaleStore('en-US')
    const slice = createTestSlice({
      locale,
      ui: {
        voice: null,
        openSettings: () => {},
        openInApp: null,
        saveFile: async (name, blob) => {
          saved.push({ name, text: await blob.text() })
        },
      },
    })
    await slice.commands.init()
    await slice.replaceSessions(async () => ({ sessions: [makeBranchedSession()], blobs: [] }))

    const ok = await slice.commands.exportSessionMarkdown('s-md')
    assert.equal(ok, true)
    assert.equal(saved.length, 1)

    const exported = saved[0]
    assert.ok(exported)
    assert.ok(exported.name.endsWith('.md'))
    assert.doesNotMatch(exported.name, /[/\\:*?"<>|]/)
    assert.match(exported.text, /^# Q3\/Budget: Plan\*\?/m)
    assert.match(exported.text, /Compare quarterly revenue for Acme Corp/)
    assert.match(
      exported.text,
      /\[Acme Q3 Filing\]\(https:\/\/investor\.acme\.example\/q3\)/,
      'must convert [citation:1] into a Markdown link'
    )
    assert.match(
      exported.text,
      /\[Market Recap\]\(https:\/\/news\.example\/acme-q3\)/,
      'must convert [ref:2] into a Markdown link'
    )
    assert.doesNotMatch(exported.text, /\[(?:citation|ref):\d+\]/)
    assert.match(exported.text, /q3_revenue_report\.csv/)
    assert.match(exported.text, /Executive Summary/)
    assert.match(exported.text, /### Sources/)
    assert.match(exported.text, /\[Acme Q3 Filing\]\(https:\/\/investor\.acme\.example\/q3\)/)
    assert.match(exported.text, /Too many requests\. Please try again later\./)
    assert.doesNotMatch(exported.text, /HIDDEN_BRANCH_SECRET_TOKEN/)
    assert.doesNotMatch(exported.text, /HIDDEN_REASONING_NEVER_EXPORTED/)
    slice.dispose()
  })

  it('reports error notice and returns false when saveFile rejects', async () => {
    const notify = memoryNoticePort()
    const slice = createTestSlice({
      locale: createLocaleStore('en-US'),
      notify,
      ui: {
        voice: null,
        openSettings: () => {},
        openInApp: null,
        saveFile: async () => {
          throw new Error('disk full')
        },
      },
    })
    await slice.commands.init()
    await slice.replaceSessions(async () => ({ sessions: [makeBranchedSession()], blobs: [] }))

    const ok = await slice.commands.exportSessionMarkdown('s-md')
    assert.equal(ok, false)
    assert.equal(notify.history.length, 1)
    assert.equal(notify.history[0]?.tone, 'error')
    slice.dispose()
  })
})

describe('conversations: local search, IndexedDB v2 backfill, & turn reveal', () => {
  it('lazily backfills pre-v2 IndexedDB sessions, ranks title > file > message, ignores hidden branches, and reveals matched turn', async () => {
    const dbName = `deepseek-v1-upgrade-${Date.now()}-${Math.random()}`

    // Seed a legacy v1 IndexedDB database without a `searchIndex` object store.
    const legacyDb = await openDB(dbName, 1, {
      upgrade(db) {
        db.createObjectStore('sessions', { keyPath: 'id' })
        const summaries = db.createObjectStore('sessionSummaries', { keyPath: 'id' })
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      },
    })
    const titleSession = makeBranchedSession({
      id: 's-title',
      title: 'Aurora Planning Guide',
      updatedAt: 1000,
    })
    const fileSession = makeBranchedSession({
      id: 's-file',
      title: 'Weekly Notes',
      updatedAt: 2000,
      messages: [
        {
          id: 'uf1',
          parentId: null,
          selectedChildId: 'af1',
          role: 'user',
          content: 'Please inspect the attachment',
          files: [
            {
              id: 'bf1',
              serverId: null,
              name: 'aurora_metrics.csv',
              size: 12,
              isImage: false,
              mimeType: 'text/csv',
            },
          ],
          createdAt: 2000,
        },
        {
          id: 'af1',
          parentId: 'uf1',
          role: 'assistant',
          createdAt: 2001,
          model: 'deepseek-chat',
          thinking: false,
          status: 'done',
          blocks: [{ type: 'text', text: 'Looks clean.' }],
        },
      ],
      rootMessageId: 'uf1',
    })
    const messageSession = makeBranchedSession({
      id: 's-msg',
      title: 'Deep Dive',
      updatedAt: 3000,
      pinned: true,
      messages: [
        {
          id: 'um1',
          parentId: null,
          selectedChildId: 'am1',
          role: 'user',
          content: 'Tell me about northern lights',
          files: [],
          createdAt: 3000,
        },
        {
          id: 'am1',
          parentId: 'um1',
          role: 'assistant',
          createdAt: 3001,
          model: 'deepseek-chat',
          thinking: false,
          status: 'done',
          blocks: [{ type: 'text', text: 'The aurora borealis occurs in the thermosphere.' }],
        },
        {
          id: 'am1-hidden',
          parentId: 'um1',
          role: 'assistant',
          createdAt: 3002,
          model: 'deepseek-chat',
          thinking: false,
          status: 'done',
          blocks: [{ type: 'text', text: 'OBSOLETE_BRANCH_PHRASE' }],
        },
      ],
      rootMessageId: 'um1',
    })

    for (const session of [titleSession, fileSession, messageSession]) {
      await legacyDb.put('sessions', session)
      await legacyDb.put('sessionSummaries', {
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.pinned ? { pinned: true } : {}),
        fileIds: [],
      })
    }
    legacyDb.close()

    // Open with v2 store via conversations slice (triggers upgrade + lazy backfill on search)
    const idb: SessionStore = createIndexedDbSessionStore(dbName)
    let activePanel = false
    const panelLayout: PanelLayout = {
      activeSessionId: null,
      animating: false,
      resizing: false,
      overlayLocked: false,
      width: 400,
    }
    const activityPanel: PanelSlot = {
      useStageSize: () => null,
      setStageSize: () => undefined,
      setResizing: () => undefined,
      isResizing: () => false,
      isOpen: () => activePanel,
      open: () => {
        activePanel = true
      },
      close: () => {
        activePanel = false
      },
      setAnimating: () => undefined,
      getLayout: () => panelLayout,
      subscribe: () => () => {},
      useLayout: (select) => select(panelLayout),
    }
    const slice = createTestSlice({
      sessions: idb,
      activityPanel,
    })
    await slice.commands.init()

    // Empty query lists Pinned before Recent
    const browseHits = await slice.commands.search('')
    assert.deepEqual(
      browseHits.map((h) => [h.session.id, h.section]),
      [
        ['s-msg', 'pinned'],
        ['s-file', 'recent'],
        ['s-title', 'recent'],
      ]
    )

    // Query "aurora" backfills pre-v2 sessions and ranks title > file > message
    const auroraHits = await slice.commands.search('aurora')
    assert.deepEqual(
      auroraHits.map((h) => [h.session.id, h.matchKind]),
      [
        ['s-title', 'title'],
        ['s-file', 'file'],
        ['s-msg', 'message'],
      ]
    )
    const msgHit = auroraHits.find((h) => h.session.id === 's-msg')
    assert.equal(msgHit?.matchedTurnId, 'am1')
    assert.match(msgHit?.snippet ?? '', /aurora borealis/i)

    // Hidden sibling branch text is NOT indexed
    const hiddenHits = await slice.commands.search('OBSOLETE_BRANCH_PHRASE')
    assert.deepEqual(hiddenHits, [])

    // Multi-term AND query across prompt + reply matches s-msg and jumps to turn am1
    const multiHits = await slice.commands.search('northern thermosphere')
    assert.deepEqual(
      multiHits.map((h) => h.session.id),
      ['s-msg']
    )

    // Selecting a message hit activates the session and emits revealTurn for matchedTurnId
    slice.commands.selectSearchHit('s-msg', 'am1')
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(slice.getState().activeId, 's-msg')
    assert.equal(slice.activity?.getRevealRequest()?.sessionId, 's-msg')
    assert.equal(slice.activity?.getRevealRequest()?.messageId, 'am1')

    slice.dispose()
    idb.close?.()
  })
})

describe('conversations: persistent custom instructions (KV-cache safety & compaction parity)', () => {
  it('omits section when blank, appends static em-dash-free tail when set, and matches byte-identically in manual compaction', async () => {
    let instructions = '   \n\t  '
    const env = createStoreEnv({
      getCustomInstructions: () => instructions,
    })
    await env.slice.commands.init()
    env.respondWith(() => ({ text: 'First answer.' }))

    env.slice.commands.setDraft(null, 'Hello')
    assert.equal(env.slice.commands.send(null), true)
    await env.slice.commands.whenIdle()
    const baseSystem = env.requests[0]?.system
    assert.ok(baseSystem)
    assert.doesNotMatch(baseSystem, /User preferences/)

    // Now set custom instructions with CRLF and trailing spaces
    instructions = '  Always respond in plain English.\r\nUse metric units.  '
    const sessionId = env.slice.getState().activeId
    assert.ok(sessionId)
    env.slice.commands.setDraft(sessionId, 'Second question')
    assert.equal(env.slice.commands.send(sessionId), true)
    await env.slice.commands.whenIdle()

    const customSystem = env.requests[1]?.system
    assert.ok(customSystem)
    assert.ok(
      customSystem.startsWith(baseSystem + '\n\n'),
      'core + tool system prefix must stay byte-identical for KV-cache reuse'
    )
    assert.match(customSystem, /User preferences/)
    assert.match(customSystem, /Always respond in plain English\.\nUse metric units\.$/)
    assert.doesNotMatch(customSystem, /\r/)
    assert.doesNotMatch(
      customSystem,
      /\u2014/,
      'custom instructions wrapper must not introduce em dashes'
    )

    // Manual compaction must use the EXACT same system prompt for cache reuse
    env.respondWith(() => ({
      text: '## Goal\nTest compaction.\n\n## Next Steps\nContinue testing.',
    }))
    const compacted = await env.slice.commands.compact(sessionId)
    assert.equal(compacted, 'compacted')
    assert.equal(
      env.requests[2]?.system,
      customSystem,
      'manual compaction must send byte-identical system prompt to hit hot KV cache'
    )

    env.slice.dispose()
  })

  it('freezes custom instructions once per turn across tool rounds and picks up updates on the next turn', async () => {
    let instructions = 'INITIAL_TURN_DIRECTIVE'
    const env = createStoreEnv({
      toolNames: ['ping'],
      getCustomInstructions: () => instructions,
    })
    await env.slice.commands.init()

    let round = 0
    env.respondWith(() => {
      round += 1
      if (round === 1) {
        return { calls: [{ name: 'ping', input: {} }] }
      }
      return { text: 'Finished.' }
    })
    env.runToolsWith(async () => {
      instructions = 'UPDATED_NEXT_TURN_DIRECTIVE'
      return { content: 'pong', status: 'ok' }
    })

    env.slice.commands.setDraft(null, 'Run ping')
    assert.equal(env.slice.commands.send(null), true)
    await env.slice.commands.whenIdle()

    assert.equal(env.requests.length, 2)
    assert.match(env.requests[0]?.system ?? '', /INITIAL_TURN_DIRECTIVE/)
    assert.equal(
      env.requests[1]?.system,
      env.requests[0]?.system,
      'system prompt must stay byte-identical across tool rounds within the same turn'
    )
    assert.doesNotMatch(env.requests[1]?.system ?? '', /UPDATED_NEXT_TURN_DIRECTIVE/)

    // Next turn picks up the updated instructions
    const sessionId = env.slice.getState().activeId
    assert.ok(sessionId)
    env.slice.commands.setDraft(sessionId, 'Follow up')
    assert.equal(env.slice.commands.send(sessionId), true)
    await env.slice.commands.whenIdle()

    assert.equal(env.requests.length, 3)
    assert.match(env.requests[2]?.system ?? '', /UPDATED_NEXT_TURN_DIRECTIVE/)
    assert.doesNotMatch(env.requests[2]?.system ?? '', /INITIAL_TURN_DIRECTIVE/)

    env.slice.dispose()
  })
})

describe('conversations: archived chats invariants', () => {
  it('archives loaded and unloaded chats without mutating updatedAt, clears pin, and supports Undo', async () => {
    const dbName = `deepseek-archive-test-${Date.now()}-${Math.random()}`
    const idb = createIndexedDbSessionStore(dbName)
    const notices = memoryNoticePort()
    const slice = createTestSlice({ sessions: idb, notify: notices })
    await slice.commands.init()

    const s1 = makeBranchedSession({
      id: 's-arch-1',
      title: 'Pinned Active',
      pinned: true,
      updatedAt: 10_000,
    })
    const s2 = makeBranchedSession({ id: 's-arch-2', title: 'Unloaded Active', updatedAt: 20_000 })
    await slice.replaceSessions(async () => ({ sessions: [s1, s2], blobs: [] }))

    // Select & load s1, keep s2 unloaded.
    slice.commands.selectSession('s-arch-1')
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(slice.getState().activeId, 's-arch-1')

    // Archive active pinned chat s1.
    assert.equal(await slice.commands.archiveSession('s-arch-1', true), true)
    assert.equal(slice.getState().activeId, null, 'archiving the active chat returns to new-chat')
    const archivedS1 = slice.getState().sessions.find((s) => s.id === 's-arch-1')
    assert.equal(archivedS1?.archived, true)
    assert.equal(archivedS1?.pinned, undefined, 'archiving clears pinned')
    assert.equal(archivedS1?.updatedAt, 10_000, 'archiving must not mutate updatedAt')
    assert.equal(typeof archivedS1?.archivedAt, 'number')

    // Notice offers Undo, which restores archived=false, pinned=true, and activeId.
    const lastNotice = notices.history.at(-1)
    assert.ok(lastNotice?.action, 'archive notice must carry an Undo action')
    lastNotice.action.onAction()
    await new Promise((resolve) => setTimeout(resolve, 25))
    const undoneS1 = slice.getState().sessions.find((s) => s.id === 's-arch-1')
    assert.equal(Boolean(undoneS1?.archived), false)
    assert.equal(undoneS1?.pinned, true, 'Undo restores prior pinned state')
    assert.equal(slice.getState().activeId, 's-arch-1', 'Undo re-selects previously active chat')

    // Archive unloaded session s2 and verify IndexedDB persistence across reload.
    assert.equal(await slice.commands.archiveSession('s-arch-2', true), true)
    await new Promise((resolve) => setTimeout(resolve, 25))
    const reloaded = createTestSlice({ sessions: createIndexedDbSessionStore(dbName) })
    await reloaded.commands.init()
    const reloadedS2 = reloaded.getState().sessions.find((s) => s.id === 's-arch-2')
    assert.equal(reloadedS2?.archived, true)
    assert.equal(reloadedS2?.updatedAt, 20_000)
    assert.equal(reloaded.getArchivedChatsState().activeCount, 1)
    assert.deepEqual(
      reloaded.getArchivedChatsState().archived.map((s) => s.id),
      ['s-arch-2']
    )

    // Unarchive s2 and verify persistence.
    assert.equal(await reloaded.commands.archiveSession('s-arch-2', false, { silent: true }), true)
    assert.equal(reloaded.getArchivedChatsState().archived.length, 0)
    assert.equal(reloaded.getArchivedChatsState().activeCount, 2)

    reloaded.dispose()
    slice.dispose()
    idb.close?.()
  })

  it('enforces read-only mutations on archived chats while keeping read, branch switch, rename, export, and delete working', async () => {
    const exported: string[] = []
    let fetchCalls = 0
    const slice = createTestSlice({
      fetch: async () => {
        fetchCalls += 1
        throw new Error('archived chat must not call model API')
      },
      ui: {
        voice: null,
        openSettings: () => {},
        openInApp: null,
        saveFile: async (name) => {
          exported.push(name)
        },
      },
    })
    await slice.commands.init()
    const session = makeBranchedSession({ id: 's-ro', title: 'Read Only Chat', updatedAt: 50_000 })
    await slice.replaceSessions(async () => ({ sessions: [session], blobs: [] }))
    slice.commands.selectSession('s-ro')
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(await slice.commands.archiveSession('s-ro', true, { silent: true }), true)

    // Re-open the archived chat to view it.
    slice.commands.selectSession('s-ro')
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(slice.getState().activeId, 's-ro')

    // Mutating commands are refused on archived chats.
    slice.commands.setDraft('s-ro', 'Should not send')
    assert.equal(slice.commands.send('s-ro'), false)
    assert.equal(slice.commands.edit('s-ro', 'u1', 'Edited'), false)
    slice.commands.regenerate('s-ro', 'a1-visible')
    slice.commands.continueReply('s-ro', 'a2-error')
    assert.equal(await slice.commands.compact('s-ro'), 'failed')
    slice.commands.pinSession('s-ro', true)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-ro')?.pinned, undefined)
    assert.equal(fetchCalls, 0, 'archived chat must never issue model requests')

    // Read-safe & housekeeping actions still work.
    slice.commands.selectVersion('s-ro', 'a1-hidden')
    assert.equal(slice.getChatMessages('s-ro').at(-1)?.id, 'a1-hidden')
    slice.commands.renameSession('s-ro', 'Renamed Archive')
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-ro')?.title, 'Renamed Archive')
    assert.equal(await slice.commands.exportSessionMarkdown('s-ro'), true)
    assert.equal(exported.length, 1)
    assert.equal(await slice.commands.removeSession('s-ro'), true)
    assert.equal(slice.getState().sessions.length, 0)

    slice.dispose()
  })

  it('archives all active sessions atomically while preserving already-archived timestamps, and integrates with Cmd+K search', async () => {
    const dbName = `deepseek-archive-search-${Date.now()}-${Math.random()}`
    const idb = createIndexedDbSessionStore(dbName)
    const slice = createTestSlice({ sessions: idb })
    await slice.commands.init()

    const active = makeBranchedSession({
      id: 's-act',
      title: 'Aurora Active Notes',
      pinned: true,
      updatedAt: 30_000,
    })
    const archived = makeBranchedSession({
      id: 's-old',
      title: 'Aurora Archived Notes',
      archived: true,
      archivedAt: 12_345,
      updatedAt: 10_000,
    })
    await slice.replaceSessions(async () => ({ sessions: [active, archived], blobs: [] }))

    // Empty search hides archived when active chats exist.
    const emptyWithActive = await slice.commands.search('')
    assert.deepEqual(
      emptyWithActive.map((h) => ({ id: h.session.id, section: h.section })),
      [{ id: 's-act', section: 'pinned' }]
    )

    // Non-empty search returns active in `results` followed by archived in `archived`.
    const queryHits = await slice.commands.search('aurora')
    assert.deepEqual(
      queryHits.map((h) => ({ id: h.session.id, section: h.section })),
      [
        { id: 's-act', section: 'results' },
        { id: 's-old', section: 'archived' },
      ]
    )

    // Bulk archive all active chats preserves already-archived session's archivedAt.
    const archivedCount = await slice.commands.archiveAllActive()
    assert.equal(archivedCount, 1)
    assert.equal(slice.getArchivedChatsState().activeCount, 0)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-old')?.archivedAt, 12_345)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-act')?.pinned, undefined)

    // Empty search falls back to archived chats when zero active chats exist.
    const emptyAllArchived = await slice.commands.search('')
    assert.deepEqual(
      emptyAllArchived.map((h) => ({ id: h.session.id, section: h.section })),
      [
        { id: 's-act', section: 'archived' },
        { id: 's-old', section: 'archived' },
      ]
    )

    // Selecting an archived hit opens it cleanly.
    slice.commands.selectSearchHit('s-old')
    assert.equal(slice.getState().activeId, 's-old')

    // Unarchiving and re-archiving with explicit archivedAt preserves the prior timestamp.
    assert.equal(await slice.commands.archiveSession('s-old', false, { silent: true }), true)
    assert.equal(slice.getArchivedChatsState().archived.length, 1)
    assert.equal(
      await slice.commands.archiveSession('s-old', true, { archivedAt: 12_345, silent: true }),
      true
    )
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-old')?.archivedAt, 12_345)

    // Bulk unarchive restores all archived chats atomically across IndexedDB and memory.
    const restoredCount = await slice.commands.unarchiveAllArchived()
    assert.equal(restoredCount, 2)
    assert.equal(slice.getArchivedChatsState().archived.length, 0)
    assert.equal(slice.getArchivedChatsState().activeCount, 2)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-old')?.updatedAt, 10_000)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-act')?.updatedAt, 30_000)
    assert.equal(await slice.commands.unarchiveAllArchived(), 0)

    slice.dispose()
    idb.close?.()
  })

  it('unarchiveAllArchived preserves active pinned chats and leaves state intact on storage failure', async () => {
    const pinnedActive = makeBranchedSession({
      id: 's-pin',
      title: 'Pinned Active',
      pinned: true,
      updatedAt: 30_000,
    })
    const archivedOne = makeBranchedSession({
      id: 's-arch-a',
      title: 'Archived A',
      archived: true,
      archivedAt: 11_111,
      updatedAt: 15_000,
    })

    let failUnarchiveAll = true
    const baseStore = memorySessionStore([pinnedActive, archivedOne])
    const flakyStore: SessionStore = {
      ...baseStore,
      unarchiveAllArchived: async () => {
        if (failUnarchiveAll) {
          throw new Error('disk full')
        }
        await baseStore.unarchiveAllArchived?.()
      },
    }

    const slice = createTestSlice({ sessions: flakyStore })
    await slice.commands.init()

    await assert.rejects(() => slice.commands.unarchiveAllArchived(), /disk full/)
    assert.equal(slice.getArchivedChatsState().archived.length, 1)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-arch-a')?.archived, true)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-pin')?.pinned, true)

    failUnarchiveAll = false
    assert.equal(await slice.commands.unarchiveAllArchived(), 1)
    assert.equal(slice.getArchivedChatsState().archived.length, 0)
    assert.equal(slice.getArchivedChatsState().activeCount, 2)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-pin')?.pinned, true)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-arch-a')?.archived, undefined)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-arch-a')?.archivedAt, undefined)
    assert.equal(slice.getState().sessions.find((s) => s.id === 's-arch-a')?.updatedAt, 15_000)

    slice.dispose()
  })
})
