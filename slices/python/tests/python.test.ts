import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  ActiveSessionChanged,
  ReplyLifecycleChanged,
  SessionCreated,
  SessionDeleted,
  SessionFilesChanged,
  SessionHistoryReplaced,
} from '@simple-syrup/spine/facts/session'
import { memoryBlobStore, memoryNoticePort, memoryStore } from '@simple-syrup/test-support'
import { EventLog } from '@simple-syrup/spine/runtime'
import {
  createPythonSlice,
  type NativePythonHost,
  type NativeRunResponse,
  type PythonPhase,
  type PythonSliceDeps,
} from '@simple-syrup/slice-python'

const RESTART_NOTICE_TAG = '<python_kernel_reset>'

const response = (overrides: Partial<NativeRunResponse> = {}): NativeRunResponse => ({
  stdout: '',
  result: null,
  error: null,
  interrupted: false,
  restarted: false,
  images: [],
  dropped: 0,
  files: [],
  ...overrides,
})

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
const deferred = <T>(): Deferred<T> => {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** In-memory stand-in for the Rust sandbox: scripted replies, recorded calls. */
const createFakeHost = () => {
  const log: string[] = []
  const runs: { code: string; sessionId: string | undefined }[] = []
  const staged: string[] = []
  const stagedBytes = new Map<string, Uint8Array>()
  let phaseHandler: ((phase: PythonPhase) => void) | null = null
  let reply: (code: string) => Promise<NativeRunResponse> = async () => response()

  const host: NativePythonHost = {
    run: (code, sessionId) => {
      runs.push({ code, sessionId })
      log.push(`run:${code}`)
      return reply(code)
    },
    interrupt: async () => {
      log.push('interrupt')
    },
    reset: async () => {
      log.push('reset')
    },
    stageUpload: async (sessionId, fileId, _name, bytes) => {
      const key = `${sessionId}:${fileId}`
      staged.push(key)
      stagedBytes.set(key, bytes)
    },
    onPhase: (handler) => {
      phaseHandler = handler
      return () => {
        phaseHandler = null
      }
    },
    runtimeStatus: async () => ({ ready: true, version: '3.12', venvPython: null, packages: [] }),
    resetRuntime: async () => {
      log.push('resetRuntime')
    },
  }
  return {
    host,
    log,
    runs,
    staged,
    stagedBytes,
    emitPhase: (phase: PythonPhase) => phaseHandler?.(phase),
    setReply: (next: (code: string) => Promise<NativeRunResponse>) => {
      reply = next
    },
  }
}

const setup = (overrides: Partial<PythonSliceDeps> = {}) => {
  const fake = createFakeHost()
  const events = new EventLog()
  const python = createPythonSlice({
    log: events,
    native: fake.host,
    store: memoryStore(),
    now: () => 0,
    ...overrides,
  })
  return { fake, events, python }
}

const run = (python: ReturnType<typeof setup>['python'], code: string, sessionId = 's1') =>
  python.run(code, { signal: new AbortController().signal, sessionId })

describe('python slice: scheduling', () => {
  it('resolves aborted without reaching the engine when the signal is already aborted', async () => {
    const { fake, python } = setup()
    const controller = new AbortController()
    controller.abort()

    const result = await python.run('1', { signal: controller.signal, sessionId: 's1' })

    assert.equal(result.status, 'aborted')
    assert.equal(result.durationMs, 0)
    assert.deepEqual(fake.runs, [])
  })

  it('runs one call at a time, in call order', async () => {
    const { fake, python } = setup()
    const first = deferred<NativeRunResponse>()
    fake.setReply((code) => (code === 'first' ? first.promise : Promise.resolve(response())))

    const a = run(python, 'first')
    const b = run(python, 'second')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(
      fake.runs.map((r) => r.code),
      ['first'],
      'second must wait for first'
    )

    first.resolve(response({ stdout: 'done' }))
    await Promise.all([a, b])
    assert.deepEqual(
      fake.runs.map((r) => r.code),
      ['first', 'second']
    )
  })

  it('resolves a run aborted while queued as aborted, without reaching the engine', async () => {
    const { fake, python } = setup()
    const first = deferred<NativeRunResponse>()
    fake.setReply(() => first.promise)

    const a = run(python, 'first')
    const controller = new AbortController()
    const b = python.run('queued', { signal: controller.signal, sessionId: 's1' })
    controller.abort()

    const queued = await b
    assert.equal(queued.status, 'aborted')
    first.resolve(response())
    await a
    assert.deepEqual(
      fake.runs.map((r) => r.code),
      ['first']
    )
  })

  it('forwards engine phases after announcing starting', async () => {
    const { fake, python } = setup()
    const phases: PythonPhase[] = []
    fake.setReply(async () => {
      fake.emitPhase('installing')
      fake.emitPhase('running')
      return response()
    })

    await python.run('1', { signal: new AbortController().signal, onPhase: (p) => phases.push(p) })

    assert.deepEqual(phases, ['starting', 'installing', 'running'])
  })

  it('calls host.interrupt() when a native run is aborted mid-flight and resolves aborted (C03)', async () => {
    const { fake, python } = setup()
    const inFlight = deferred<NativeRunResponse>()
    fake.setReply(() => inFlight.promise)

    const controller = new AbortController()
    const running = python.run('while True: pass', { signal: controller.signal, sessionId: 's1' })
    await Promise.resolve()
    controller.abort()
    inFlight.resolve(response({ interrupted: true, error: 'KeyboardInterrupt' }))

    const result = await running
    assert.equal(result.status, 'aborted')
    assert.ok(fake.log.includes('interrupt'), 'mid-run abort must invoke host.interrupt()')
    python.dispose()
  })
})

describe('python slice: output to the model', () => {
  it('joins stdout (minus its final newline), the trailing repr, and the error', async () => {
    const { fake, python } = setup()
    fake.setReply(async () => response({ stdout: 'line\n', result: '42', error: 'ValueError: x' }))

    const result = await run(python, 'x')

    assert.equal(result.text, 'line\n42\nValueError: x')
    assert.equal(result.status, 'error')
  })

  it('reports (no output) when there is nothing to show', async () => {
    const { python } = setup()
    const result = await run(python, 'pass')
    assert.equal(result.text, '(no output)')
    assert.equal(result.status, 'ok')
  })

  it('truncates text beyond outputLimit and says how much was cut', async () => {
    const { fake, python } = setup({ params: { outputLimit: 10 } })
    fake.setReply(async () => response({ stdout: 'x'.repeat(25) }))

    const result = await run(python, 'x')

    // 25 characters, limit 10 => 15 cut.
    assert.equal(result.text, `${'x'.repeat(10)}\n… [output truncated: 15 more characters]`)
  })

  it('keeps text of exactly outputLimit characters and cuts one more', async () => {
    const { fake, python } = setup({ params: { outputLimit: 10 } })
    fake.setReply(async (code) => response({ stdout: 'y'.repeat(Number(code)) }))

    const atLimit = await run(python, '10')
    const overLimit = await run(python, '11')

    assert.equal(atLimit.text, 'y'.repeat(10))
    assert.equal(overLimit.text, `${'y'.repeat(10)}\n… [output truncated: 1 more characters]`)
  })

  it('decodes presented files to bytes and notes them for the model', async () => {
    const { fake, python } = setup()
    // "aGk=" is base64 for "hi" (bytes 104, 105).
    fake.setReply(async () =>
      response({ files: [{ name: 'out.txt', mimeType: 'text/plain', dataBase64: 'aGk=' }] })
    )

    const result = await run(python, 'present_file("out.txt")')

    assert.equal(result.files.length, 1)
    assert.equal(result.files[0]?.name, 'out.txt')
    assert.deepEqual([...(result.files[0]?.data ?? [])], [104, 105])
    assert.equal(result.text, '(no output)\n[Offered to the user for download: out.txt (2 B)]')
  })

  it('notes attached and dropped images', async () => {
    const { fake, python } = setup()
    fake.setReply(async () => response({ images: ['data:a', 'data:b'], dropped: 1 }))

    const result = await run(python, 'plot')

    assert.deepEqual(result.images, ['data:a', 'data:b'])
    assert.equal(
      result.text,
      '(no output)\n[2 images attached below]\n[1 more image not attached: at most 6 per call]'
    )
  })
})

describe('python slice: restart notice', () => {
  it('prefixes the notice once, on the result after the kernel restarted', async () => {
    const { fake, python } = setup()
    fake.setReply(async (code) =>
      code === 'crash' ? response({ restarted: true, error: 'kernel died' }) : response()
    )

    const crashed = await run(python, 'crash')
    const next = await run(python, 'after')
    const later = await run(python, 'later')

    assert.equal(crashed.status, 'error')
    assert.ok(next.text.startsWith(RESTART_NOTICE_TAG), next.text)
    assert.ok(!later.text.includes(RESTART_NOTICE_TAG), later.text)
  })

  it('drops a pending notice when another session takes the kernel', async () => {
    const { fake, python } = setup()
    fake.setReply(async (code) => (code === 'crash' ? response({ restarted: true }) : response()))

    await run(python, 'crash', 's1')
    const other = await run(python, 'fresh', 's2')

    assert.ok(!other.text.includes(RESTART_NOTICE_TAG), other.text)
  })
})

describe('python slice: uploads', () => {
  const upload = (id: string) => ({
    id,
    name: `${id}.csv`,
    loadBlob: async () => new Blob(['a,b']),
  })

  it('stages each upload once per session', async () => {
    const { fake, python } = setup()
    const signal = new AbortController().signal

    await python.run('1', { signal, sessionId: 's1', uploads: [upload('f1')] })
    await python.run('2', { signal, sessionId: 's1', uploads: [upload('f1'), upload('f2')] })

    assert.deepEqual(fake.staged, ['s1:f1', 's1:f2'])
  })

  it('stages again for a different session', async () => {
    const { fake, python } = setup()
    const signal = new AbortController().signal

    await python.run('1', { signal, sessionId: 's1', uploads: [upload('f1')] })
    await python.run('2', { signal, sessionId: 's2', uploads: [upload('f1')] })

    assert.deepEqual(fake.staged, ['s1:f1', 's2:f1'])
  })
})

describe('python slice: session lifecycle facts', () => {
  it('silently resets the kernel when its owning session is deleted', async () => {
    const { fake, events, python } = setup()
    await run(python, 'x = 1', 's1')

    events.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    const next = await run(python, 'x', 's1')

    assert.ok(fake.log.includes('reset'))
    assert.ok(!next.text.includes(RESTART_NOTICE_TAG), 'owner is gone; no notice')
  })

  it('leaves the kernel alone when another session is deleted', async () => {
    const { fake, events, python } = setup()
    await run(python, 'x = 1', 's1')

    events.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's2' })

    assert.ok(!fake.log.includes('reset'))
  })

  it('resets the kernel when the session history is replaced', async () => {
    const { fake, events, python } = setup()
    await run(python, 'x = 1', 's1')

    events.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })

    assert.ok(fake.log.includes('reset'))
  })

  it('stops reacting after dispose', async () => {
    const { fake, events, python } = setup()
    await run(python, 'x = 1', 's1')
    python.dispose()

    events.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })

    assert.ok(!fake.log.includes('reset'))
  })
})

