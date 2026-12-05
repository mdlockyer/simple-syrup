import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ActiveSessionChanged, ReplyLifecycleChanged } from '@simple-syrup/spine/facts/session'
import { memoryNoticePort, memoryStore } from '@simple-syrup/test-support'
import { EventLog } from '@simple-syrup/spine/runtime'
import {
  createVoiceSlice,
  type MicCapture,
  type PcmPlaybackSink,
  type VoiceAudio,
  type VoiceSliceDeps,
} from '@simple-syrup/slice-voice'

// ---------- fakes ----------

type Scheduled = { samples: Float32Array; duration: number; at: number; end: () => void }

class FakePlayer implements PcmPlaybackSink {
  readonly sampleRate: number
  currentTime = 0
  closed = false
  readonly scheduled: Scheduled[] = []

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate
  }

  schedule(samples: Float32Array<ArrayBuffer>, at: number, onEnded: () => void) {
    const duration = samples.length / this.sampleRate
    this.scheduled.push({ samples: new Float32Array(samples), duration, at, end: onEnded })
    return duration
  }

  close() {
    this.closed = true
    return Promise.resolve()
  }
}

class FakeMic {
  readonly sampleRate: number
  readonly bufferSize: number
  stopped = false
  private readonly onFrame: (samples: Float32Array) => void

  constructor(sampleRate: number, bufferSize: number, onFrame: (samples: Float32Array) => void) {
    this.sampleRate = sampleRate
    this.bufferSize = bufferSize
    this.onFrame = onFrame
  }

  feed(value: number) {
    if (!this.stopped) {
      this.onFrame(new Float32Array(this.bufferSize).fill(value))
    }
  }

  feedLeading(leading: readonly number[]) {
    if (!this.stopped) {
      const data = new Float32Array(this.bufferSize)
      data.set(leading)
      this.onFrame(data)
    }
  }

  asCapture(): MicCapture {
    return {
      analyser: {
        frequencyBinCount: 0,
        fftSize: 512,
        context: { sampleRate: this.sampleRate },
        getFloatFrequencyData: () => undefined,
      },
      stop: () => {
        this.stopped = true
      },
    }
  }
}

const createFakeAudio = (options: { secure?: boolean; micError?: unknown } = {}) => {
  const players: FakePlayer[] = []
  const mics: FakeMic[] = []
  let grant: (() => void) | null = null
  let holdGrant = false
  const audio: VoiceAudio = {
    createPlayer: (rate) => {
      const player = new FakePlayer(rate)
      players.push(player)
      return player
    },
    captureMicrophone: (sampleRate, bufferSize, onFrame) => {
      if (options.micError) {
        return Promise.reject(options.micError)
      }
      const mic = new FakeMic(sampleRate, bufferSize, onFrame)
      mics.push(mic)
      const capture = mic.asCapture()
      if (holdGrant) {
        return new Promise((resolve) => {
          grant = () => resolve(capture)
        })
      }
      return Promise.resolve(capture)
    },
    secureContext: options.secure ?? true,
  }
  return {
    audio,
    contexts: players,
    mics,
    tracks: mics,
    holdNextGrant: () => {
      holdGrant = true
    },
    releaseGrant: () => grant?.(),
  }
}

type Call = { url: string; init: RequestInit }

/** A PCM stream whose chunks the test pushes one by one. */
const controllableStream = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c
    },
  })
  return {
    stream,
    push: (bytes: number[]) => controller.enqueue(new Uint8Array(bytes)),
    end: () => controller.close(),
  }
}

const setup = (
  respond: (call: Call) => Response | Promise<Response>,
  overrides: Partial<VoiceSliceDeps> & { audioOptions?: Parameters<typeof createFakeAudio>[0] } = {}
) => {
  const calls: Call[] = []
  const fake = createFakeAudio(overrides.audioOptions)
  const notices = memoryNoticePort()
  const log = overrides.log ?? new EventLog()
  const voice = createVoiceSlice({
    log,
    fetch: async (url, init) => {
      const call = { url, init }
      calls.push(call)
      return respond(call)
    },
    apiOrigin: 'https://api.test',
    apiKey: () => 'sk-test',
    store: memoryStore({ 'chat-demo:tts-voice': 'tide' }),
    audio: fake.audio,
    notify: notices,
    ...overrides,
  })
  return { voice, calls, fake, notices, log }
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
  }
}

