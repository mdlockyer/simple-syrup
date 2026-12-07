import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ToolRunContext } from '@simple-syrup/lib-tools'
import type { PanelLayout, PanelSlot } from '@simple-syrup/spine/ports'
import type {
  SessionDeleted,
  SessionFileDescriptor,
  SessionFilesChanged,
  SessionHistoryReplaced,
  ToolFileDelivered,
} from '@simple-syrup/spine/facts/session'
import { EventLog } from '@simple-syrup/spine/runtime'
import { memoryBlobStore } from '@simple-syrup/test-support'
import {
  createWorkspaceFilesSlice,
  type PreviewCaptureRequest,
  type PreviewCaptureResult,
  type PreviewHost,
  type SessionWorkspaceHost,
} from '@simple-syrup/slice-workspace-files'

// ---------- fakes ----------

const fakePanel = (activeSessionId: string | null = 's1') => {
  const shown = new Set<string>()
  let layout: PanelLayout = {
    activeSessionId,
    animating: false,
    resizing: false,
    overlayLocked: false,
    width: 540,
  }
  const slot: PanelSlot = {
    useStageSize: () => null,
    setStageSize: () => {},
    setResizing: (resizing) => {
      layout = { ...layout, resizing }
    },
    isResizing: () => layout.resizing,
    isOpen: (sessionId) => sessionId !== null && shown.has(sessionId),
    open: (sessionId) => {
      shown.add(sessionId)
    },
    close: (sessionId) => {
      shown.delete(sessionId)
    },
    setAnimating: (animating) => {
      layout = { ...layout, animating }
    },
    getLayout: () => layout,
    subscribe: () => () => {},
    useLayout: (select) => select(layout),
  }
  return { slot, shown }
}

const noViews = {
  Markdown: () => null,
  Mermaid: () => null,
  useHighlight: () => null,
  FileIcon: () => null,
}

const makeCtx = (sessionId: string, replyId: string): ToolRunContext => ({
  sessionId,
  replyId,
  signal: new AbortController().signal,
  caller: { kind: 'reply' },
  citedUrls: new Map(),
  isActive: () => true,
  onProgress: () => undefined,
  readReplyState: () => undefined,
  writeReplyState: () => undefined,
})

const fakePreviewHost: PreviewHost = {
  setContent: async () => undefined,
  setBounds: async () => undefined,
  setVisible: async () => undefined,
  reload: async () => undefined,
  takeSnapshot: async () => ({ dataUrl: '', width: 0, height: 0 }),
  openDevtools: async () => undefined,
}

const setup = (activeSessionId: string | null = 's1') => {
  const panel = fakePanel(activeSessionId)
  const log = new EventLog()
  const blobs = memoryBlobStore()
  let counter = 0
  const files = createWorkspaceFilesSlice({
    log,
    panel: panel.slot,
    host: fakePreviewHost,
    blobs,
    saveFile: async () => {},
    copyText: async () => true,
    views: noViews,
    newId: () => `id${++counter}`,
  })
  const sessionFiles = new Map<string, SessionFileDescriptor[]>()
  const publishFiles = (sessionId: string, list: SessionFileDescriptor[]) => {
    sessionFiles.set(sessionId, list)
    log.publishSticky<SessionFilesChanged>(sessionId, {
      type: 'SessionFilesChanged',
      sessionId,
      files: [...list],
    })
  }
  const recordDelivered = (
    sessionId: string,
    replyId: string,
    toolName: string,
    result: Awaited<ReturnType<typeof files.capability.run>>,
    createdAt: number
  ) => {
    const ref = result.files?.[0]
    assert.ok(ref, `expected delivered file, got: ${result.content}`)
    const next: SessionFileDescriptor[] = [
      ...(sessionFiles.get(sessionId) ?? []),
      {
        kind: 'delivered',
        fileId: ref.id,
        name: ref.name,
        ...(ref.path ? { path: ref.path } : {}),
        ...(ref.title ? { title: ref.title } : {}),
        size: ref.size,
        mimeType: ref.mimeType,
        ...(ref.version !== undefined ? { version: ref.version } : {}),
        producer: ref.producer ?? 'workspace-files',
        producedByTool: toolName,
        messageId: replyId,
        createdAt,
      },
    ]
    publishFiles(sessionId, next)
    return ref
  }
  return { files, panel, log, blobs, sessionFiles, publishFiles, recordDelivered }
}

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