describe('python slice: managed runtime and tool', () => {
  it('reinstalls the runtime, then resets the kernel', async () => {
    const { fake, python } = setup()
    assert.ok(python.runtime)

    await python.runtime.reset()

    assert.deepEqual(fake.log, ['resetRuntime', 'reset'])
  })

  it('describes the persistent local Python REPL tool', () => {
    const tool = setup().python.tool

    assert.equal(tool.name, 'python')
    assert.match(tool.description, /persistent Python 3 REPL on the local machine/)
    assert.deepEqual(tool.input_schema.required, ['code'])
  })

  it('owns its simple-syrup:python toggle, mounts SessionFilesChanged uploads, and writes outputs to BlobStore', async () => {
    const store = memoryStore()
    const blobs = memoryBlobStore()
    await blobs.put([
      { id: 'up-1', blob: new Blob(['a,b'], { type: 'text/csv' }) },
      { id: 'doc-v1', blob: new Blob(['old'], { type: 'text/markdown' }) },
      { id: 'doc-v2', blob: new Blob(['new'], { type: 'text/markdown' }) },
      { id: 'py-old', blob: new Blob(['x'], { type: 'image/png' }) },
    ])

    let counter = 0
    const { fake, events, python } = setup({
      store,
      blobs,
      newId: () => `gen-${++counter}`,
    })

    // Toggle persistence under simple-syrup:python (defaults on in Settings -> Tools)
    const toggle = python.capability.toggle
    assert.ok(toggle)
    assert.equal(toggle.isEnabled(), true)
    let notified = 0
    const unsub = toggle.subscribe(() => {
      notified += 1
    })
    toggle.setEnabled(false)
    assert.equal(toggle.isEnabled(), false)
    assert.equal(store.get('simple-syrup:python'), 'false')
    assert.equal(notified, 1)
    toggle.setEnabled(true)
    assert.equal(toggle.isEnabled(), true)
    assert.equal(store.get('simple-syrup:python'), 'true')
    assert.equal(notified, 2)
    unsub()

    assert.deepEqual(
      python.capability
        .declareTools({
          questionText: '',
          enabledCapabilities: { python: true },
          declaredToolsSoFar: [],
        })
        .map((t) => t.name),
      ['python']
    )
    assert.deepEqual(
      python.capability.declareTools({
        questionText: '',
        enabledCapabilities: { python: false },
        declaredToolsSoFar: [],
      }),
      []
    )

    // SessionFilesChanged mounts uploads + latest non-python delivered files (excluding python outputs).
    events.publishSticky<SessionFilesChanged>('s1', {
      type: 'SessionFilesChanged',
      sessionId: 's1',
      files: [
        {
          kind: 'upload',
          fileId: 'up-1',
          name: 'raw.csv',
          size: 3,
          mimeType: 'text/csv',
          messageId: 'u1',
          createdAt: 1,
        },
        {
          kind: 'delivered',
          fileId: 'doc-v1',
          name: 'report.md',
          path: 'report.md',
          size: 3,
          mimeType: 'text/markdown',
          producer: 'workspace-files',
          messageId: 'a1',
          createdAt: 2,
        },
        {
          kind: 'delivered',
          fileId: 'py-old',
          name: 'chart.png',
          path: 'chart.png',
          size: 1,
          mimeType: 'image/png',
          producer: 'python',
          messageId: 'a1',
          createdAt: 3,
        },
        {
          kind: 'delivered',
          fileId: 'doc-v2',
          name: 'report.md',
          path: 'report.md',
          size: 3,
          mimeType: 'text/markdown',
          producer: 'workspace-files',
          messageId: 'a2',
          createdAt: 4,
        },
      ],
    })

    fake.setReply(async () =>
      response({
        stdout: 'ok\n',
        files: [{ name: 'out.txt', mimeType: 'text/plain', dataBase64: 'aGk=' }],
      })
    )

    const ctx = {
      sessionId: 's1',
      replyId: 'r1',
      signal: new AbortController().signal,
      caller: { kind: 'reply' as const },
      citedUrls: new Map<string, number>(),
      isActive: () => true,
      onProgress: () => {},
      readReplyState: () => undefined,
      writeReplyState: () => {},
    }

    const res = await python.capability.run(
      { id: 'c1', name: 'python', input: { code: 'print("ok")' } },
      ctx
    )
    assert.equal(res.status, 'ok')
    assert.deepEqual(fake.staged, ['s1:up-1', 's1:doc-v2'])
    assert.equal(new TextDecoder().decode(fake.stagedBytes.get('s1:up-1')), 'a,b')
    assert.equal(new TextDecoder().decode(fake.stagedBytes.get('s1:doc-v2')), 'new')
    assert.equal(res.files?.length, 1)
    assert.equal(res.files?.[0]?.producer, 'python')
    assert.equal(await (await blobs.get('gen-1'))?.text(), 'hi')

    const bad = await python.capability.run({ id: 'c2', name: 'python', input: { src: '1' } }, ctx)
    assert.equal(bad.status, 'error')
    assert.match(bad.content, /Invalid input/)
    python.dispose()
  })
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

describe('python slice: randomized kernel queue, ownership, restart notice, staging, & truncation (SPEC 1-9)', () => {
  it('matches an independent SPEC reference model on the native engine across randomized runs, aborts, uploads, and lifecycle facts', async () => {
    const LIMIT = 32
    const SESSIONS = ['s1', 's2', 's3'] as const

    for (let seed = 1; seed <= 20; seed += 1) {
      const rand = seeded(seed * 733 + 11)
      const nextInt = (max: number) => Math.floor(rand() * max)

      let inFlight = 0
      let maxInFlight = 0
      const executedOrder: string[] = []
      const stagedLog: string[] = []
      const repliesByCode = new Map<string, () => Promise<NativeRunResponse>>()

      const host: NativePythonHost = {
        run: async (code) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          executedOrder.push(code)
          try {
            const fn = repliesByCode.get(code)
            return fn ? await fn() : response()
          } finally {
            inFlight -= 1
          }
        },
        interrupt: async () => undefined,
        reset: async () => undefined,
        stageUpload: async (sessionId, fileId) => {
          stagedLog.push(`${sessionId ?? ''}:${fileId}`)
        },
        onPhase: () => () => undefined,
        runtimeStatus: async () => ({
          ready: true,
          version: '3.12',
          venvPython: null,
          packages: [],
        }),
        resetRuntime: async () => undefined,
      }

      const events = new EventLog()
      const blobs = memoryBlobStore([
        { id: 'u1', blob: new Blob(['csv1']) },
        { id: 'u2', blob: new Blob(['csv2']) },
        { id: 'd1', blob: new Blob(['doc1']) },
        { id: 'py1', blob: new Blob(['pyout']) },
      ])
      const python = createPythonSlice({
        log: events,
        native: host,
        store: memoryStore(),
        blobs,
        now: () => 0,
        params: { outputLimit: LIMIT },
      })

      // Independent SPEC reference model
      let refOwner: string | null = null
      let refNotice = false
      const refStaged = new Set<string>()
      const refExpectedStagingEvents: string[] = []
      const refSessionFiles = new Map<string, string[]>()
      let opCounter = 0

      const expectedRunCodes: string[] = []

      for (let step = 0; step < 30; step += 1) {
        const where = `seed ${seed} step ${step}`
        const action = nextInt(10)

        if (action === 0) {
          const sid = SESSIONS[nextInt(SESSIONS.length)] ?? 's1'
          events.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: sid })
          refSessionFiles.delete(sid)
          if (refOwner === sid) {
            refOwner = null
            refNotice = false
            refStaged.clear()
          }
          continue
        }
        if (action === 1) {
          events.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
          refSessionFiles.clear()
          refOwner = null
          refNotice = false
          refStaged.clear()
          continue
        }
        if (action === 2 && python.runtime) {
          await python.runtime.reset()
          refOwner = null
          refNotice = false
          refStaged.clear()
          continue
        }

        // Launch 1..3 concurrent calls through capability.run (mixing pre-aborted, queued-aborted, and normal runs).
        const batchSize = 1 + nextInt(3)
        const gate = deferred<undefined>()
        const calls: {
          code: string
          sid: string
          mode: 'pre-abort' | 'queued-abort' | 'run'
          restarted: boolean
          stdoutLen: number
          hasError: boolean
          promise: Promise<Awaited<ReturnType<typeof python.capability.run>>>
        }[] = []

        for (let b = 0; b < batchSize; b += 1) {
          const code = `op-${++opCounter}`
          const sid = SESSIONS[nextInt(SESSIONS.length)] ?? 's1'
          const modeRoll = rand()
          const mode: 'pre-abort' | 'queued-abort' | 'run' =
            modeRoll < 0.15 ? 'pre-abort' : b > 0 && modeRoll < 0.45 ? 'queued-abort' : 'run'
          const restarted = mode === 'run' && rand() < 0.25
          const lenChoices = [0, LIMIT - 1, LIMIT, LIMIT + 1, LIMIT + 25]
          const stdoutLen = lenChoices[nextInt(lenChoices.length)] ?? 0
          const hasError = mode === 'run' && !restarted && rand() < 0.25

          if (b === 0 && rand() < 0.5) {
            const includeU2 = rand() < 0.5
            events.publishSticky<SessionFilesChanged>(sid, {
              type: 'SessionFilesChanged',
              sessionId: sid,
              files: [
                {
                  kind: 'upload',
                  fileId: 'u1',
                  name: 'u1.csv',
                  size: 4,
                  mimeType: 'text/csv',
                  messageId: 'm1',
                  createdAt: 1,
                },
                ...(includeU2
                  ? [
                      {
                        kind: 'upload' as const,
                        fileId: 'u2',
                        name: 'u2.csv',
                        size: 4,
                        mimeType: 'text/csv',
                        messageId: 'm1b',
                        createdAt: 1,
                      },
                    ]
                  : []),
                {
                  kind: 'delivered',
                  fileId: 'd1',
                  name: 'doc.md',
                  path: 'doc.md',
                  size: 4,
                  mimeType: 'text/markdown',
                  producer: 'workspace-files',
                  messageId: 'm2',
                  createdAt: 2,
                },
                {
                  kind: 'delivered',
                  fileId: 'py1',
                  name: 'gen.png',
                  path: 'gen.png',
                  size: 5,
                  mimeType: 'image/png',
                  producer: 'python',
                  messageId: 'm3',
                  createdAt: 3,
                },
              ],
            })
            refSessionFiles.set(sid, includeU2 ? ['u1', 'u2', 'd1'] : ['u1', 'd1'])
          }

          repliesByCode.set(code, async () => {
            if (b === 0) {
              await gate.promise
            }
            return response({
              stdout: 'a'.repeat(stdoutLen),
              error: hasError ? 'E' : null,
              restarted,
            })
          })

          const ac = new AbortController()
          if (mode === 'pre-abort') {
            ac.abort()
          }
          const promise = python.capability.run(
            { id: code, name: 'python', input: { code } },
            {
              sessionId: sid,
              replyId: 'r1',
              signal: ac.signal,
              caller: { kind: 'reply' },
              citedUrls: new Map(),
              isActive: () => true,
              onProgress: () => undefined,
              readReplyState: () => undefined,
              writeReplyState: () => undefined,
            }
          )
          if (mode === 'queued-abort') {
            ac.abort()
          }
          calls.push({ code, sid, mode, restarted, stdoutLen, hasError, promise })
        }

        gate.resolve(undefined)
        const outcomes = await Promise.all(calls.map((c) => c.promise))

        for (let i = 0; i < calls.length; i += 1) {
          const call = calls[i]
          const res = outcomes[i]
          if (!call || !res) {
            continue
          }
          if (call.mode !== 'run') {
            assert.equal(
              res.status,
              'aborted',
              `${where} (${call.code}): aborted call must resolve aborted`
            )
            assert.ok(
              !executedOrder.includes(call.code),
              `${where} (${call.code}): aborted call must not reach host`
            )
            continue
          }

          expectedRunCodes.push(call.code)
          if (refOwner !== null && refOwner !== call.sid) {
            refNotice = false
            refStaged.clear()
          }
          refOwner = call.sid
          const expectNotice: boolean = refNotice
          refNotice = false

          for (const uid of refSessionFiles.get(call.sid) ?? []) {
            const key = `${call.sid}:${uid}`
            if (!refStaged.has(key)) {
              refStaged.add(key)
              refExpectedStagingEvents.push(key)
            }
          }

          assert.equal(
            res.content.startsWith(RESTART_NOTICE_TAG),
            expectNotice,
            `${where} (${call.code}): restart notice mismatch (expected ${expectNotice}, content=${JSON.stringify(res.content)})`
          )

          if (call.restarted) {
            assert.equal(
              res.status,
              'error',
              `${where} (${call.code}): restarted run reports error`
            )
            refNotice = true
          } else {
            assert.equal(
              res.status,
              call.hasError ? 'error' : 'ok',
              `${where} (${call.code}): status mismatch`
            )
            const body = expectNotice
              ? res.content.slice(res.content.indexOf('\n\n') + 2)
              : res.content
            const stdoutPart = call.stdoutLen > 0 ? 'a'.repeat(call.stdoutLen) : ''
            const errorPart = call.hasError ? 'E' : ''
            const rawText = [stdoutPart, errorPart].filter(Boolean).join('\n') || '(no output)'
            if (rawText.length <= LIMIT) {
              assert.equal(body, rawText, `${where} (${call.code}): exact non-truncated output`)
            } else if (call.hasError) {
              const reserveMarker = '\n… [stdout truncated]\n\n'
              const headBudget = LIMIT - errorPart.length - reserveMarker.length
              const expected =
                headBudget <= 0 || !stdoutPart
                  ? errorPart
                  : `${stdoutPart.slice(0, headBudget)}\n… [stdout truncated: ${Math.max(0, stdoutPart.length - headBudget)} more characters]\n\n${errorPart}`
              assert.equal(body, expected, `${where} (${call.code}): error-preserving truncation`)
            } else {
              assert.equal(
                body,
                `${rawText.slice(0, LIMIT)}\n… [output truncated: ${rawText.length - LIMIT} more characters]`,
                `${where} (${call.code}): exact truncation boundary`
              )
            }
          }
        }
      }

      assert.equal(maxInFlight, 1, `seed ${seed}: native engine must execute strictly serially`)
      assert.deepEqual(
        executedOrder,
        expectedRunCodes,
        `seed ${seed}: FIFO execution order mismatch`
      )
      assert.deepEqual(
        stagedLog,
        refExpectedStagingEvents,
        `seed ${seed}: exact upload staging sequence must match SPEC 5 (and omit :py1)`
      )
      python.dispose()
    }
  })
})