// ---------- read-aloud ----------

describe('voice: read-aloud', () => {
  it('stops read-aloud automatically on ActiveSessionChanged and ReplyLifecycleChanged', async () => {
    const pcm = controllableStream()
    const { voice, log } = setup(() => new Response(pcm.stream))

    log.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's1',
    })
    voice.readAloud.toggle('m1', 'Hello', () => undefined)
    await settle()
    assert.equal(voice.readAloud.getState().status, 'loading')

    log.publishSticky<ActiveSessionChanged>('unit', {
      type: 'ActiveSessionChanged',
      sessionId: 's2',
    })
    assert.equal(voice.readAloud.getState().status, 'idle')

    const pcm2 = controllableStream()
    const env2 = setup(() => new Response(pcm2.stream))
    env2.voice.readAloud.toggle('m2', 'Hello again', () => undefined)
    await settle()
    assert.equal(env2.voice.readAloud.getState().status, 'loading')

    env2.log.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId: 's2',
      messageId: 'm3',
      phase: 'started',
    })
    assert.equal(env2.voice.readAloud.getState().status, 'idle')
    voice.dispose()
    env2.voice.dispose()
  })

  it('requests PCM speech with the current key and voice', async () => {
    const pcm = controllableStream()
    const { voice, calls } = setup(() => new Response(pcm.stream))

    voice.readAloud.toggle('m1', 'Hello **world**', () => undefined)
    await settle()

    assert.equal(calls[0]?.url, 'https://api.test/v1/tools/tts')
    assert.equal(new Headers(calls[0]?.init.headers).get('Authorization'), 'Bearer sk-test')
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
      text: 'Hello **world**',
      voice_id: 'tide',
      format: 'pcm',
      filter_markdown: true,
    })
  })

  it('goes loading → playing → idle as audio arrives and finishes', async () => {
    const pcm = controllableStream()
    const { voice, fake } = setup(() => new Response(pcm.stream))

    voice.readAloud.toggle('m1', 'text', () => undefined)
    assert.deepEqual(voice.readAloud.getState(), { status: 'loading', messageId: 'm1' })

    pcm.push([0x00, 0x40])
    await settle()
    assert.deepEqual(voice.readAloud.getState(), { status: 'playing', messageId: 'm1' })

    pcm.end()
    await settle()
    assert.equal(voice.readAloud.getState().status, 'playing', 'still playing scheduled audio')

    fake.contexts[0]?.scheduled.at(-1)?.end()
    assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
    assert.equal(fake.contexts[0]?.closed, true)
  })

  it('returns to idle when the audio finished playing before the stream closed', async () => {
    const pcm = controllableStream()
    const { voice, fake } = setup(() => new Response(pcm.stream))
    voice.readAloud.toggle('m1', 'text', () => undefined)
    pcm.push([0x00, 0x40])
    await settle()
    pcm.push([0x00, 0x20])
    await settle()
    assert.deepEqual(voice.readAloud.getState(), { status: 'playing', messageId: 'm1' })
    // Everything scheduled plays to its end; the server closes the stream only afterwards.
    for (const chunk of fake.contexts[0]?.scheduled ?? []) {
      chunk.end()
    }
    assert.equal(voice.readAloud.getState().status, 'playing', 'the stream may still bring more')
    pcm.end()
    await settle()
    assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
    assert.equal(fake.contexts[0]?.closed, true)
  })

  it('decodes 16-bit little-endian PCM carrying an odd byte across chunks and schedules timestamps monotonically', async () => {
    const pcm = controllableStream()
    const { voice, fake } = setup(() => new Response(pcm.stream))

    voice.readAloud.toggle('m1', 'text', () => undefined)
    // Samples: 0x4000 = 16384 → 0.5; 0x7fff = 32767 → 32767/32768. Split after the first byte.
    pcm.push([0x00])
    await settle()
    pcm.push([0x40, 0xff, 0x7f])
    await settle()
    // Second chunk arrives contiguously; third arrives after currentTime advances past buffer end.
    pcm.push([0x00, 0x80, 0x00, 0x00])
    await settle()
    const ctx = fake.contexts[0]
    assert.ok(ctx)
    ctx.currentTime = 5.0
    pcm.push([0x00, 0x20])
    await settle()

    const samples = ctx.scheduled.slice(0, 1).flatMap((s) => [...s.samples])
    assert.deepEqual(samples, [...Float32Array.from([0.5, 32767 / 32768])])
    assert.equal(ctx.sampleRate, 24000)

    assert.equal(ctx.scheduled.length, 3)
    const [first, second, third] = ctx.scheduled
    assert.ok(first && second && third)
    assert.ok(first.at > 0, 'first chunk leaves initial buffer lead time')
    assert.ok(
      Math.abs(second.at - (first.at + first.duration)) < 1e-9,
      'contiguous chunk schedules immediately after previous buffer ends'
    )
    assert.ok(
      third.at >= 5.0,
      'late chunk catches up to currentTime rather than scheduling in the past'
    )
    assert.ok(second.at >= first.at && third.at >= second.at)
    voice.dispose()
  })

  it('stops when the reply being read is toggled again, without reporting an error', async () => {
    const pcm = controllableStream()
    const errors: string[] = []
    const { voice, fake } = setup(() => new Response(pcm.stream))

    voice.readAloud.toggle('m1', 'text', (m) => errors.push(m()))
    voice.readAloud.toggle('m1', 'text', (m) => errors.push(m()))
    await settle()

    assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
    assert.equal(fake.contexts[0]?.closed, true)
    assert.equal(fake.contexts.length, 1, 'no second context')
    assert.deepEqual(errors, [])
  })

  it('switches to another reply, stopping the first', async () => {
    const { voice, fake } = setup(() => new Response(controllableStream().stream))

    voice.readAloud.toggle('m1', 'one', () => undefined)
    voice.readAloud.toggle('m2', 'two', () => undefined)

    assert.deepEqual(voice.readAloud.getState(), { status: 'loading', messageId: 'm2' })
    assert.equal(fake.contexts[0]?.closed, true)
    assert.equal(fake.contexts[1]?.closed, false)
  })

  it('goes straight to idle for a stream with no audio', async () => {
    const pcm = controllableStream()
    const { voice } = setup(() => new Response(pcm.stream))

    voice.readAloud.toggle('m1', 'text', () => undefined)
    pcm.end()
    await settle()

    assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
  })

  it('reports distinct localized messages for HTTP 400/401/402/429/500 and generic failure on network errors', async () => {
    const byStatus = new Map<number, string>()
    for (const status of [400, 401, 402, 429, 500]) {
      const errors: string[] = []
      const { voice } = setup(() => new Response('{"error":"x"}', { status }))
      voice.readAloud.toggle('m1', 'text', (m) => errors.push(m()))
      await settle()
      assert.equal(errors.length, 1, `HTTP ${status} reports one error`)
      assert.ok(errors[0] && errors[0].trim().length > 0, `HTTP ${status} message is non-empty`)
      assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
      byStatus.set(status, errors[0])
    }
    assert.equal(
      new Set(byStatus.values()).size,
      5,
      '400, 401, 402, 429, and 500 map to five distinct user messages'
    )

    const netErrors: string[] = []
    const netVoice = setup(() => {
      throw new TypeError('Failed to fetch')
    }).voice
    netVoice.readAloud.toggle('m1', 'text', (m) => netErrors.push(m()))
    await settle()
    assert.deepEqual(netErrors, [byStatus.get(500)])
  })

  it('does not report an error for a request stopped before it answered', async () => {
    const errors: string[] = []
    const { voice } = setup(
      (call) =>
        new Promise((_resolve, reject) =>
          call.init.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          )
        )
    )

    voice.readAloud.toggle('m1', 'text', (m) => errors.push(m()))
    voice.readAloud.stop()
    await settle()

    assert.deepEqual(errors, [])
    assert.deepEqual(voice.readAloud.getState(), { status: 'idle' })
  })
})