// ---------- tests ----------

describe('workspace-files: tool declaration & capability metadata', () => {
  it('declares write_file, present_file, edit_file, read_file, list_files, preview_screenshot with accurate effects', () => {
    const { files } = setup()
    assert.equal(files.capability.id, 'workspace-files')
    assert.deepEqual(
      files.capability
        .declareTools({ questionText: '', enabledCapabilities: {}, declaredToolsSoFar: [] })
        .map((tool) => tool.name),
      ['write_file', 'present_file', 'edit_file', 'read_file', 'list_files', 'preview_screenshot']
    )
    assert.equal(files.capability.effectOf('read_file'), 'read')
    assert.equal(files.capability.effectOf('list_files'), 'read')
    assert.equal(files.capability.effectOf('preview_screenshot'), 'read')
    assert.equal(files.capability.effectOf('write_file'), 'session')
    assert.equal(files.capability.effectOf('present_file'), 'artifact')
    assert.equal(files.capability.effectOf('edit_file'), 'artifact')
    assert.equal(files.capability.handles('write_file'), true)
    assert.equal(files.capability.handles('edit_file'), true)
    assert.equal(files.capability.handles('list_files'), true)
    assert.equal(files.capability.handles('preview_screenshot'), true)
    assert.equal(files.capability.handles('python'), false)
    assert.match(
      files.capability.instructions(new Set(['present_file']), 'reply') ?? '',
      /`write_file`, `edit_file`, `read_file`, `list_files`, `preview_screenshot`, `present_file`/
    )
    files.dispose()
  })
})