describe('python slice: native failure reporting (SPEC 5, 8, 9)', () => {
  it('warns the model when native uploads are missing or fail to stage and retries uncached uploads', async () => {
    let failStage = true
    const stagedKeys: string[] = []
    const fake = createFakeHost()
    const host: NativePythonHost = {
      ...fake.host,
      stageUpload: async (sessionId, fileId, name, bytes) => {
        if (name === 'huge.csv' && failStage) {
          throw new Error('uploaded file huge.csv exceeds the 50 MB sandbox limit')
        }
        stagedKeys.push(`${sessionId}:${fileId}`)
        await fake.host.stageUpload(sessionId, fileId, name, bytes)
      },
      run: async () => response({ stdout: 'ran ok\n' }),
    }
    const events = new EventLog()
    const python = createPythonSlice({
      log: events,
      native: host,
      store: memoryStore(),
      now: () => 0,
    })

    const uploads = [
      { id: 'u-missing', name: 'gone.pdf', loadBlob: async () => undefined },
      {
        id: 'u-big',
        name: 'huge.csv',
        loadBlob: async () => new Blob(['a,b\n1,2\n'], { type: 'text/csv' }),
      },
      {
        id: 'u-ok',
        name: 'ok.txt',
        loadBlob: async () => new Blob(['hello'], { type: 'text/plain' }),
      },
    ]

    const first = await python.run('print("hi")', {
      signal: new AbortController().signal,
      sessionId: 's1',
      uploads,
    })
    assert.equal(first.status, 'ok')
    assert.match(first.text, /^<python_uploads_warning>/)
    assert.match(first.text, /gone\.pdf: local file data is unavailable/)
    assert.match(first.text, /huge\.csv: uploaded file huge\.csv exceeds the 50 MB sandbox limit/)
    assert.match(first.text, /ran ok/)
    assert.deepEqual(stagedKeys, ['s1:u-ok'])

    // Once huge.csv succeeds, only gone.pdf still warns and ok.txt is not restaged.
    failStage = false
    const second = await python.run('print("retry")', {
      signal: new AbortController().signal,
      sessionId: 's1',
      uploads,
    })
    assert.equal(second.status, 'ok')
    assert.match(second.text, /gone\.pdf: local file data is unavailable/)
    assert.doesNotMatch(second.text, /huge\.csv/)
    assert.deepEqual(stagedKeys, ['s1:u-ok', 's1:u-big'])

    python.dispose()
  })

  it('serializes in-flight native reset before subsequent run and propagates runtime.reset failures', async () => {
    const order: string[] = []
    const resetGate = deferred<undefined>()
    let failReset = false
    const fake = createFakeHost()
    const host: NativePythonHost = {
      ...fake.host,
      reset: async () => {
        order.push('reset:start')
        if (failReset) {
          throw new Error('reset ipc failure')
        }
        await resetGate.promise
        order.push('reset:done')
      },
      run: async (code) => {
        order.push(`run:${code}`)
        return response({ stdout: 'ok\n' })
      },
    }
    const events = new EventLog()
    const notices = memoryNoticePort()
    const python = createPythonSlice({
      log: events,
      native: host,
      store: memoryStore(),
      notify: notices,
      now: () => 0,
    })

    // Establish s1 ownership.
    await python.run('init', { signal: new AbortController().signal, sessionId: 's1' })
    order.length = 0

    // Delete s1 starts async reset; starting a run immediately must wait for reset to finish first.
    events.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    const nextRun = python.run('after', { signal: new AbortController().signal, sessionId: 's2' })
    await Promise.resolve()
    assert.deepEqual(order, ['reset:start'])
    resetGate.resolve(undefined)
    const res = await nextRun
    assert.equal(res.status, 'ok')
    assert.deepEqual(order, ['reset:start', 'reset:done', 'run:after'])

    // runtime.reset() must await kernel.reset() and surface host.reset() rejection.
    failReset = true
    assert.ok(python.runtime)
    const managedRuntime = python.runtime
    await assert.rejects(() => managedRuntime.reset(), /reset ipc failure/)
    assert.ok(notices.history.some((n) => n.tone === 'error'))

    python.dispose()
  })

  it('reports background native reset failure via notify and retries reset before next run', async () => {
    let resetAttempts = 0
    let shouldFailReset = true
    const fake = createFakeHost()
    const host: NativePythonHost = {
      ...fake.host,
      reset: async () => {
        resetAttempts += 1
        if (shouldFailReset) {
          throw new Error('kernel busy')
        }
      },
      run: async () => response({ stdout: 'clean\n' }),
    }
    const events = new EventLog()
    const notices = memoryNoticePort()
    const python = createPythonSlice({
      log: events,
      native: host,
      store: memoryStore(),
      notify: notices,
      now: () => 0,
    })

    await python.run('x = 1', { signal: new AbortController().signal, sessionId: 's1' })
    events.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
    // Let background reset rejection settle.
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(resetAttempts, 1)
    assert.ok(notices.history.some((n) => n.tone === 'error'))

    // While host.reset still fails, the next run fails loudly instead of running on dirty state.
    const blocked = await python.run('x', { signal: new AbortController().signal, sessionId: 's2' })
    assert.equal(blocked.status, 'error')
    assert.match(blocked.text, /Failed to reset the Python kernel before running: kernel busy/)
    assert.equal(resetAttempts, 2)

    // Once host.reset recovers, dirty retry clears and execution proceeds.
    shouldFailReset = false
    const recovered = await python.run('x', {
      signal: new AbortController().signal,
      sessionId: 's2',
    })
    assert.equal(recovered.status, 'ok')
    assert.equal(resetAttempts, 3)

    python.dispose()
  })

  it('handles native interrupt rejection via notify and annotates the aborted result without unhandled rejection', async () => {
    const runGate = deferred<NativeRunResponse>()
    const fake = createFakeHost()
    const host: NativePythonHost = {
      ...fake.host,
      run: () => runGate.promise,
      interrupt: async () => {
        throw new Error('EPERM signaling worker')
      },
    }
    const notices = memoryNoticePort()
    const python = createPythonSlice({
      log: new EventLog(),
      native: host,
      store: memoryStore(),
      notify: notices,
      now: () => 0,
    })

    const ac = new AbortController()
    const pending = python.run('while True: pass', { signal: ac.signal, sessionId: 's1' })
    await Promise.resolve()
    ac.abort()
    runGate.resolve(response({ interrupted: true }))

    const result = await pending
    assert.equal(result.status, 'aborted')
    assert.match(result.text, /failed to signal the native Python worker: EPERM signaling worker/)
    assert.ok(notices.history.some((n) => n.tone === 'error'))

    python.dispose()
  })
})

