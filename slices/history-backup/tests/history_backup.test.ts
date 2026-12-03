import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobEntry } from '@deepseek-chat/spine/ports'
import { memoryBlobStore, memoryNoticePort } from '@deepseek-chat/test-support'
import {
  BackupError,
  createHistoryBackupSlice,
  type BackupSession,
} from '@deepseek-chat/slice-history-backup'

// ---------- test-local minimal ZIP builder (stored entries + real CRC32) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Builds a valid uncompressed ZIP File directly in tests without importing slice codec internals. */
const buildTestZip = (
  entries: readonly { readonly name: string; readonly content: string | Uint8Array }[],
  fileName = 'test.zip'
): File => {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const dataBytes =
      typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content
    const crc = crc32(dataBytes)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true) // UTF-8
    lv.setUint16(8, 0, true) // stored
    lv.setUint32(14, crc, true)
    lv.setUint32(18, dataBytes.length, true)
    lv.setUint32(22, dataBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    localParts.push(local, dataBytes)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, dataBytes.length, true)
    cv.setUint32(24, dataBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)

    offset += local.length + dataBytes.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const out = new Uint8Array(offset + centralSize + eocd.length)
  let pos = 0
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos)
    pos += part.length
  }
  return new File([out], fileName, { type: 'application/zip' })
}

/** Reads stored entries from a test-exported ZIP via its central directory (supports data descriptors). */
const readTestZipEntries = async (blob: Blob): Promise<Map<string, Uint8Array>> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder('utf-8')
  const entries = new Map<string, Uint8Array>()

  let eocd = bytes.length - 22
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) {
    eocd -= 1
  }
  assert.ok(eocd >= 0, 'ZIP must contain EOCD record')
  const entryCount = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)

  let cursor = cdOffset
  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const compSize = view.getUint32(cursor + 20, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen))

    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    entries.set(name, bytes.subarray(dataStart, dataStart + compSize))
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

// ---------- fixtures & helpers ----------

const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

const makeSession = (
  id: string,
  title: string,
  blocks: Extract<BackupSession['messages'][number], { role: 'assistant' }>['blocks']
): BackupSession => ({
  id,
  title,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_010_000,
  rootMessageId: 'u1',
  messages: [
    {
      id: 'u1',
      parentId: null,
      selectedChildId: 'a1',
      role: 'user',
      content: 'Hello',
      files: [
        {
          id: 'img-1',
          serverId: null,
          name: 'pic.png',
          size: pngHeader.byteLength,
          isImage: true,
          mimeType: 'image/png',
        },
      ],
      createdAt: 1_700_000_000_000,
    },
    {
      id: 'a1',
      parentId: 'u1',
      role: 'assistant',
      createdAt: 1_700_000_005_000,
      model: 'deepseek-flash',
      thinking: true,
      enabledCapabilities: { 'web-research': true },
      prefix: true,
      status: 'done',
      blocks,
    },
  ],
})