describe('workspace-files: present_file, edit_file, and read_file at capability boundary (SPEC 1-6)', () => {
  it('normalizes paths safely, resolves MIME types, and versions across present and edit without mutating earlier versions', async () => {
    const { files, blobs, recordDelivered } = setup()

    // Escaping path segments are dropped so files stay inside the workspace.
    const v1 = await files.capability.run(
      {
        id: 'c1',
        name: 'present_file',
        input: { path: '/./charts/../reports//sales.html', content: '<h1>v1</h1>', title: 'Sales' },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(v1.status, 'ok')
    const ref1 = recordDelivered('s1', 'r1', 'present_file', v1, 1_000)
    assert.equal(ref1.version, 1)
    assert.equal(ref1.path, 'charts/reports/sales.html')
    assert.equal(ref1.name, 'sales.html')
    assert.equal(ref1.mimeType, 'text/html')

    // Explicit non-generic mime_type overrides extension; generic octet-stream falls back to extension.
    const explicitMime = await files.capability.run(
      {
        id: 'c1b',
        name: 'present_file',
        input: { path: '..\\custom.txt', content: 'a,b', mime_type: 'text/csv; charset=utf-8' },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(explicitMime.files?.[0]?.path, 'custom.txt')
    assert.equal(explicitMime.files?.[0]?.mimeType, 'text/csv')
    const fallbackMime = await files.capability.run(
      {
        id: 'c1c',
        name: 'present_file',
        input: { path: 'notes.md', content: '# hi', mime_type: 'application/octet-stream' },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(fallbackMime.files?.[0]?.mimeType, 'text/markdown')

    // Edit by basename creates v2 in a new reply, carries title over, and leaves v1 blob untouched.
    const v2 = await files.capability.run(
      {
        id: 'c2',
        name: 'edit_file',
        input: {
          path: 'sales.html',
          edits: [{ old_text: '<h1>v1</h1>', new_text: '<h1>v2</h1>' }],
        },
      },
      makeCtx('s1', 'r2')
    )
    assert.equal(v2.status, 'ok')
    const ref2 = recordDelivered('s1', 'r2', 'edit_file', v2, 2_000)
    assert.equal(ref2.version, 2)
    assert.equal(ref2.path, 'charts/reports/sales.html')
    assert.equal(ref2.title, 'Sales')
    assert.notEqual(ref2.id, ref1.id)
    assert.equal(await (await blobs.get(ref1.id))?.text(), '<h1>v1</h1>')
    assert.equal(await (await blobs.get(ref2.id))?.text(), '<h1>v2</h1>')

    // read_file reads latest version case-insensitively.
    const read = await files.capability.run(
      { id: 'c3', name: 'read_file', input: { path: 'CHARTS/REPORTS/SALES.HTML' } },
      makeCtx('s1', 'r3')
    )
    assert.equal(read.status, 'ok')
    assert.match(read.content, /v2/)
    assert.match(read.content, /<h1>v2<\/h1>$/)
    files.dispose()
  })

  it('applies edits in order and rejects missing, ambiguous, empty, or upload-targeted edits', async () => {
    const { files, blobs, publishFiles, recordDelivered } = setup()
    await blobs.put([{ id: 'up-1', blob: new Blob(['upload body'], { type: 'text/plain' }) }])
    publishFiles('s1', [
      {
        kind: 'upload',
        fileId: 'up-1',
        name: 'notes.txt',
        size: 11,
        mimeType: 'text/plain',
        messageId: 'u1',
        createdAt: 100,
      },
    ])

    const initRes = await files.capability.run(
      {
        id: 'c1',
        name: 'present_file',
        input: { path: 'a.js', content: 'foo\nfoo\nconst x = 1\n' },
      },
      makeCtx('s1', 'r1')
    )
    recordDelivered('s1', 'r1', 'present_file', initRes, 1_000)

    const seq = await files.capability.run(
      {
        id: 'c2',
        name: 'edit_file',
        input: {
          path: 'a.js',
          edits: [
            { old_text: 'const x = 1', new_text: 'const x = 10' },
            { old_text: 'const x = 10', new_text: 'const x = 20' },
          ],
        },
      },
      makeCtx('s1', 'r2')
    )
    assert.equal(seq.status, 'ok')
    assert.equal(
      await (await blobs.get(seq.files?.[0]?.id ?? ''))?.text(),
      'foo\nfoo\nconst x = 20\n'
    )

    for (const bad of [
      { path: 'a.js', edits: [{ old_text: 'missing', new_text: 'x' }] },
      { path: 'a.js', edits: [{ old_text: 'foo', new_text: 'bar' }] },
      { path: 'a.js', edits: [{ old_text: '', new_text: 'x' }] },
      { path: 'a.js', edits: [] },
      { path: 'notes.txt', edits: [{ old_text: 'upload', new_text: 'x' }] },
    ]) {
      const res = await files.capability.run(
        { id: 'bad', name: 'edit_file', input: bad },
        makeCtx('s1', 'r3')
      )
      assert.equal(res.status, 'error')
      assert.equal(res.files, undefined)
    }
    files.dispose()
  })

  it('prefers presented files over uploads with the same name, truncates long text, rejects binary and invalid inputs', async () => {
    const { files, blobs, publishFiles, recordDelivered } = setup()
    await blobs.put([
      { id: 'up-same', blob: new Blob(['from upload'], { type: 'text/plain' }) },
      { id: 'up-big', blob: new Blob(['x'.repeat(50_000)], { type: 'text/plain' }) },
      {
        id: 'up-bin',
        blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
      },
    ])
    publishFiles('s1', [
      {
        kind: 'upload',
        fileId: 'up-same',
        name: 'report.txt',
        size: 11,
        mimeType: 'text/plain',
        messageId: 'u1',
        createdAt: 100,
      },
      {
        kind: 'upload',
        fileId: 'up-big',
        name: 'big.txt',
        size: 50_000,
        mimeType: 'text/plain',
        messageId: 'u1',
        createdAt: 101,
      },
      {
        kind: 'upload',
        fileId: 'up-bin',
        name: 'pic.png',
        size: 4,
        mimeType: 'image/png',
        messageId: 'u1',
        createdAt: 102,
      },
    ])

    // Before presenting report.txt, read_file falls back to the upload.
    const fromUpload = await files.capability.run(
      { id: 'r1', name: 'read_file', input: { path: 'report.txt' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(fromUpload.status, 'ok')
    assert.match(fromUpload.content, /from upload$/)

    // After presenting report.txt, read_file resolves the presented file ahead of the upload.
    const pres = await files.capability.run(
      { id: 'p1', name: 'present_file', input: { path: 'report.txt', content: 'from model' } },
      makeCtx('s1', 'r1')
    )
    recordDelivered('s1', 'r1', 'present_file', pres, 200)
    const fromModel = await files.capability.run(
      { id: 'r2', name: 'read_file', input: { path: 'report.txt' } },
      makeCtx('s1', 'r2')
    )
    assert.equal(fromModel.status, 'ok')
    assert.match(fromModel.content, /from model$/)

    // Oversized text is truncated with a length note; binary uploads reject as non-UTF-8 text.
    const big = await files.capability.run(
      { id: 'r3', name: 'read_file', input: { path: 'big.txt' } },
      makeCtx('s1', 'r2')
    )
    assert.equal(big.status, 'ok')
    assert.match(big.content, /Truncated/)
    assert.ok(big.content.length < 50_000)

    const bin = await files.capability.run(
      { id: 'r4', name: 'read_file', input: { path: 'pic.png' } },
      makeCtx('s1', 'r2')
    )
    assert.equal(bin.status, 'error')
    assert.match(bin.content, /not a UTF-8 text file/)

    // Empty/traversal-only path, missing content, and >10 MB content fail loudly without delivering a file.
    for (const input of [
      { path: '../..', content: 'x' },
      { path: 'a.txt', title: 'Missing content' },
      { path: 'huge.txt', content: 'a'.repeat(10 * 1024 * 1024 + 1) },
    ]) {
      const err = await files.capability.run(
        { id: 'err', name: 'present_file', input },
        makeCtx('s1', 'r2')
      )
      assert.equal(err.status, 'error')
      assert.equal(err.files, undefined)
    }

    // Malformed / truncated inputJson reports a JSON parse error instead of blaming a missing path.
    const truncated = await files.capability.run(
      {
        id: 'err-json',
        name: 'present_file',
        input: {},
        inputJson: '{"path":"brand.html","content":"<html>cut',
      },
      makeCtx('s1', 'r2')
    )
    assert.equal(truncated.status, 'error')
    assert.equal(truncated.files, undefined)
    assert.match(truncated.content, /incomplete or invalid JSON/i)
    files.dispose()
  })

  it('delivers no file ref and appends a save-failure warning when blobs.put rejects', async () => {
    const panel = fakePanel('s1')
    const log = new EventLog()
    const failingBlobs = {
      ...memoryBlobStore(),
      put: async () => {
        throw new Error('QuotaExceededError')
      },
    }
    const files = createWorkspaceFilesSlice({
      log,
      panel: panel.slot,
      host: fakePreviewHost,
      blobs: failingBlobs,
      saveFile: async () => {},
      copyText: async () => true,
      views: noViews,
    })

    const res = await files.capability.run(
      { id: 'c1', name: 'present_file', input: { path: 'out.md', content: '# Hi' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(res.files, undefined, 'failed blob write must not emit a dangling file ref')
    assert.match(res.content, /Saving the file in the browser failed/)
    files.dispose()
  })
})

describe('workspace-files: randomized per-reply versioning (SPEC 2-4)', () => {
  it('numbers saves per reply (same reply revises in place, new reply increments) across 30 seeds', async () => {
    const PATHS = ['page.html', 'notes/report.md', 'data.csv']
    for (let seed = 1; seed <= 30; seed += 1) {
      const random = seeded(seed)
      const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)] as T
      const { files, recordDelivered } = setup()
      const savedBy = new Map<string, string[]>()
      const text = new Map<string, string>()
      let createdAt = 0

      for (let reply = 1; reply <= 6; reply += 1) {
        const replyId = `reply-${seed}-${reply}`
        const saves = 1 + Math.floor(random() * 3)
        for (let save = 0; save < saves; save += 1) {
          const path = pick(PATHS)
          const next = `${path} by ${replyId} save ${save}`
          const current = text.get(path)
          const edit = current !== undefined && random() < 0.6
          const toolName = edit ? 'edit_file' : 'present_file'
          const result = await files.capability.run(
            {
              id: `c-${reply}-${save}`,
              name: toolName,
              input: edit
                ? { path, edits: [{ old_text: current, new_text: next }] }
                : { path, content: next },
            },
            makeCtx('s1', replyId)
          )
          assert.equal(result.status, 'ok', result.content)
          const ref = recordDelivered('s1', replyId, toolName, result, ++createdAt)

          const replies = savedBy.get(path) ?? []
          const revised = replies.at(-1) === replyId
          if (!revised) {
            replies.push(replyId)
          }
          savedBy.set(path, replies)
          text.set(path, next)

          assert.equal(ref.version, replies.length, `seed ${seed} ${replyId} ${path}`)
          assert.equal(/revised in this reply/.test(result.content), revised)
        }
      }

      // Every path's latest read matches the final reply's text.
      for (const [path, expectedText] of text) {
        const read = await files.capability.run(
          { id: `read-${path}`, name: 'read_file', input: { path } },
          makeCtx('s1', 'final-check')
        )
        assert.equal(read.status, 'ok')
        assert.ok(read.content.endsWith(expectedText), `seed ${seed} ${path} latest content`)
      }
      files.dispose()
    }
  })
})

describe('workspace-files: preview panel state, Spine facts, compaction ledger, & dispose (SPEC 7-8)', () => {
  it('manages version pins, active-only reveal, upload toggle retention, Spine facts, and dispose()', async () => {
    const { files, panel, log, publishFiles } = setup('s1')
    publishFiles('s1', [
      {
        kind: 'delivered',
        fileId: 'f1',
        name: 'a.html',
        path: 'a.html',
        size: 10,
        mimeType: 'text/html',
        version: 1,
        producer: 'workspace-files',
        messageId: 'r1',
        createdAt: 100,
      },
      {
        kind: 'delivered',
        fileId: 'f2',
        name: 'a.html',
        path: 'a.html',
        size: 12,
        mimeType: 'text/html',
        version: 2,
        producer: 'workspace-files',
        messageId: 'r2',
        createdAt: 200,
      },
    ])

    // Opening historical version f1 pins it and opens the panel.
    files.openDeliveredFile('s1', {
      id: 'f1',
      name: 'a.html',
      path: 'a.html',
      size: 10,
      mimeType: 'text/html',
      version: 1,
    })
    assert.equal(panel.slot.isOpen('s1'), true)
    const keyA = files.getSession('s1').activeKey
    assert.ok(keyA)
    assert.equal(files.getSession('s1').selectedFileIdByKey[keyA], 'f1')

    // Opening latest version f2 clears the version pin.
    files.openDeliveredFile('s1', {
      id: 'f2',
      name: 'a.html',
      path: 'a.html',
      size: 12,
      mimeType: 'text/html',
      version: 2,
    })
    assert.equal(files.getSession('s1').selectedFileIdByKey[keyA], undefined)

    // ToolFileDelivered opens panel only when isActiveSession is true; background chats never hijack.
    log.publish<ToolFileDelivered>({
      type: 'ToolFileDelivered',
      sessionId: 's2',
      messageId: 'r2',
      isActiveSession: false,
      file: {
        kind: 'delivered',
        fileId: 'bg-1',
        name: 'chart.png',
        path: 'chart.png',
        size: 10,
        mimeType: 'image/png',
        producer: 'python',
        messageId: 'r2',
        createdAt: 200,
      },
    })
    assert.equal(panel.slot.isOpen('s2'), false)
    const keyBg = files.getSession('s2').activeKey
    assert.ok(keyBg)

    // Opened upload stays valid across close/toggle even when absent from artifact list.
    files.openUploadFile('s1', 'up-9')
    const uploadKey = files.getSession('s1').activeKey
    assert.ok(uploadKey)
    assert.deepEqual(files.getSession('s1').uploadKeys, [uploadKey])
    files.closePanel('s1')
    files.togglePanel('s1', [keyA])
    assert.equal(files.getSession('s1').activeKey, uploadKey)

    // SessionDeleted drops only that chat; SessionHistoryReplaced clears all chats.
    log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    assert.equal(files.getSession('s1').activeKey, null)
    assert.equal(files.getSession('s2').activeKey, keyBg)
    log.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
    assert.equal(files.getSession('s2').activeKey, null)

    // dispose() unsubscribes from EventLog so subsequent ToolFileDelivered does not mutate state.
    files.dispose()
    log.publish<ToolFileDelivered>({
      type: 'ToolFileDelivered',
      sessionId: 's3',
      messageId: 'r9',
      isActiveSession: true,
      file: {
        kind: 'delivered',
        fileId: 'post-dispose',
        name: 'ignored.md',
        path: 'ignored.md',
        size: 5,
        mimeType: 'text/markdown',
        producer: 'workspace-files',
        messageId: 'r9',
        createdAt: 300,
      },
    })
    assert.equal(files.getSession('s3').activeKey, null)
    assert.equal(panel.slot.isOpen('s3'), false)
  })

  it('builds compaction ledgers with saved versions and unresolved failures, and supports presenter summaries', () => {
    const { files } = setup('s1')
    const ledger = files.capability.buildCompactionLedger?.(
      [
        {
          call: { id: 'c0', name: 'read_file', input: { path: 'ignored.txt' } },
          result: { tool_use_id: 'c0', content: 'ok', status: 'ok' },
        },
        {
          call: { id: 'c1', name: 'present_file', input: { path: 'report.md' } },
          result: { tool_use_id: 'c1', content: 'disk full', status: 'error' },
        },
        {
          call: { id: 'c2', name: 'present_file', input: { path: 'report.md' } },
          result: {
            tool_use_id: 'c2',
            content: 'saved',
            status: 'ok',
            files: [
              {
                id: 'f1',
                name: 'report.md',
                path: 'report.md',
                title: 'Q4 Report',
                size: 100,
                mimeType: 'text/markdown',
                version: 1,
              },
            ],
          },
        },
        {
          call: { id: 'c3', name: 'edit_file', input: { path: 'broken.js' } },
          result: { tool_use_id: 'c3', content: 'old_text not found\ndetails', status: 'error' },
        },
      ],
      []
    )
    assert.ok(ledger)
    assert.equal(ledger.title, 'Workspace files')
    const joined = ledger.lines.join('\n')
    assert.match(joined, /report\.md.*v1, Q4 Report/)
    assert.doesNotMatch(joined, /disk full/, 'recovered failure cleared by subsequent save')
    assert.match(joined, /broken\.js.*edit_file failed: old_text not found/)
    assert.doesNotMatch(joined, /ignored\.txt/)

    const summary = files.capability.presenter?.summarize(
      { id: 'c2', name: 'present_file', input: { path: 'report.md' } },
      {
        tool_use_id: 'c2',
        content: 'saved',
        status: 'ok',
        payload: {
          tool: 'present_file',
          path: 'report.md',
          name: 'report.md',
          title: 'Q4 Report',
          version: 1,
          size: 100,
          mimeType: 'text/markdown',
          fileId: 'f1',
        },
      },
      { streaming: false }
    )
    assert.equal(summary?.lane, 'files')
    assert.equal(summary?.detail, 'Q4 Report')
    files.dispose()
  })

  it('exposes list_files and read_file to agent callers as read-only while keeping artifact writes reply-only', async () => {
    const { files, publishFiles } = setup('s1')

    assert.equal(files.capability.effectOf('read_file'), 'read')
    assert.equal(files.capability.effectOf('list_files'), 'read')
    assert.equal(files.capability.effectOf('preview_screenshot'), 'read')
    assert.equal(files.capability.effectOf('write_file'), 'session')
    assert.equal(files.capability.effectOf('present_file'), 'artifact')
    assert.equal(files.capability.effectOf('edit_file'), 'artifact')

    assert.ok(files.capability.describe?.('read_file', 'agent'))
    assert.ok(files.capability.describe?.('list_files', 'agent'))
    assert.ok(files.capability.describe?.('preview_screenshot', 'agent'))
    assert.equal(files.capability.describe?.('write_file', 'agent'), null)
    assert.equal(files.capability.describe?.('present_file', 'agent'), null)
    assert.equal(files.capability.describe?.('edit_file', 'agent'), null)

    const agentPrompt = files.capability.instructions(
      new Set(['read_file', 'list_files', 'preview_screenshot']),
      'agent'
    )
    assert.ok(agentPrompt && agentPrompt.includes('read-only'))
    assert.ok(!agentPrompt.includes('—'))
    assert.equal(files.capability.instructions(new Set(['present_file']), 'agent'), null)

    // Empty chat list_files
    const emptyRes = await files.capability.run(
      { id: 'l0', name: 'list_files', input: {} },
      makeCtx('s1', 'r1')
    )
    assert.equal(emptyRes.status, 'ok')
    assert.match(emptyRes.content, /No workspace files, drafts, or user attachments/)

    // Mixed workspace artifact + text upload + binary PDF upload
    publishFiles('s1', [
      {
        kind: 'delivered',
        fileId: 'f-md-1',
        name: 'brief.md',
        path: 'docs/brief.md',
        title: 'Design Brief',
        version: 2,
        size: 1200,
        mimeType: 'text/markdown',
        producer: 'workspace-files',
        messageId: 'm1',
        createdAt: 1,
      },
      {
        kind: 'upload',
        fileId: 'u-csv',
        name: 'pricing.csv',
        size: 400,
        mimeType: 'text/csv',
        messageId: 'm0',
        createdAt: 1,
      },
      {
        kind: 'upload',
        fileId: 'u-pdf',
        name: 'contract.pdf',
        size: 50_000,
        mimeType: 'application/pdf',
        messageId: 'm0',
        createdAt: 1,
      },
    ])

    const listRes = await files.capability.run(
      { id: 'l1', name: 'list_files', input: {} },
      { ...makeCtx('s1', 'r1'), caller: { kind: 'agent', profile: 'general', runId: 'a1' } }
    )
    assert.equal(listRes.status, 'ok')
    assert.match(listRes.content, /docs\/brief\.md.*v2.*readable via read_file/)
    assert.match(listRes.content, /pricing\.csv.*readable via read_file/)
    assert.match(listRes.content, /contract\.pdf.*not readable via read_file/)
    files.dispose()
  })

  it('supports write_file -> preview_screenshot -> edit_file -> path-only present_file workflow and cleans up on SessionDeleted', async () => {
    const panel = fakePanel('s1')
    const log = new EventLog()
    const blobs = memoryBlobStore()
    const captureCalls: PreviewCaptureRequest[] = []
    const deletedSessions: (string | undefined)[] = []
    const hostFallbackReads: { path: string; dirs?: readonly string[] }[] = []

    const store = new Map<string, Map<string, Uint8Array>>()
    const customWorkspace: SessionWorkspaceHost = {
      list: async (sid) =>
        [...(store.get(sid)?.entries() ?? [])].map(([path, bytes]) => ({
          path,
          size: bytes.byteLength,
          mimeType: path.endsWith('.html')
            ? 'text/html'
            : path.endsWith('.mmd')
              ? 'text/vnd.mermaid'
              : path.endsWith('.png')
                ? 'image/png'
                : 'text/plain',
        })),
      read: async (sid, path, fallbackDirs) => {
        const hit = store.get(sid)?.get(path)
        if (hit) {
          return new Uint8Array(hit)
        }
        if (fallbackDirs && fallbackDirs.length > 0) {
          hostFallbackReads.push({ path, dirs: fallbackDirs })
          if (path === 'host-chart.png') {
            return new Uint8Array([137, 80, 78, 71])
          }
        }
        return null
      },
      write: async (sid, path, bytes) => {
        let map = store.get(sid)
        if (!map) {
          map = new Map()
          store.set(sid, map)
        }
        map.set(path, new Uint8Array(bytes))
        return { path, size: bytes.byteLength, mimeType: 'text/plain' }
      },
      deleteSession: async (sid) => {
        deletedSessions.push(sid)
        if (sid) {
          store.delete(sid)
        } else {
          store.clear()
        }
      },
    }

    let counter = 0
    const files = createWorkspaceFilesSlice({
      log,
      panel: panel.slot,
      workspace: customWorkspace,
      getHostDirs: () => ['/Users/me/project'],
      host: {
        ...fakePreviewHost,
        capture: async (req): Promise<PreviewCaptureResult> => {
          captureCalls.push(req)
          return {
            dataUrl: 'data:image/jpeg;base64,/9j/TEST',
            width: req.width ?? 1280,
            height: req.height ?? 800,
            scrollWidth: 1280,
            scrollHeight: 1440,
            consoleErrors: req.entryPath === 'dashboard.html' ? ['Error: missing legend'] : [],
          }
        },
      },
      blobs,
      saveFile: async () => {},
      copyText: async () => true,
      views: {
        ...noViews,
        renderMermaidSvg: async (code) => `<svg data-src="${code.trim()}"></svg>`,
      },
      newId: () => `id${++counter}`,
    })

    // 1. write_file writes draft to outputs/ without delivering a presented file card.
    const draftRes = await files.capability.run(
      {
        id: 'w1',
        name: 'write_file',
        input: { path: 'dashboard.html', content: '<h1>Draft</h1><img src="chart.png">' },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(draftRes.status, 'ok')
    assert.equal(draftRes.files, undefined)
    assert.equal(panel.shown.has('s1'), false)

    // list_files lists the draft separately from presented artifacts.
    const listDraft = await files.capability.run(
      { id: 'l1', name: 'list_files', input: {} },
      makeCtx('s1', 'r1')
    )
    assert.match(listDraft.content, /Draft files in outputs/)
    assert.match(listDraft.content, /dashboard\.html/)

    // 2. preview_screenshot renders the draft HTML and returns images + previewImages + console errors.
    const shotRes = await files.capability.run(
      {
        id: 's1-shot',
        name: 'preview_screenshot',
        input: { path: 'dashboard.html', width: 900, height: 600, scroll_y: 200 },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(shotRes.status, 'ok')
    assert.deepEqual(shotRes.images, ['data:image/jpeg;base64,/9j/TEST'])
    assert.deepEqual(shotRes.previewImages, ['data:image/jpeg;base64,/9j/TEST'])
    assert.match(shotRes.content, /900x600/)
    assert.match(shotRes.content, /1280x1440/)
    assert.match(shotRes.content, /missing legend/)
    assert.equal(captureCalls[0]?.entryPath, 'dashboard.html')
    assert.equal(captureCalls[0]?.scrollY, 200)

    // 3. edit_file on an unpresented draft edits outputs/ silently without presenting.
    const editDraft = await files.capability.run(
      {
        id: 'e1',
        name: 'edit_file',
        input: {
          path: 'dashboard.html',
          edits: [{ old_text: '<h1>Draft</h1>', new_text: '<h1>Final</h1>' }],
        },
      },
      makeCtx('s1', 'r1')
    )
    assert.equal(editDraft.status, 'ok')
    assert.equal(editDraft.files, undefined)
    assert.match(editDraft.content, /Updated draft/)

    // 4. present_file with path only publishes the edited file from outputs/.
    const presRes = await files.capability.run(
      { id: 'p1', name: 'present_file', input: { path: 'dashboard.html', title: 'Q4 Dashboard' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(presRes.status, 'ok')
    assert.equal(presRes.files?.length, 1)
    const presentedFile = presRes.files?.[0]
    assert.ok(presentedFile)
    assert.equal(presentedFile.path, 'dashboard.html')
    assert.equal(presentedFile.version, 1)
    const savedBlob = await blobs.get(presentedFile.id)
    assert.equal(await savedBlob?.text(), '<h1>Final</h1><img src="chart.png">')

    // 5. present_file falls back to hostDirs when Sandbox is off and mirrors into outputs/.
    const hostPres = await files.capability.run(
      { id: 'p2', name: 'present_file', input: { path: 'host-chart.png' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(hostPres.status, 'ok')
    assert.equal(hostPres.files?.[0]?.mimeType, 'image/png')
    assert.equal(hostFallbackReads.length, 1)
    assert.ok(store.get('s1')?.has('host-chart.png'))

    // 6. Mermaid preview_screenshot renders via renderMermaidSvg and passes image/svg+xml.
    await files.capability.run(
      { id: 'w2', name: 'write_file', input: { path: 'flow.mmd', content: 'graph TD; A-->B;' } },
      makeCtx('s1', 'r1')
    )
    const mmdShot = await files.capability.run(
      { id: 's2-shot', name: 'preview_screenshot', input: { path: 'flow.mmd' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(mmdShot.status, 'ok')
    assert.equal(captureCalls.at(-1)?.mimeType, 'image/svg+xml')

    // 7. Plain text files are rejected by preview_screenshot with guidance to use read_file.
    await files.capability.run(
      { id: 'w3', name: 'write_file', input: { path: 'notes.txt', content: 'hello' } },
      makeCtx('s1', 'r1')
    )
    const txtShot = await files.capability.run(
      { id: 's3-shot', name: 'preview_screenshot', input: { path: 'notes.txt' } },
      makeCtx('s1', 'r1')
    )
    assert.equal(txtShot.status, 'error')
    assert.match(txtShot.content, /read_file/)

    // 8. SessionDeleted cleans up the session's outputs workspace.
    log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    assert.deepEqual(deletedSessions, ['s1'])

    files.dispose()
  })
})