describe('python slice: sandbox/host modes, parallel agent workers, repl-state ledger, & logicalPath staging', () => {
  it('honors global sandbox off for lead and general agents while forcing sandboxed=true for caller.sandboxed agents', async () => {
    let sandboxEnabled = false
    const sandboxListeners = new Set<() => void>()
    const seenRuns: Array<{
      code: string
      workerId?: string
      sandboxed?: boolean
      workingDir?: string
    }> = []
    const resetCalls: Array<{ sessionId?: string; workerId?: string } | undefined> = []
    const stagedCalls: Array<{ name: string; logicalPath?: string }> = []
    const gateA = deferred<NativeRunResponse>()
    const gateB = deferred<NativeRunResponse>()
    let inFlight = 0
    let peakInFlight = 0

    const fake = createFakeHost()
    const host: NativePythonHost = {
      ...fake.host,
      run: async (code, _sessionId, _timeoutMs, opts) => {
        seenRuns.push({
          code,
          workerId: opts?.workerId,
          sandboxed: opts?.sandboxed,
          workingDir: opts?.workingDir,
        })
        inFlight += 1
        peakInFlight = Math.max(peakInFlight, inFlight)
        try {
          if (code === 'agent-a') {
            return await gateA.promise
          }
          if (code === 'agent-b') {
            return await gateB.promise
          }
          return response({
            stdout: 'ok\n',
            globals: [{ name: 'df', typeName: 'DataFrame', preview: '3x2 [a, b]' }],
          })
        } finally {
          inFlight -= 1
        }
      },
      reset: async (opts) => {
        resetCalls.push(opts)
      },
      stageUpload: async (_sessionId, _fileId, name, _bytes, logicalPath) => {
        stagedCalls.push({ name, logicalPath })
        return `uploads/${logicalPath ?? name}`
      },
    }

    const events = new EventLog()
    const store = memoryStore({ 'simple-syrup:python-host-cwd': '/tmp/project' })
    const blobs = memoryBlobStore()
    await blobs.put([{ id: 'doc-1', blob: new Blob(['hello'], { type: 'text/plain' }) }])

    const python = createPythonSlice({
      log: events,
      native: host,
      store,
      blobs,
      sandbox: {
        get: () => sandboxEnabled,
        subscribe: (fn) => {
          sandboxListeners.add(fn)
          return () => sandboxListeners.delete(fn)
        },
      },
      now: () => 0,
    })

    // Instructions adapt to host vs sandboxed and contain zero em dashes.
    const hostInst = python.capability.instructions(new Set(['python']), 'reply') ?? ''
    assert.match(hostInst, /sandboxing turned off/)
    assert.ok(!hostInst.includes('—'))
    const agentHostInst = python.capability.instructions(new Set(['python']), 'agent') ?? ''
    assert.ok(agentHostInst.length > 0 && !agentHostInst.includes('—'))

    assert.equal(python.capability.canAgentCall?.('python'), true)
    assert.equal(python.capability.toggle?.showInComposer, false)

    // Stage workspace file with logicalPath.
    events.publishSticky<SessionFilesChanged>('s1', {
      type: 'SessionFilesChanged',
      sessionId: 's1',
      files: [
        {
          kind: 'delivered',
          fileId: 'doc-1',
          name: 'report.md',
          path: 'docs/report.md',
          size: 5,
          mimeType: 'text/markdown',
          producer: 'workspace-files',
          messageId: 'm1',
          createdAt: 1,
        },
      ],
    })

    const baseCtx = {
      sessionId: 's1',
      replyId: 'r1',
      signal: new AbortController().signal,
      citedUrls: new Map<string, number>(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => undefined,
      writeReplyState: () => undefined,
    }

    // Lead call runs unsandboxed with configured host workingDir and records globals for compaction ledger.
    const leadRes = await python.capability.run(
      { id: 'c-lead', name: 'python', input: { code: 'x = 1' } },
      { ...baseCtx, caller: { kind: 'reply' } }
    )
    assert.equal(leadRes.status, 'ok')
    assert.deepEqual(stagedCalls, [{ name: 'report.md', logicalPath: 'docs/report.md' }])
    assert.equal(seenRuns[0]?.sandboxed, false)
    assert.equal(seenRuns[0]?.workingDir, '/tmp/project')

    const ledger = python.capability.buildCompactionLedger?.(
      [
        {
          call: { id: 'c-lead', name: 'python', input: { code: 'x = 1' } },
          result: { tool_use_id: 'c-lead', status: 'ok', content: 'ok' },
        },
      ],
      []
    )
    const ledgerText = ledger?.lines.join('\n') ?? ''
    assert.ok(
      ledgerText.includes('Live REPL variables:') &&
        ledgerText.includes('`df` (DataFrame): 3x2 [a, b]')
    )

    // Two subagents (one sandboxed research agent, one host general agent) run concurrently.
    const pA = python.capability.run(
      { id: 'c-a', name: 'python', input: { code: 'agent-a' } },
      {
        ...baseCtx,
        caller: { kind: 'agent', profile: 'research', runId: 'run-a', sandboxed: true },
      }
    )
    const pB = python.capability.run(
      { id: 'c-b', name: 'python', input: { code: 'agent-b' } },
      { ...baseCtx, caller: { kind: 'agent', profile: 'general', runId: 'run-b' } }
    )
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(peakInFlight, 2, 'parallel subagents execute concurrently on isolated workers')

    gateA.resolve(response({ stdout: 'a\n' }))
    gateB.resolve(response({ stdout: 'b\n' }))
    await Promise.all([pA, pB])

    const runA = seenRuns.find((r) => r.code === 'agent-a')
    const runB = seenRuns.find((r) => r.code === 'agent-b')
    assert.equal(runA?.workerId, 'agent:run-a')
    assert.equal(
      runA?.sandboxed,
      true,
      'research subagent stays sandboxed even when global sandbox is off'
    )
    assert.equal(runA?.workingDir, undefined)
    assert.equal(runB?.workerId, 'agent:run-b')
    assert.equal(runB?.sandboxed, false, 'general subagent follows global host mode')
    assert.equal(runB?.workingDir, '/tmp/project')

    // Settling the reply cleans up ephemeral agent:* workers.
    events.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId: 's1',
      messageId: 'm1',
      phase: 'settled',
    })
    await Promise.resolve()
    const cleanedIds = resetCalls
      .map((c) => c?.workerId)
      .filter(Boolean)
      .sort()
    assert.deepEqual(cleanedIds, ['agent:run-a', 'agent:run-b'])

    // Switching sandbox back on restores sandboxed instructions.
    sandboxEnabled = true
    for (const fn of sandboxListeners) {
      fn()
    }
    const sandboxInst = python.capability.instructions(new Set(['python']), 'reply') ?? ''
    assert.match(sandboxInst, /sandboxed local Python 3 REPL/)
    assert.ok(!sandboxInst.includes('—'))

    python.dispose()
  })

  it('tracks per-chat working folders, recent folders, and new-chat last-folder inheritance', async () => {
    const events = new EventLog()
    const store = memoryStore()
    const seenRuns: Array<{ sessionId?: string; workingDir?: string; sandboxed?: boolean }> = []
    const resetCalls: Array<{ sessionId?: string; workerId?: string } | undefined> = []

    const native: NativePythonHost = {
      run: async (_code, sessionId, _timeoutMs, opts) => {
        seenRuns.push({
          sessionId,
          workingDir: opts?.workingDir,
          sandboxed: opts?.sandboxed,
        })
        return response({ stdout: 'ok\n' })
      },
      interrupt: async () => {},
      reset: async (opts) => {
        resetCalls.push(opts)
      },
      stageUpload: async () => {},
      onPhase: () => () => {},
      runtimeStatus: async () => ({ ready: true, version: '3.13', venvPython: null, packages: [] }),
      resetRuntime: async () => {},
      pickFolder: async () => null,
    }

    const python = createPythonSlice({
      log: events,
      native,
      store,
      sandbox: { get: () => false, subscribe: () => () => {} },
    })

    const runIn = (sessionId: string) =>
      python.capability.run(
        { id: `c-${sessionId}`, name: 'python', input: { code: '1+1' } },
        {
          sessionId,
          replyId: 'r1',
          signal: new AbortController().signal,
          caller: { kind: 'reply' },
          citedUrls: new Map(),
          isActive: () => true,
          onProgress: () => {},
          readReplyState: () => undefined,
          writeReplyState: () => {},
        }
      )

    // Default starts at Home (''); setting default adds to recent list.
    assert.equal(python.defaultWorkingDir(), '')
    python.setDefaultWorkingDir('/Users/test/Default///')
    assert.equal(python.defaultWorkingDir(), '/Users/test/Default')
    assert.equal(python.workingDir('s1'), '/Users/test/Default')
    assert.deepEqual(python.recentWorkingDirs(), ['/Users/test/Default'])

    // Per-chat folders isolate sessions and allow explicit Home ('') override.
    python.setWorkingDir('s1', '/Users/test/Projects/')
    python.setWorkingDir('s2', '')
    assert.equal(python.workingDir('s1'), '/Users/test/Projects')
    assert.equal(python.workingDir('s2'), '')
    assert.deepEqual(python.recentWorkingDirs('s1'), [
      '/Users/test/Projects',
      '/Users/test/Default',
    ])

    await runIn('s1')
    await runIn('s2')
    assert.equal(seenRuns[0]?.workingDir, '/Users/test/Projects')
    assert.equal(seenRuns[1]?.workingDir, undefined, 'explicit Home omits workingDir override')

    // Changing an active chat's folder clears its worker so the next run respawns in the new dir.
    resetCalls.length = 0
    python.setWorkingDir('s1', '/Users/test/Other')
    await Promise.resolve()
    assert.deepEqual(resetCalls, [{ sessionId: 's1' }])

    // With rememberLastWorkingDir OFF, clicking New Chat from s1 uses the default folder.
    assert.equal(python.rememberLastWorkingDir(), false)
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's1',
    })
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: null,
    })
    assert.equal(python.workingDir(null), '/Users/test/Default')

    // With rememberLastWorkingDir ON, clicking New Chat from s1 pre-sets s1's folder.
    python.setRememberLastWorkingDir(true)
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's1',
    })
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: null,
    })
    assert.equal(python.workingDir(null), '/Users/test/Other')

    // Sending on New Chat snapshots the pre-set folder onto the created session.
    events.publish<SessionCreated>({ type: 'SessionCreated', sessionId: 's3' })
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's3',
    })
    assert.equal(python.workingDir('s3'), '/Users/test/Other')
    await runIn('s3')
    assert.equal(seenRuns[2]?.workingDir, '/Users/test/Other')

    // Deleting active session s3 clears its override without losing last-used dir.
    events.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's3' })
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: null,
    })
    assert.equal(python.workingDir(null), '/Users/test/Other')

    // Explicitly changing the new-chat draft folder overrides before SessionCreated.
    python.setWorkingDir(null, '/Users/test/Fresh')
    assert.equal(python.workingDir(null), '/Users/test/Fresh')
    events.publish<SessionCreated>({ type: 'SessionCreated', sessionId: 's4' })
    assert.equal(python.workingDir('s4'), '/Users/test/Fresh')

    // Persistence survives slice recreation.
    python.dispose()
    const reloaded = createPythonSlice({
      log: new EventLog(),
      native,
      store,
      sandbox: { get: () => false, subscribe: () => () => {} },
    })
    assert.equal(reloaded.defaultWorkingDir(), '/Users/test/Default')
    assert.equal(reloaded.rememberLastWorkingDir(), true)
    assert.equal(reloaded.workingDir('s4'), '/Users/test/Fresh')
    assert.equal(reloaded.workingDir(null), '/Users/test/Fresh')
    assert.deepEqual(reloaded.recentWorkingDirs(), [
      '/Users/test/Fresh',
      '/Users/test/Other',
      '/Users/test/Projects',
      '/Users/test/Default',
    ])

    // Removing a recent folder persists across reload.
    reloaded.removeRecentWorkingDir('/Users/test/Projects')
    assert.deepEqual(reloaded.recentWorkingDirs(), [
      '/Users/test/Fresh',
      '/Users/test/Other',
      '/Users/test/Default',
    ])
    reloaded.dispose()

    // Folder drops switch the active chat's working directory only when Sandbox is off.
    let dropHandler: ((dir: string) => void) | null = null
    let previewHandler: ((dir: string | null) => void) | null = null
    let sandboxOn = true
    const sandboxListeners = new Set<() => void>()
    const setSandbox = (next: boolean) => {
      sandboxOn = next
      for (const listener of sandboxListeners) {
        listener()
      }
    }
    const dropEvents = new EventLog()
    const noticePort = memoryNoticePort()
    const dropPython = createPythonSlice({
      log: dropEvents,
      native: {
        ...native,
        pickFolder: async () => null,
        onFolderDropped: (handler) => {
          dropHandler = handler
          return () => {
            dropHandler = null
          }
        },
        onFolderDragPreview: (handler) => {
          previewHandler = handler
          return () => {
            previewHandler = null
          }
        },
      },
      store: memoryStore(),
      notify: noticePort,
      sandbox: {
        get: () => sandboxOn,
        subscribe: (listener) => {
          sandboxListeners.add(listener)
          return () => {
            sandboxListeners.delete(listener)
          }
        },
      },
    })

    dropEvents.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 'chat-drop',
    })
    assert.ok(dropHandler)
    assert.ok(previewHandler)
    assert.equal(dropPython.acceptsFolderDrop(), false)
    ;(previewHandler as (dir: string | null) => void)('/Users/test/tiptop')
    assert.equal(
      renderToStaticMarkup(createElement(dropPython.WorkingDirPicker, { sessionId: 'chat-drop' })),
      ''
    )
    ;(dropHandler as (dir: string) => void)('/Users/test/IgnoredWhileSandboxed')
    assert.equal(dropPython.workingDir('chat-drop'), '')
    assert.equal(noticePort.history.length, 0)

    setSandbox(false)
    assert.equal(dropPython.acceptsFolderDrop(), true)
    ;(previewHandler as (dir: string | null) => void)('/Users/test/tiptop')
    const previewHtml = renderToStaticMarkup(
      createElement(dropPython.WorkingDirPicker, { sessionId: 'chat-drop' })
    )
    assert.match(previewHtml, /data-drag-preview="true"/)
    assert.match(previewHtml, />tiptop</)
    assert.doesNotMatch(previewHtml, /Work in/)
    ;(previewHandler as (dir: string | null) => void)(null)
    const clearedHtml = renderToStaticMarkup(
      createElement(dropPython.WorkingDirPicker, { sessionId: 'chat-drop' })
    )
    assert.doesNotMatch(clearedHtml, /data-drag-preview="true"/)
    ;(dropHandler as (dir: string) => void)('/Users/test/DroppedRepo')
    assert.equal(dropPython.workingDir('chat-drop'), '/Users/test/DroppedRepo')
    assert.equal(noticePort.history.length, 1)

    dropPython.dispose()
    assert.equal(dropHandler, null)
    assert.equal(previewHandler, null)
  })

  it('binds chats to multi-folder projects, passes projectDirs, injects environment details, and falls back on delete', async () => {
    let projectsList: { id: string; name: string; dirs: string[] }[] = [
      {
        id: 'proj-1',
        name: 'Simple Syrup',
        dirs: ['/Users/test/deepseek-chat', '/Users/test/csa'],
      },
    ]
    const projectListeners = new Set<() => void>()
    const emitProjects = () => {
      for (const listener of projectListeners) {
        listener()
      }
    }

    const runs: { workingDir?: string; projectDirs?: readonly string[]; sandboxed?: boolean }[] = []
    let resetCalls = 0
    const fake = createFakeHost()
    const native: NativePythonHost = {
      ...fake.host,
      reset: async () => {
        resetCalls += 1
      },
      run: async (_code, _sessionId, _timeoutMs, opts) => {
        runs.push({
          workingDir: opts?.workingDir,
          projectDirs: opts?.projectDirs,
          sandboxed: opts?.sandboxed,
        })
        return response({ stdout: 'ok\n' })
      },
    }

    let sandboxOn = false
    const events = new EventLog()
    const store = memoryStore()
    const python = createPythonSlice({
      log: events,
      native,
      store,
      sandbox: { get: () => sandboxOn, subscribe: () => () => {} },
      projects: {
        list: () => projectsList,
        get: (id) => projectsList.find((p) => p.id === id),
        subscribe: (listener) => {
          projectListeners.add(listener)
          return () => {
            projectListeners.delete(listener)
          }
        },
      },
    })

    python.setRememberLastWorkingDir(true)
    python.setProject('s1', 'proj-1')
    assert.deepEqual(python.workspace('s1'), {
      kind: 'project',
      projectId: 'proj-1',
      projectName: 'Simple Syrup',
      dir: '/Users/test/deepseek-chat',
      dirs: ['/Users/test/deepseek-chat', '/Users/test/csa'],
    })
    // Selecting a project does not pollute recent standalone folders.
    assert.deepEqual(python.recentWorkingDirs('s1'), [])

    // Environment details report project name + working dir + additional dirs when unsandboxed.
    assert.deepEqual(python.environmentDetails('s1'), [
      'Project: Simple Syrup',
      'Working directory: /Users/test/deepseek-chat',
      'Additional project directories:',
      '- /Users/test/csa',
    ])

    const makeCtx = (sessionId: string) => ({
      sessionId,
      replyId: 'r1',
      caller: { kind: 'reply' as const },
      signal: new AbortController().signal,
      citedUrls: new Map<string, number>(),
      isActive: () => true,
      readReplyState: () => undefined,
      writeReplyState: () => {},
      onProgress: () => {},
    })

    // Host run forwards primary dir as workingDir and all dirs as projectDirs.
    await python.capability.run({ id: 'c1', name: 'python', input: { code: '1+1' } }, makeCtx('s1'))
    assert.deepEqual(runs.at(-1), {
      workingDir: '/Users/test/deepseek-chat',
      projectDirs: ['/Users/test/deepseek-chat', '/Users/test/csa'],
      sandboxed: false,
    })

    // Remember last folder preserves the project on New Chat.
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's1',
    })
    events.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: null,
    })
    assert.equal(python.workspace(null).kind, 'project')
    events.publish<SessionCreated>({ type: 'SessionCreated', sessionId: 's2' })
    assert.equal(python.workspace('s2').kind, 'project')

    // Editing a project's dirs updates bound sessions and resets active session worker.
    const resetsBeforeEdit = resetCalls
    projectsList = [
      {
        id: 'proj-1',
        name: 'Simple Syrup 2',
        dirs: ['/Users/test/csa', '/Users/test/deepseek-chat'],
      },
    ]
    emitProjects()
    assert.ok(resetCalls > resetsBeforeEdit)
    assert.equal(python.workingDir('s1'), '/Users/test/csa')
    assert.deepEqual(python.environmentDetails('s1'), [
      'Project: Simple Syrup 2',
      'Working directory: /Users/test/csa',
      'Additional project directories:',
      '- /Users/test/deepseek-chat',
    ])

    // Deleting the project falls back bound chats to the last known primary folder.
    projectsList = []
    emitProjects()
    assert.deepEqual(python.workspace('s1'), {
      kind: 'dir',
      dir: '/Users/test/csa',
      dirs: ['/Users/test/csa'],
    })
    assert.deepEqual(python.environmentDetails('s1'), ['Working directory: /Users/test/csa'])

    // Sandboxed mode omits environmentDetails and does not pass workingDir/projectDirs.
    sandboxOn = true
    assert.deepEqual(python.environmentDetails('s1'), [])
    await python.capability.run({ id: 'c2', name: 'python', input: { code: '2+2' } }, makeCtx('s1'))
    assert.deepEqual(runs.at(-1), {
      workingDir: undefined,
      projectDirs: undefined,
      sandboxed: true,
    })

    python.dispose()
  })
})