const seeded = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const IMAGE_FIXTURES: readonly {
  readonly mime: string
  readonly ext: string
  readonly header: readonly number[]
}[] = [
  { mime: 'image/png', ext: 'png', header: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', ext: 'jpg', header: [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10] },
  { mime: 'image/gif', ext: 'gif', header: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  {
    mime: 'image/webp',
    ext: 'webp',
    header: [0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
  },
]

const visibleBranchOf = (session: BackupSession) => {
  const byId = new Map(session.messages.map((m) => [m.id, m]))
  const items: { role: 'user' | 'assistant'; text: string }[] = []
  let current = session.rootMessageId ? byId.get(session.rootMessageId) : undefined
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.role === 'user') {
      items.push({ role: 'user', text: current.content })
    } else {
      const text = current.blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('')
      items.push({ role: 'assistant', text })
    }
    const nextId = current.selectedChildId
    current = nextId ? byId.get(nextId) : undefined
  }
  return items
}

// ---------- tests ----------

describe('slice-history-backup: round-trip export, import, clear, custom & unknown tool serialization', () => {
  it('exports, clears, re-imports images + custom tool blocks + unknown-tool fenced Markdown fallback, and guards pre-flight failures', async () => {
    const blobs = memoryBlobStore([
      { id: 'img-1', blob: new Blob([pngHeader], { type: 'image/png' }) },
    ])
    let sessions: BackupSession[] = [
      makeSession('sess-1', 'Custom Tool Chat', [
        { type: 'text', text: 'Before tool.' },
        { type: 'tool_use', id: 'c1', name: 'calc', input: { expr: '6*7' } },
        { type: 'tool_result', tool_use_id: 'c1', content: '42', status: 'ok' },
        { type: 'tool_use', id: 'c2', name: 'unknown_tool', input: { code: 'x = 1' } },
        { type: 'tool_result', tool_use_id: 'c2', content: 'mystery-out', status: 'ok' },
        { type: 'text', text: 'After tool.' },
      ]),
    ]

    const slice = createHistoryBackupSlice({
      blobs,
      notify: memoryNoticePort(),
      now: () => new Date(2026, 10, 24),
      serializeToolBlock: (call, result) =>
        call.name === 'calc'
          ? [{ type: 'MARKDOWN', content: `\`\`\`calc\n6*7 = ${result?.content ?? ''}\n\`\`\`` }]
          : null,
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(({ id, title, createdAt, updatedAt }) => ({
            id,
            title,
            createdAt,
            updatedAt,
          })),
          loadSession: async (id) => sessions.find((s) => s.id === id),
        }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          sessions = [...next.sessions]
          await blobs.replaceAll(next.blobs as BlobEntry[])
          return sessions.length
        },
        useState: () => ({ replacing: false, empty: sessions.length === 0 }),
      },
    })

    const exported = await slice.exportHistory()
    assert.equal(exported.name, 'simple_syrup_data-2026-11-24.zip')

    await slice.clearHistory()
    assert.equal(sessions.length, 0)
    assert.equal(await blobs.get('img-1'), undefined)

    const importedCount = await slice.importHistory(
      new File([exported.blob], exported.name, { type: 'application/zip' })
    )
    assert.equal(importedCount, 1)
    assert.equal(sessions[0]?.title, 'Custom Tool Chat')
    assert.equal(sessions[0]?.messages[0]?.role, 'user')
    if (sessions[0]?.messages[0]?.role === 'user') {
      assert.equal(sessions[0].messages[0].files[0]?.mimeType, 'image/png')
    }
    const restoredBlob = await blobs.get('img-1')
    assert.ok(restoredBlob)
    assert.equal(restoredBlob.type, 'image/png')

    const reply = sessions[0]?.messages[1]
    assert.equal(reply?.role, 'assistant')
    if (reply?.role === 'assistant') {
      // Lossless v4 restore keeps structured tool blocks intact instead of flattening them.
      assert.ok(reply.blocks.some((b) => b.type === 'tool_use' && b.name === 'calc'))
      assert.ok(
        reply.blocks.some(
          (b) => b.type === 'tool_result' && b.tool_use_id === 'c1' && b.content === '42'
        )
      )
      assert.ok(reply.blocks.some((b) => b.type === 'tool_use' && b.name === 'unknown_tool'))
      assert.ok(
        reply.blocks.some(
          (b) => b.type === 'tool_result' && b.tool_use_id === 'c2' && b.content === 'mystery-out'
        )
      )
    }

    // Portable v3 layer inside the same v4 ZIP still delegates to serializeToolBlock & fallback.
    const zipEntries = await readTestZipEntries(exported.blob)
    const v3Json = zipEntries.get('chat_sessions/sess-1.json')
    assert.ok(v3Json, 'v4 archive must include portable v3 chat_sessions entry')
    const v3Text = new TextDecoder('utf-8').decode(v3Json)
    assert.match(v3Text, /```calc\\n6\*7 = 42\\n```/)
    assert.match(v3Text, /```\\nx = 1\\n```/)
    assert.match(v3Text, /```text\\nmystery-out\\n```/)

    // Rejects invalid ZIP before invoking replaceHistory
    let replaceCalled = false
    const guardSlice = createHistoryBackupSlice({
      blobs: memoryBlobStore(),
      sessions: {
        snapshotForExport: () => ({ summaries: [], loadSession: async () => undefined }),
        replaceHistory: async () => {
          replaceCalled = true
          return 0
        },
        useState: () => ({ replacing: false, empty: true }),
      },
    })
    await assert.rejects(
      () => guardSlice.importHistory(new File(['not a zip'], 'bad.zip')),
      (error: unknown) => guardSlice.historyErrorText(error) !== null
    )
    assert.equal(replaceCalled, false)

    slice.dispose()
    guardSlice.dispose()
  })

  it('imports TOOL_SEARCH and TOOL_OPEN as client web-research blocks with sources and ignores legacy READ_LINK and TOOL_FIND', async () => {
    const blobs = memoryBlobStore()
    let importedSessions: BackupSession[] = []
    const slice = createHistoryBackupSlice({
      blobs,
      sessions: {
        snapshotForExport: () => ({ summaries: [], loadSession: async () => undefined }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          importedSessions = [...next.sessions]
          return importedSessions.length
        },
        useState: () => ({ replacing: false, empty: true }),
      },
    })

    const legacySession = {
      id: 'legacy-search-session',
      title: 'Research Archive',
      pinned: false,
      current_message_id: 2,
      inserted_at: '2026-04-01T00:00:00.000Z',
      updated_at: '2026-04-01T00:01:00.000Z',
      messages: [
        {
          id: 1,
          parent_id: null,
          role: 'USER',
          status: 'FINISHED',
          thinking_enabled: false,
          search_enabled: true,
          accumulated_token_usage: 0,
          inserted_at: '2026-04-01T00:00:00.000Z',
          fragments: [{ type: 'REQUEST', content: 'Find specs' }],
        },
        {
          id: 2,
          parent_id: 1,
          role: 'ASSISTANT',
          status: 'FINISHED',
          thinking_enabled: false,
          search_enabled: true,
          accumulated_token_usage: 120,
          inserted_at: '2026-04-01T00:00:10.000Z',
          fragments: [
            {
              type: 'TOOL_SEARCH',
              status: 'FINISHED',
              queries: ['standard messages api'],
              results: [
                {
                  url: 'https://docs.example/api',
                  title: 'Messages API',
                  snippet: 'Standard schema',
                  published_at: null,
                  site_name: 'docs.example',
                  site_icon: null,
                },
              ],
            },
            {
              type: 'TOOL_OPEN',
              status: 'FINISHED',
              url: 'https://docs.example/guide',
              title: 'Guide',
              snippet: '',
              site_name: 'docs.example',
              published_at: null,
            },
            { type: 'TOOL_FIND', status: 'FINISHED', pattern: 'ignored' },
            {
              type: 'READ_LINK',
              results: [{ url: 'https://legacy.example', title: 'Legacy', signature: 'sig' }],
            },
            { type: 'RESPONSE', content: 'Done.' },
          ],
        },
      ],
    }

    const zip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 3 }) },
      { name: 'chat_sessions/legacy-search-session.json', content: JSON.stringify(legacySession) },
      {
        name: 'chat_session_index.json',
        content: JSON.stringify([
          {
            id: 'legacy-search-session',
            title: 'Research Archive',
            pinned: false,
            message_count: 2,
            inserted_at: '2026-04-01T00:00:00.000Z',
            updated_at: '2026-04-01T00:01:00.000Z',
          },
        ]),
      },
    ])
    assert.equal(await slice.importHistory(zip), 1)

    const assistantMsg = importedSessions[0]?.messages[1]
    assert.equal(assistantMsg?.role, 'assistant')
    if (assistantMsg?.role === 'assistant') {
      assert.deepEqual(
        assistantMsg.blocks.map((b) => (b.type === 'tool_use' ? `${b.type}:${b.name}` : b.type)),
        ['tool_use:web_search', 'tool_result', 'tool_use:web_scrape', 'tool_result', 'text']
      )
      const searchResult = assistantMsg.blocks[1]
      assert.equal(searchResult?.type, 'tool_result')
      if (searchResult?.type === 'tool_result') {
        assert.equal(searchResult.capability, 'web-research')
        assert.equal(searchResult.sources?.[0]?.url, 'https://docs.example/api')
      }
      const openResult = assistantMsg.blocks[3]
      assert.equal(openResult?.type, 'tool_result')
      if (openResult?.type === 'tool_result') {
        assert.equal(openResult.capability, 'web-research')
        assert.equal(openResult.sources?.[0]?.url, 'https://docs.example/guide')
      }
    }
    slice.dispose()
  })
})