// ---------- voice input ----------

const asrOk = (text: string) => () => new Response(JSON.stringify({ text }))

const readWav = async (call: Call | undefined) => {
  assert.ok(call?.init.body instanceof FormData, 'multipart body')
  const file = call.init.body.get('file') as File
  const view = new DataView(await file.arrayBuffer())
  const ascii = (offset: number) =>
    String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(offset + i)))
  return {
    name: file.name,
    type: file.type,
    riff: ascii(0),
    wave: ascii(8),
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bits: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
    samples: [
      view.getInt16(44, true),
      view.getInt16(46, true),
      view.getInt16(48, true),
      view.getInt16(50, true),
    ],
  }
}

describe('voice: voice input', () => {
  it('does nothing outside a secure context', async () => {
    const { voice, fake } = setup(asrOk('x'), { audioOptions: { secure: false } })
    const input = voice.createVoiceInput(() => undefined)

    await input.toggle()

    assert.equal(input.available, false)
    assert.equal(input.getStatus(), 'idle')
    assert.equal(fake.tracks.length, 0, 'microphone not requested')
  })

  it('records, clamps & encodes 16 kHz mono WAV including negative/overflow samples, and hands over trimmed text', async () => {
    const texts: string[] = []
    const { voice, calls, fake } = setup(asrOk('  hello there \n'))
    const input = voice.createVoiceInput((text) => texts.push(text))
    const statuses: string[] = []
    input.subscribe(() => statuses.push(input.getStatus()))

    await input.toggle()
    assert.equal(input.getStatus(), 'recording')
    fake.mics[0]?.feedLeading([0.5, -1, 2.5, -2.5])
    fake.mics[0]?.feed(0)

    await input.toggle()

    assert.deepEqual(statuses, ['recording', 'transcribing', 'idle'])
    assert.deepEqual(texts, ['hello there'])
    assert.equal(calls[0]?.url, 'https://api.test/v1/tools/asr')
    assert.equal(new Headers(calls[0]?.init.headers).get('Authorization'), 'Bearer sk-test')
    // 2 frames × 4096 samples × 2 bytes = 16384 data bytes; 0.5 → 16383, -1 → -32768, ±2.5 clamp to 32767 / -32768.
    assert.deepEqual(await readWav(calls[0]), {
      name: 'recording.wav',
      type: 'audio/wav',
      riff: 'RIFF',
      wave: 'WAVE',
      format: 1,
      channels: 1,
      sampleRate: 16000,
      bits: 16,
      dataBytes: 16384,
      samples: [16383, -32768, 32767, -32768],
    })
    assert.equal(fake.tracks[0]?.stopped, true, 'microphone released')
  })

  it('notifies and skips callback for a blank transcript', async () => {
    const texts: string[] = []
    const { voice, fake, notices } = setup(asrOk('   '))
    const input = voice.createVoiceInput((text) => texts.push(text))

    await input.toggle()
    fake.mics[0]?.feed(0.1)
    await input.toggle()

    assert.deepEqual(texts, [])
    assert.ok((notices.latest()?.text().trim().length ?? 0) > 0)
  })

  it('reports a failed transcription', async () => {
    const { voice, fake, notices } = setup(() => new Response('busy', { status: 503 }))
    const input = voice.createVoiceInput(() => undefined)

    await input.toggle()
    fake.mics[0]?.feed(0.1)
    await input.toggle()

    assert.equal(input.getStatus(), 'idle')
    assert.ok((notices.latest()?.text().trim().length ?? 0) > 0)
  })

  it('sends nothing when nothing was recorded', async () => {
    const { voice, calls } = setup(asrOk('x'))
    const input = voice.createVoiceInput(() => undefined)

    await input.toggle()
    await input.toggle()

    assert.equal(calls.length, 0)
    assert.equal(input.getStatus(), 'idle')
  })

  it('cancels a transcription in flight and ignores its late result', async () => {
    const texts: string[] = []
    let answer: (response: Response) => void = () => undefined
    let seenSignal: AbortSignal | undefined
    const { voice, fake, notices } = setup((call) => {
      seenSignal = call.init.signal ?? undefined
      return new Promise((resolve) => {
        answer = resolve
      })
    })
    const input = voice.createVoiceInput((text) => texts.push(text))
    await input.toggle()
    fake.mics[0]?.feed(0.1)
    const finishing = input.toggle()
    await settle()
    const noticeCountBefore = notices.history.length

    await input.toggle()
    assert.equal(input.getStatus(), 'idle')
    assert.equal(seenSignal?.aborted, true)

    answer(new Response(JSON.stringify({ text: 'too late' })))
    await finishing
    assert.deepEqual(texts, [])
    assert.equal(
      notices.history.length,
      noticeCountBefore,
      'no notice for a cancelled transcription'
    )
    assert.equal(input.getStatus(), 'idle')
  })

  it('releases a microphone granted after the user cancelled', async () => {
    const { voice, fake } = setup(asrOk('x'))
    fake.holdNextGrant()
    const input = voice.createVoiceInput(() => undefined)

    const starting = input.toggle()
    input.cancel()
    fake.releaseGrant()
    await starting

    assert.equal(input.getStatus(), 'idle')
    assert.equal(fake.tracks[0]?.stopped, true)
  })

  it('distinguishes permission denied, missing microphone, and generic microphone errors', async () => {
    const msgFor = async (name: string) => {
      const { voice, notices } = setup(asrOk('x'), {
        audioOptions: { micError: new DOMException('denied', name) },
      })
      const input = voice.createVoiceInput(() => undefined)
      await input.toggle()
      assert.equal(input.getStatus(), 'idle')
      const text = notices.latest()?.text() ?? ''
      assert.ok(text.trim().length > 0, `${name} emits a non-empty notice`)
      return text
    }

    const notAllowed = await msgFor('NotAllowedError')
    const security = await msgFor('SecurityError')
    const notFound = await msgFor('NotFoundError')
    const abort = await msgFor('AbortError')

    assert.equal(
      notAllowed,
      security,
      'NotAllowedError and SecurityError share permission guidance'
    )
    assert.equal(
      new Set([notAllowed, notFound, abort]).size,
      3,
      'permission, missing device, and generic errors map to distinct messages'
    )
  })

  it('stops at the length limit, notifies, and sends at most 120 s of audio', async () => {
    const texts: string[] = []
    const { voice, calls, fake, notices } = setup(asrOk('long'))
    const input = voice.createVoiceInput((text) => texts.push(text))
    await input.toggle()

    // 120 s × 16000 = 1,920,000 samples; 4096 per frame → the 469th frame crosses the limit.
    for (let frame = 0; frame < 470; frame += 1) {
      fake.mics[0]?.feed(0.1)
    }
    assert.ok((notices.latest()?.text().trim().length ?? 0) > 0)
    await settle()

    assert.deepEqual(texts, ['long'])
    assert.equal(calls.length, 1)
    assert.equal((await readWav(calls[0])).dataBytes, 1_920_000 * 2)
  })
})