describe('slice-history-backup: randomized round-trip (non-last branches), hostile ZIP guards, & queue serialization (SPEC 1-5)', () => {
  it('preserves multi-session trees, non-last active branches, assistant text, and exact image bytes/MIME across randomized export-clear-import cycles', async () => {
    let sawNonLastSelectedBranch = false

    for (let seed = 1; seed <= 20; seed += 1) {
      const rand = seeded(seed * 919 + 17)
      const nextInt = (max: number) => Math.floor(rand() * max)
      const sessionCount = 1 + nextInt(3)
      const expectedBlobs = new Map<string, { bytes: Uint8Array; mime: string }>()
      const initialSessions: BackupSession[] = []

      for (let sIdx = 0; sIdx < sessionCount; sIdx += 1) {
        const sid = `sess-${seed}-${sIdx}`
        const titlePool = [
          `Chat ${sIdx}`,
          `深度研究 #${sIdx}`,
          `Branch & Quotes "A/B" ${sIdx}`,
          `Topic ${seed}-${sIdx}`,
        ]
        const title = titlePool[nextInt(titlePool.length)] ?? `Chat ${sIdx}`
        const messages: BackupSession['messages'] = []
        let msgCounter = 0
        let parentId: string | null = null
        let rootMessageId: string | null = null
        const turns = 1 + nextInt(3)

        for (let t = 0; t < turns; t += 1) {
          // Always generate multiple sibling variants on Turn 0 for half the turns, and pick ANY variant
          // (including non-last variant 0!) so current_message_id != messages.at(-1) is genuinely exercised.
          const variants = t === 0 ? 2 + nextInt(2) : 1 + nextInt(2)
          const chosenVariant = nextInt(variants)
          if (variants > 1 && chosenVariant < variants - 1) {
            sawNonLastSelectedBranch = true
          }
          let chosenAssistantId: string | null = null

          for (let v = 0; v < variants; v += 1) {
            const uid = `${sid}-u${++msgCounter}`
            const aid = `${sid}-a${++msgCounter}`
            const fileCount = nextInt(3)
            const files: Extract<BackupSession['messages'][number], { role: 'user' }>['files'] = []
            for (let f = 0; f < fileCount; f += 1) {
              const kind = IMAGE_FIXTURES[nextInt(IMAGE_FIXTURES.length)] ?? IMAGE_FIXTURES[0]
              if (!kind) {
                continue
              }
              const fid = `${sid}-img-${msgCounter}-${f}`
              const payload = new Uint8Array(kind.header.length + 8)
              payload.set(kind.header, 0)
              for (let b = kind.header.length; b < payload.length; b += 1) {
                payload[b] = nextInt(256)
              }
              expectedBlobs.set(fid, { bytes: payload, mime: kind.mime })
              files.push({
                id: fid,
                serverId: null,
                name: `photo_${f}.${kind.ext}`,
                size: payload.byteLength,
                isImage: true,
                mimeType: kind.mime,
              })
            }
            messages.push({
              id: uid,
              parentId,
              selectedChildId: aid,
              role: 'user',
              content: `Prompt s${seed} t${t} v${v} 你好\nLine 2`,
              files,
              createdAt: 1_700_000_000_000 + msgCounter * 1000,
            })
            if (v === chosenVariant) {
              if (parentId !== null) {
                const parentMsg = messages.find((m) => m.id === parentId)
                if (parentMsg) {
                  parentMsg.selectedChildId = uid
                }
              } else {
                rootMessageId = uid
              }
            }

            const blocks: Extract<
              BackupSession['messages'][number],
              { role: 'assistant' }
            >['blocks'] = []
            if (rand() < 0.5) {
              blocks.push({ type: 'thinking', thinking: `Thought ${seed}-${t}-${v}` })
            }
            if (rand() < 0.5) {
              const toolName = rand() < 0.5 ? 'calc' : 'unknown_tool'
              const callId = `call-${msgCounter}`
              blocks.push({
                type: 'tool_use',
                id: callId,
                name: toolName,
                input: { n: msgCounter },
              })
              blocks.push({
                type: 'tool_result',
                tool_use_id: callId,
                content: `res-${msgCounter}`,
                status: 'ok',
              })
            }
            blocks.push({ type: 'text', text: `Answer s${seed} t${t} v${v}` })

            messages.push({
              id: aid,
              parentId: uid,
              role: 'assistant',
              createdAt: 1_700_000_000_500 + msgCounter * 1000,
              model: 'deepseek-flash',
              thinking: blocks.some((b) => b.type === 'thinking'),
              enabledCapabilities: {},
              status: 'done',
              blocks,
            })
            if (v === chosenVariant) {
              chosenAssistantId = aid
            }
          }
          parentId = chosenAssistantId
        }

        initialSessions.push({
          id: sid,
          title,
          createdAt: 1_700_000_000_000 + sIdx * 100,
          updatedAt: 1_700_000_100_000 + sIdx * 100,
          rootMessageId,
          messages,
        })
      }

      const blobs = memoryBlobStore(
        [...expectedBlobs.entries()].map(([id, entry]) => ({
          id,
          blob: new Blob([entry.bytes as Uint8Array<ArrayBuffer>], { type: entry.mime }),
        }))
      )
      let currentSessions = structuredClone(initialSessions)
      const slice = createHistoryBackupSlice({
        blobs,
        notify: memoryNoticePort(),
        now: () => new Date(2026, 10, 27),
        serializeToolBlock: (call, result) =>
          call.name === 'calc'
            ? [{ type: 'MARKDOWN', content: `\`\`\`calc\n${result?.content ?? ''}\n\`\`\`` }]
            : null,
        sessions: {
          snapshotForExport: () => ({
            summaries: currentSessions.map(({ id, title, createdAt, updatedAt }) => ({
              id,
              title,
              createdAt,
              updatedAt,
            })),
            loadSession: async (id) => currentSessions.find((s) => s.id === id),
          }),
          replaceHistory: async (prepare) => {
            const next = await prepare()
            currentSessions = [...next.sessions]
            await blobs.replaceAll(next.blobs as BlobEntry[])
            return currentSessions.length
          },
          useState: () => ({ replacing: false, empty: currentSessions.length === 0 }),
        },
      })

      // Round-trip 1: export -> clear -> import
      const exp1 = await slice.exportHistory()
      await slice.clearHistory()
      assert.equal(currentSessions.length, 0, `seed ${seed}: clearHistory emptied sessions`)
      const imported1 = await slice.importHistory(
        new File([exp1.blob], exp1.name, { type: 'application/zip' })
      )
      assert.equal(imported1, initialSessions.length, `seed ${seed}: session count round-trip 1`)

      // Round-trip 2: idempotence
      const exp2 = await slice.exportHistory()
      await slice.clearHistory()
      const imported2 = await slice.importHistory(
        new File([exp2.blob], exp2.name, { type: 'application/zip' })
      )
      assert.equal(imported2, initialSessions.length, `seed ${seed}: session count round-trip 2`)

      const byId = new Map(currentSessions.map((s) => [s.id, s]))
      for (const orig of initialSessions) {
        const restored = byId.get(orig.id)
        assert.ok(restored, `seed ${seed}: missing session ${orig.id}`)
        assert.equal(restored.title, orig.title, `seed ${seed}: title mismatch`)
        const origBranch = visibleBranchOf(orig)
        const restoredBranch = visibleBranchOf(restored)
        assert.deepEqual(
          restoredBranch.map((m) => m.role),
          origBranch.map((m) => m.role),
          `seed ${seed}: visible branch roles mismatch`
        )
        for (let i = 0; i < origBranch.length; i += 1) {
          if (origBranch[i]?.role === 'user') {
            assert.equal(restoredBranch[i]?.text, origBranch[i]?.text)
          } else {
            // Assistant text must preserve original answer text (tool blocks serialize into Markdown around it).
            assert.ok(
              restoredBranch[i]?.text.includes(origBranch[i]?.text ?? ''),
              `seed ${seed}: assistant answer missing on active branch`
            )
          }
        }
        assert.equal(restored.messages.length, orig.messages.length)
      }

      for (const [id, expected] of expectedBlobs) {
        const actualBlob = await blobs.get(id)
        assert.ok(actualBlob, `seed ${seed}: missing blob ${id}`)
        assert.equal(actualBlob.type, expected.mime)
        assert.deepEqual(new Uint8Array(await actualBlob.arrayBuffer()), expected.bytes)
      }

      slice.dispose()
    }

    assert.equal(
      sawNonLastSelectedBranch,
      true,
      'generator must exercise non-last active branch restoration'
    )
  })

  it('rejects corrupted, hostile-path, and invalid-manifest ZIPs at importHistory and serializes concurrent queue ops', async () => {
    const baseSession = makeSession('s-guard', 'Guard Chat', [
      { type: 'text', text: 'Payload text '.repeat(12) },
    ])
    const validBlobs = memoryBlobStore([
      { id: 'img-1', blob: new Blob([pngHeader], { type: 'image/png' }) },
    ])
    let activeOps = 0
    let maxConcurrentOps = 0
    let replaceCalls = 0
    let sessions: BackupSession[] = [baseSession]

    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      activeOps += 1
      maxConcurrentOps = Math.max(maxConcurrentOps, activeOps)
      try {
        await Promise.resolve()
        return await fn()
      } finally {
        activeOps -= 1
      }
    }

    const slice = createHistoryBackupSlice({
      blobs: validBlobs,
      notify: memoryNoticePort(),
      now: () => new Date(2026, 10, 27),
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(({ id, title, createdAt, updatedAt }) => ({
            id,
            title,
            createdAt,
            updatedAt,
          })),
          loadSession: (id) => track(async () => sessions.find((s) => s.id === id)),
        }),
        replaceHistory: (prepare) =>
          track(async () => {
            replaceCalls += 1
            const next = await prepare()
            sessions = [...next.sessions]
            await validBlobs.replaceAll(next.blobs as BlobEntry[])
            return sessions.length
          }),
        useState: () => ({ replacing: false, empty: sessions.length === 0 }),
      },
    })

    const validExport = await slice.exportHistory()
    const validBytes = new Uint8Array(await validExport.blob.arrayBuffer())

    for (let seed = 1; seed <= 35; seed += 1) {
      const rand = seeded(seed * 313 + 7)
      const nextInt = (max: number) => Math.floor(rand() * max)
      const attack = seed % 5
      const beforeReplaceCalls = replaceCalls

      if (attack === 0) {
        const cut = 1 + nextInt(validBytes.length - 2)
        const truncated = new File([validBytes.slice(0, cut)], `trunc-${seed}.zip`)
        await assert.rejects(
          () => slice.importHistory(truncated),
          (err: unknown) => slice.historyErrorText(err) !== null,
          `seed ${seed}: truncated at ${cut}/${validBytes.length}`
        )
        assert.equal(replaceCalls, beforeReplaceCalls, 'truncation must fail pre-flight')
      } else if (attack === 1) {
        const badVersions = [0, 1, 2, 5, '4', null]
        const badVer = badVersions[nextInt(badVersions.length)]
        const zip = buildTestZip(
          [{ name: 'manifest.json', content: JSON.stringify({ export_format_version: badVer }) }],
          `ver-${seed}.zip`
        )
        await assert.rejects(
          () => slice.importHistory(zip),
          (err: unknown) => slice.historyErrorText(err) !== null
        )
        assert.equal(replaceCalls, beforeReplaceCalls, 'bad version must fail pre-flight')
      } else if (attack === 2) {
        const zip = buildTestZip([{ name: 'other.json', content: '{}' }], `nomanifest-${seed}.zip`)
        await assert.rejects(
          () => slice.importHistory(zip),
          (err: unknown) => slice.historyErrorText(err) !== null
        )
        assert.equal(replaceCalls, beforeReplaceCalls, 'missing manifest must fail pre-flight')
      } else if (attack === 3) {
        const mutated = validBytes.slice()
        const view = new DataView(mutated.buffer, mutated.byteOffset, mutated.byteLength)
        const nameLen = view.getUint16(26, true)
        const extraLen = view.getUint16(28, true)
        const compSize = view.getUint32(18, true)
        const dataStart = 30 + nameLen + extraLen
        const pos = compSize > 0 && rand() < 0.7 ? dataStart + nextInt(compSize) : 14 + nextInt(4)
        mutated[pos] = (mutated[pos] ?? 0) ^ (1 << nextInt(8))
        await assert.rejects(
          () => slice.importHistory(new File([mutated], `flip-${seed}.zip`)),
          (err: unknown) => slice.historyErrorText(err) !== null
        )
      } else {
        const hostilePaths = [
          '../escape.txt',
          'a/../b.txt',
          'dir\\file.txt',
          'C:drive.txt',
          'bad\0name.txt',
        ]
        const hostile = hostilePaths[nextInt(hostilePaths.length)] ?? '../escape.txt'
        const zip = buildTestZip(
          [
            { name: 'manifest.json', content: JSON.stringify({ export_format_version: 3 }) },
            { name: hostile, content: 'evil' },
          ],
          `hostile-${seed}.zip`
        )
        await assert.rejects(
          () => slice.importHistory(zip),
          (err: unknown) => slice.historyErrorText(err) !== null,
          `seed ${seed}: hostile path ${JSON.stringify(hostile)} must reject`
        )
      }
    }

    // Interleaved concurrent queue operations must never overlap.
    const queueRand = seeded(20261127)
    const tasks: Promise<unknown>[] = []
    for (let i = 0; i < 18; i += 1) {
      const r = queueRand()
      if (r < 0.4) {
        tasks.push(slice.exportHistory())
      } else if (r < 0.75) {
        tasks.push(
          slice.importHistory(
            new File([validExport.blob], validExport.name, { type: 'application/zip' })
          )
        )
      } else {
        tasks.push(slice.clearHistory())
      }
    }
    await Promise.all(tasks)
    assert.equal(maxConcurrentOps, 1, 'backup queue must serialize all export/import/clear calls')
    slice.dispose()
  })

  it('round-trips pinned chats in v3 ZIP archives and tolerates archives missing pinned', async () => {
    let sessions: BackupSession[] = [
      {
        ...makeSession('s-pinned', 'Pinned Chat', [{ type: 'text', text: 'Keep on top' }]),
        pinned: true,
      },
      makeSession('s-regular', 'Regular Chat', [{ type: 'text', text: 'Normal order' }]),
    ]
    const blobs = memoryBlobStore([
      { id: 'img-1', blob: new Blob([pngHeader], { type: 'image/png' }) },
    ])
    const slice = createHistoryBackupSlice({
      blobs,
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(({ id, title, createdAt, updatedAt, pinned }) => ({
            id,
            title,
            createdAt,
            updatedAt,
            ...(pinned ? { pinned: true } : {}),
          })),
          loadSession: async (id) => sessions.find((s) => s.id === id),
        }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          sessions = [...next.sessions]
          return sessions.length
        },
        useState: () => ({ empty: sessions.length === 0, replacing: false }),
        describeReplyNotice: () => null,
      },
      serializeToolBlock: () => null,
      notify: memoryNoticePort(),
      saveFile: async () => {},
    })

    const exported = await slice.exportHistory()
    sessions = []
    await slice.importHistory(new File([exported.blob], exported.name, { type: 'application/zip' }))

    assert.equal(sessions.find((s) => s.id === 's-pinned')?.pinned, true)
    assert.equal(Boolean(sessions.find((s) => s.id === 's-regular')?.pinned), false)

    // Legacy v3 archive omitting `pinned` imports cleanly as unpinned
    const legacyZip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 3 }) },
      {
        name: 'chat_sessions/legacy-1.json',
        content: JSON.stringify({
          id: 'legacy-1',
          title: 'Legacy',
          current_message_id: 1,
          inserted_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          messages: [
            {
              id: 1,
              parent_id: null,
              role: 'USER',
              status: 'FINISHED',
              thinking_enabled: false,
              search_enabled: false,
              accumulated_token_usage: 0,
              inserted_at: '2026-01-01T00:00:00.000Z',
              fragments: [{ type: 'REQUEST', content: 'hi' }],
            },
          ],
        }),
      },
      {
        name: 'chat_session_index.json',
        content: JSON.stringify([
          {
            id: 'legacy-1',
            title: 'Legacy',
            message_count: 1,
            inserted_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        ]),
      },
    ])
    await slice.importHistory(legacyZip)
    assert.equal(sessions.length, 1)
    assert.equal(Boolean(sessions[0]?.pinned), false)
    slice.dispose()
  })

  it('losslessly round-trips non-image uploads, multi-version artifacts, Python plots, checkpoints, capabilityState, and citations while scrubbing remote IDs without duplicating images', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 sample')
    const htmlV1 = new TextEncoder().encode('<h1>v1</h1>')
    const htmlV2 = new TextEncoder().encode('<h1>v2</h1>')
    const csvOut = new TextEncoder().encode('x,y\n1,2\n')
    const blobs = memoryBlobStore([
      { id: 'img-1', blob: new Blob([pngHeader], { type: 'image/png' }) },
      { id: 'pdf-1', blob: new Blob([pdfBytes], { type: 'application/pdf' }) },
      { id: 'art-v1', blob: new Blob([htmlV1], { type: 'text/html' }) },
      { id: 'art-v2', blob: new Blob([htmlV2], { type: 'text/html' }) },
      { id: 'py-csv', blob: new Blob([csvOut], { type: 'text/csv' }) },
    ])

    let sessions: BackupSession[] = [
      {
        id: 'sess-full',
        title: 'Full Fidelity Session',
        titleLocked: true,
        pinned: true,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_020_000,
        rootMessageId: 'u1',
        checkpoints: [
          {
            id: 'cp-1',
            anchorMessageId: 'a1',
            afterBlockIndex: 2,
            trigger: 'manual',
            createdAt: 1_700_000_015_000,
            renderedWireText: '<summary>Compacted context</summary>',
            summary: 'Goal: Verify lossless backup.\nNext Steps: Inspect artifacts.',
            keptMessagesCount: 2,
            droppedMessagesCount: 0,
            droppedReasoning: true,
            tokensBefore: 12000,
            tokensAfter: 1800,
          },
        ],
        messages: [
          {
            id: 'u1',
            parentId: null,
            selectedChildId: 'a1',
            role: 'user',
            content: 'Analyze both files',
            createdAt: 1_700_000_000_000,
            files: [
              {
                id: 'img-1',
                serverId: 'file-api-secret-img',
                serverProvider: 'deepseek',
                name: 'chart.png',
                size: pngHeader.byteLength,
                isImage: true,
                mimeType: 'image/png',
              },
              {
                id: 'pdf-1',
                serverId: 'file-api-secret-pdf',
                serverProvider: 'deepseek',
                name: 'spec.pdf',
                size: pdfBytes.byteLength,
                isImage: false,
                mimeType: 'application/pdf',
              },
            ],
          },
          {
            id: 'a1',
            parentId: 'u1',
            role: 'assistant',
            createdAt: 1_700_000_010_000,
            model: 'deepseek-flash',
            provider: 'deepseek',
            thinking: true,
            enabledCapabilities: { python: true, 'workspace-files': true, subagents: true },
            status: 'done',
            capabilityState: { subagents: { runs: [{ runId: 'r1', status: 'done' }] } },
            environmentContext: '<environment_context>desktop</environment_context>',
            deferredToolsContext:
              '<available_deferred_tools>\n- Demo (1 tool): mcp__demo__bash\n</available_deferred_tools>',
            usage: {
              input_tokens: 500,
              cache_creation_input_tokens: 100,
              cache_read_input_tokens: 200,
              output_tokens: 300,
            },
            blocks: [
              {
                type: 'thinking',
                thinking: 'Plan the output',
                signature: 'sig-1',
                elapsedSeconds: 2,
              },
              {
                type: 'tool_use',
                id: 'tc-art-1',
                name: 'present_file',
                input: { path: 'report.html', content: '<h1>v1</h1>' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'tc-art-1',
                capability: 'workspace-files',
                content: 'Saved report.html',
                status: 'ok',
                loadedTools: ['mcp__demo__bash'],
                startedAt: 1_700_000_002_000,
                durationMs: 14,
                files: [
                  {
                    id: 'art-v1',
                    name: 'report.html',
                    path: 'report.html',
                    title: 'Report',
                    version: 1,
                    size: htmlV1.byteLength,
                    mimeType: 'text/html',
                    producer: 'workspace-files',
                  },
                ],
              },
              {
                type: 'tool_use',
                id: 'tc-art-2',
                name: 'edit_file',
                input: { path: 'report.html', edits: [{ old_text: 'v1', new_text: 'v2' }] },
              },
              {
                type: 'tool_result',
                tool_use_id: 'tc-art-2',
                capability: 'workspace-files',
                content: 'Updated report.html',
                status: 'ok',
                durationMs: 9,
                files: [
                  {
                    id: 'art-v2',
                    name: 'report.html',
                    path: 'report.html',
                    title: 'Report',
                    version: 2,
                    size: htmlV2.byteLength,
                    mimeType: 'text/html',
                    producer: 'workspace-files',
                  },
                ],
              },
              {
                type: 'tool_use',
                id: 'tc-py',
                name: 'run_python',
                input: { code: 'print(1)' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'tc-py',
                capability: 'python',
                content: '1',
                status: 'ok',
                durationMs: 42,
                images: ['data:image/jpeg;base64,/9j/4AAQ'],
                imageFileIds: ['file-api-remote-plot'],
                files: [
                  {
                    id: 'py-csv',
                    name: 'data.csv',
                    path: 'data.csv',
                    size: csvOut.byteLength,
                    mimeType: 'text/csv',
                    producer: 'python',
                  },
                ],
                frontStageNote: {
                  status: 'done',
                  items: [{ id: 'i1', label: 'Format', value: 'CSV' }],
                },
              },
              { type: 'text', text: 'Done — see report [ref:1].' },
            ],
          },
        ],
      },
    ]

    const slice = createHistoryBackupSlice({
      blobs,
      notify: memoryNoticePort(),
      now: () => new Date(2026, 10, 29),
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(({ id, title, createdAt, updatedAt, pinned }) => ({
            id,
            title,
            createdAt,
            updatedAt,
            ...(pinned ? { pinned: true } : {}),
          })),
          loadSession: async (id) => sessions.find((s) => s.id === id),
        }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          sessions = [...next.sessions]
          await blobs.replaceAll(next.blobs as BlobEntry[])
          return sessions.length
        },
        useState: () => ({ replacing: false, empty: sessions.length === 0 }),
      },
    })

    const exported = await slice.exportHistory()
    const zipEntries = await readTestZipEntries(exported.blob)
    const manifestRaw = JSON.parse(
      new TextDecoder('utf-8').decode(zipEntries.get('manifest.json'))
    ) as { export_format_version: number }
    assert.equal(manifestRaw.export_format_version, 4)
    // Image stored once under chat_sessions/{id}_files/, never duplicated into snapshot/blobs/.
    assert.ok(
      [...zipEntries.keys()].some((k) => k.startsWith('chat_sessions/sess-full_files/img-1_'))
    )
    assert.ok(![...zipEntries.keys()].some((k) => k.startsWith('snapshot/blobs/img-1_')))
    // Remote server file IDs must not appear in snapshot JSON.
    const snapText = new TextDecoder('utf-8').decode(
      zipEntries.get('snapshot/sessions/sess-full.json')
    )
    assert.ok(!snapText.includes('file-api-secret'))
    assert.ok(!snapText.includes('file-api-remote-plot'))

    await slice.clearHistory()
    assert.equal(await blobs.get('pdf-1'), undefined)
    assert.equal(await blobs.get('art-v2'), undefined)

    const count = await slice.importHistory(
      new File([exported.blob], exported.name, { type: 'application/zip' })
    )
    assert.equal(count, 1)

    const restored = sessions[0]
    assert.ok(restored)
    assert.equal(restored.titleLocked, true)
    assert.equal(restored.pinned, true)
    assert.equal(restored.checkpoints?.length, 1)
    assert.equal(
      restored.checkpoints?.[0]?.summary,
      'Goal: Verify lossless backup.\nNext Steps: Inspect artifacts.'
    )

    const userMsg = restored.messages[0]
    assert.equal(userMsg?.role, 'user')
    if (userMsg?.role === 'user') {
      assert.equal(userMsg.files[0]?.serverId, null)
      assert.equal(userMsg.files[0]?.serverProvider, undefined)
      assert.equal(userMsg.files[1]?.id, 'pdf-1')
      assert.equal(userMsg.files[1]?.mimeType, 'application/pdf')
    }

    const assistantMsg = restored.messages[1]
    assert.equal(assistantMsg?.role, 'assistant')
    if (assistantMsg?.role === 'assistant') {
      assert.equal(assistantMsg.model, 'deepseek-flash')
      assert.equal(assistantMsg.provider, 'deepseek')
      assert.deepEqual(assistantMsg.capabilityState, {
        subagents: { runs: [{ runId: 'r1', status: 'done' }] },
      })
      assert.equal(assistantMsg.usage?.cache_read_input_tokens, 200)
      assert.equal(
        assistantMsg.deferredToolsContext,
        '<available_deferred_tools>\n- Demo (1 tool): mcp__demo__bash\n</available_deferred_tools>'
      )
      const artResult = assistantMsg.blocks.find(
        (b) => b.type === 'tool_result' && b.tool_use_id === 'tc-art-1'
      )
      assert.deepEqual(artResult?.type === 'tool_result' ? artResult.loadedTools : undefined, [
        'mcp__demo__bash',
      ])
      const pyResult = assistantMsg.blocks.find(
        (b) => b.type === 'tool_result' && b.tool_use_id === 'tc-py'
      )
      assert.equal(pyResult?.type, 'tool_result')
      if (pyResult?.type === 'tool_result') {
        assert.deepEqual(pyResult.images, ['data:image/jpeg;base64,/9j/4AAQ'])
        assert.equal(pyResult.imageFileIds, undefined)
        assert.equal(pyResult.frontStageNote?.status, 'done')
      }
      const textBlock = assistantMsg.blocks.find((b) => b.type === 'text')
      assert.equal(textBlock?.type === 'text' ? textBlock.text : '', 'Done — see report [ref:1].')
    }

    assert.equal(await (await blobs.get('pdf-1'))?.text(), '%PDF-1.4 sample')
    assert.equal((await blobs.get('pdf-1'))?.type, 'application/pdf')
    assert.equal(await (await blobs.get('art-v1'))?.text(), '<h1>v1</h1>')
    assert.equal(await (await blobs.get('art-v2'))?.text(), '<h1>v2</h1>')
    assert.equal(await (await blobs.get('py-csv'))?.text(), 'x,y\n1,2\n')
    assert.equal((await blobs.get('py-csv'))?.type, 'text/csv')
    slice.dispose()
  })

  it('rejects malformed v4 archives (missing declared blob, cyclic branches, or version > 4) without touching existing state', async () => {
    let replaceCalls = 0
    const slice = createHistoryBackupSlice({
      blobs: memoryBlobStore(),
      notify: memoryNoticePort(),
      sessions: {
        snapshotForExport: () => ({ summaries: [], loadSession: async () => undefined }),
        replaceHistory: async (prepare) => {
          replaceCalls += 1
          const next = await prepare()
          return next.sessions.length
        },
        useState: () => ({ replacing: false, empty: true }),
      },
    })

    // Version 5 fails pre-flight before replaceHistory is ever invoked.
    const newerZip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 5 }) },
    ])
    await assert.rejects(
      () => slice.importHistory(newerZip),
      (err: unknown) => slice.historyErrorText(err)?.('en-US').includes('newer version') ?? false
    )
    assert.equal(replaceCalls, 0)

    // Missing declared blob fails cleanly inside prepare.
    const missingBlobZip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 4 }) },
      {
        name: 'snapshot/sessions/s1.json',
        content: JSON.stringify({
          id: 's1',
          title: 'Missing Blob',
          createdAt: 1,
          updatedAt: 2,
          rootMessageId: null,
          messages: [],
        }),
      },
      {
        name: 'snapshot/index.json',
        content: JSON.stringify({
          sessions: ['s1'],
          blobs: [
            {
              id: 'b1',
              path: 'snapshot/blobs/b1_doc.pdf',
              mimeType: 'application/pdf',
              isImage: false,
            },
          ],
        }),
      },
    ])
    await assert.rejects(
      () => slice.importHistory(missingBlobZip),
      (err: unknown) => slice.historyErrorText(err) !== null
    )

    // Cyclic parentId branch tree fails with backupInvalidBranches.
    const cyclicZip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 4 }) },
      {
        name: 'snapshot/sessions/s1.json',
        content: JSON.stringify({
          id: 's1',
          title: 'Cycle',
          createdAt: 1,
          updatedAt: 2,
          rootMessageId: null,
          messages: [
            { id: 'm1', parentId: 'm2', role: 'user', content: 'a', files: [], createdAt: 1 },
            { id: 'm2', parentId: 'm1', role: 'user', content: 'b', files: [], createdAt: 2 },
          ],
        }),
      },
      {
        name: 'snapshot/index.json',
        content: JSON.stringify({ sessions: ['s1'], blobs: [] }),
      },
    ])
    await assert.rejects(
      () => slice.importHistory(cyclicZip),
      (err: unknown) => slice.historyErrorText(err)?.('en-US').includes('branches') ?? false
    )
    slice.dispose()
  })

  it('round-trips archived chats (v4 lossless archivedAt and v3 portable archived flag) while tolerating legacy archives', async () => {
    const blobs = memoryBlobStore()
    let sessions: BackupSession[] = [
      {
        ...makeSession('s-archived', 'Archived Chat', [{ type: 'text', text: 'Kept safely' }]),
        archived: true,
        archivedAt: 1_700_050_000_000,
      },
      makeSession('s-active', 'Active Chat', [{ type: 'text', text: 'Working now' }]),
    ]
    const slice = createHistoryBackupSlice({
      blobs,
      notify: memoryNoticePort(),
      now: () => new Date(2026, 10, 30),
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(
            ({ id, title, createdAt, updatedAt, pinned, archived, archivedAt }) => ({
              id,
              title,
              createdAt,
              updatedAt,
              ...(pinned ? { pinned: true } : {}),
              ...(archived ? { archived: true } : {}),
              ...(archived && archivedAt !== undefined ? { archivedAt } : {}),
            })
          ),
          loadSession: async (id) => sessions.find((s) => s.id === id),
        }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          sessions = [...next.sessions]
          return sessions.length
        },
        useState: () => ({ replacing: false, empty: sessions.length === 0 }),
      },
    })

    // v4 export + import preserves both archived and archivedAt losslessly.
    const exported = await slice.exportHistory()
    const zipEntries = await readTestZipEntries(exported.blob)
    const v3Session = JSON.parse(
      new TextDecoder('utf-8').decode(zipEntries.get('chat_sessions/s-archived.json'))
    ) as { archived?: boolean }
    assert.equal(v3Session.archived, true)

    await slice.clearHistory()
    const count = await slice.importHistory(
      new File([exported.blob], exported.name, { type: 'application/zip' })
    )
    assert.equal(count, 2)
    const restoredArchived = sessions.find((s) => s.id === 's-archived')
    const restoredActive = sessions.find((s) => s.id === 's-active')
    assert.equal(restoredArchived?.archived, true)
    assert.equal(restoredArchived?.archivedAt, 1_700_050_000_000)
    assert.equal(Boolean(restoredActive?.archived), false)

    // v3 archive with archived: true and legacy v3 archive omitting archived both import cleanly.
    const v3Zip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 3 }) },
      {
        name: 'chat_sessions/v3-arch.json',
        content: JSON.stringify({
          id: 'v3-arch',
          title: 'V3 Archived',
          pinned: false,
          archived: true,
          current_message_id: 1,
          inserted_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
          messages: [
            {
              id: 1,
              parent_id: null,
              role: 'USER',
              status: 'FINISHED',
              thinking_enabled: false,
              search_enabled: false,
              accumulated_token_usage: 0,
              inserted_at: '2026-11-01T00:00:00.000Z',
              fragments: [{ type: 'REQUEST', content: 'hi' }],
            },
          ],
        }),
      },
      {
        name: 'chat_sessions/v3-legacy.json',
        content: JSON.stringify({
          id: 'v3-legacy',
          title: 'Legacy',
          current_message_id: 1,
          inserted_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
          messages: [
            {
              id: 1,
              parent_id: null,
              role: 'USER',
              status: 'FINISHED',
              thinking_enabled: false,
              search_enabled: false,
              accumulated_token_usage: 0,
              inserted_at: '2026-11-01T00:00:00.000Z',
              fragments: [{ type: 'REQUEST', content: 'hello' }],
            },
          ],
        }),
      },
      {
        name: 'chat_session_index.json',
        content: JSON.stringify([
          {
            id: 'v3-arch',
            title: 'V3 Archived',
            pinned: false,
            archived: true,
            message_count: 1,
            inserted_at: '2026-11-01T00:00:00.000Z',
            updated_at: '2026-11-01T00:00:00.000Z',
          },
          {
            id: 'v3-legacy',
            title: 'Legacy',
            message_count: 1,
            inserted_at: '2026-11-01T00:00:00.000Z',
            updated_at: '2026-11-01T00:00:00.000Z',
          },
        ]),
      },
    ])
    const v3Count = await slice.importHistory(v3Zip)
    assert.equal(v3Count, 2)
    assert.equal(sessions.find((s) => s.id === 'v3-arch')?.archived, true)
    assert.equal(Boolean(sessions.find((s) => s.id === 'v3-legacy')?.archived), false)

    slice.dispose()
  })

  it('round-trips custom instructions in v4 snapshot/index.json, preserves local preferences on legacy imports and clearHistory, and rejects malformed entries', async () => {
    const blobs = memoryBlobStore()
    let sessions: BackupSession[] = [
      makeSession('sess-ci', 'Prefs Backup Chat', [{ type: 'text', text: 'Hello' }]),
    ]
    let savedInstructions = { text: 'Prefer concise Rust examples.', enabled: false }

    const slice = createHistoryBackupSlice({
      blobs,
      notify: memoryNoticePort(),
      now: () => new Date(2026, 10, 30),
      preferences: {
        snapshotForExport: () => (savedInstructions.text ? { ...savedInstructions } : null),
        restoreFromImport: (value) => {
          savedInstructions = { ...value }
        },
      },
      sessions: {
        snapshotForExport: () => ({
          summaries: sessions.map(({ id, title, createdAt, updatedAt }) => ({
            id,
            title,
            createdAt,
            updatedAt,
          })),
          loadSession: async (id) => sessions.find((s) => s.id === id),
        }),
        replaceHistory: async (prepare) => {
          const next = await prepare()
          sessions = [...next.sessions]
          await blobs.replaceAll(next.blobs as BlobEntry[])
          return sessions.length
        },
        useState: () => ({ replacing: false, empty: sessions.length === 0 }),
      },
    })

    const exported = await slice.exportHistory()
    const entries = await readTestZipEntries(exported.blob)
    const snapIndexBytes = entries.get('snapshot/index.json')
    assert.ok(snapIndexBytes)
    const snapIndex = JSON.parse(new TextDecoder().decode(snapIndexBytes)) as {
      customInstructions?: { text: string; enabled: boolean }
    }
    assert.deepEqual(snapIndex.customInstructions, {
      text: 'Prefer concise Rust examples.',
      enabled: false,
    })

    // Clearing chat history must NOT erase custom instructions
    await slice.clearHistory()
    assert.equal(sessions.length, 0)
    assert.deepEqual(savedInstructions, {
      text: 'Prefer concise Rust examples.',
      enabled: false,
    })

    // Overwrite local preferences, then re-import v4 ZIP and verify restoration
    savedInstructions = { text: 'Temporary override', enabled: true }
    const count = await slice.importHistory(
      new File([exported.blob], exported.name, { type: 'application/zip' })
    )
    assert.equal(count, 1)
    assert.deepEqual(savedInstructions, {
      text: 'Prefer concise Rust examples.',
      enabled: false,
    })

    // Importing a v4 ZIP without customInstructions leaves existing preferences untouched
    const legacyV4Zip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 4 }) },
      {
        name: 'snapshot/sessions/sess-plain.json',
        content: JSON.stringify(
          makeSession('sess-plain', 'Plain Chat', [{ type: 'text', text: 'Hi' }])
        ),
      },
      {
        name: 'snapshot/index.json',
        content: JSON.stringify({ sessions: ['sess-plain'], blobs: [] }),
      },
    ])
    assert.equal(await slice.importHistory(legacyV4Zip), 1)
    assert.deepEqual(savedInstructions, {
      text: 'Prefer concise Rust examples.',
      enabled: false,
    })

    // Malformed customInstructions in snapshot/index.json fails cleanly without mutating state
    const badV4Zip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ export_format_version: 4 }) },
      {
        name: 'snapshot/sessions/sess-bad.json',
        content: JSON.stringify(
          makeSession('sess-bad', 'Bad Chat', [{ type: 'text', text: 'Hi' }])
        ),
      },
      {
        name: 'snapshot/index.json',
        content: JSON.stringify({
          sessions: ['sess-bad'],
          blobs: [],
          customInstructions: { text: 123, enabled: 'yes' },
        }),
      },
    ])
    await assert.rejects(
      () => slice.importHistory(badV4Zip),
      (error: unknown) => error instanceof BackupError && error.key === 'backupIncomplete'
    )
    assert.equal(sessions[0]?.id, 'sess-plain')
    assert.deepEqual(savedInstructions, {
      text: 'Prefer concise Rust examples.',
      enabled: false,
    })

    slice.dispose()
  })
})