// ---------- read-aloud voice preference ----------

describe('voice: read-aloud voice preference', () => {
  const voiceSent = async (voice: ReturnType<typeof setup>['voice'], calls: Call[]) => {
    voice.readAloud.toggle(`m${calls.length}`, 'text', () => undefined)
    await settle()
    voice.readAloud.stop()
    return JSON.parse(String(calls.at(-1)?.init.body)).voice_id
  }

  it('defaults to stella when nothing or an unknown voice is stored', () => {
    // SPEC: unset or unknown → the service default, stella.
    assert.equal(
      setup(() => new Response(null), { store: memoryStore() }).voice.getTtsVoice(),
      'stella'
    )
    const odd = memoryStore({ 'chat-demo:tts-voice': 'ocean' })
    assert.equal(setup(() => new Response(null), { store: odd }).voice.getTtsVoice(), 'stella')
  })

  it('reads the saved voice from the original storage key', async () => {
    const { voice, calls } = setup(() => new Response(controllableStream().stream))
    assert.equal(voice.getTtsVoice(), 'tide')
    assert.equal(await voiceSent(voice, calls), 'tide')
  })

  it('saves a new voice, which the next read-aloud uses', async () => {
    const store = memoryStore()
    const { voice, calls } = setup(() => new Response(controllableStream().stream), { store })

    assert.equal(await voiceSent(voice, calls), 'stella')
    voice.setTtsVoice('tide')

    assert.equal(store.get('chat-demo:tts-voice'), 'tide')
    assert.equal(await voiceSent(voice, calls), 'tide')
  })
})
