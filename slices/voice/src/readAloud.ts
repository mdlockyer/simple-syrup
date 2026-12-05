import type { Locale } from '@simple-syrup/spine/i18n'
import type { PcmPlaybackSink, VoiceAudio } from './audio.js'
import { voiceMessages } from './messages.js'
import { SpeechApiError, TTS_SAMPLE_RATE, type SpeechApi, type TtsVoice } from './speechApi.js'

/**
 * 朗读：同一时间只读一条回复。
 * 请求 TTS 的裸 PCM 流，边收边用 AudioContext 按顺序排程播放，首帧到达即出声。
 * 状态：loading（已请求、未出声）→ playing → 结束回到 idle。
 */
export type ReadAloudState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' | 'playing'; readonly messageId: string }

/** 首帧前多缓冲一点，减少网络抖动造成的断续 */
const START_DELAY = 0.1

/** 16-bit 小端 PCM 转成 Float32；奇数字节留到下一段 */
const toFloat32 = (bytes: Uint8Array) => {
  const samples = new Float32Array(bytes.length >> 1)
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples.length * 2)
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 0x8000
  }
  return samples
}

/** Text for a failed read-aloud, rendered lazily in the active locale. */
const describeReadAloudError = (error: unknown): ((locale?: Locale) => string) => {
  if (!(error instanceof SpeechApiError)) {
    return voiceMessages.lazy('ttsFailed')
  }
  const { failure } = error
  if (failure.kind === 'protocol') {
    return () => failure.message
  }
  if (failure.kind === 'http') {
    switch (failure.status) {
      // 400 表示这段正文服务端无法合成，与其余失败区分开
      case 400:
        return voiceMessages.lazy('ttsUnavailable')
      case 401:
        return voiceMessages.lazy('apiKeyInvalidRetry')
      case 402:
        return voiceMessages.lazy('insufficientBalance')
      case 429:
        return voiceMessages.lazy('rateLimited')
    }
  }
  return voiceMessages.lazy('ttsFailed')
}

export const createReadAloud = (deps: {
  api: SpeechApi
  audio: VoiceAudio
  apiKey: () => string | null
  voice: () => TtsVoice
}) => {
  let state: ReadAloudState = { status: 'idle' }
  let current: { controller: AbortController; player: PcmPlaybackSink } | null = null
  const listeners = new Set<() => void>()

  const setState = (next: ReadAloudState) => {
    state = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const finish = (controller: AbortController) => {
    if (current?.controller !== controller) {
      return
    }
    void current.player.close()
    current = null
    setState({ status: 'idle' })
  }

  /** 停止当前朗读（发送、停止生成、切换会话等场景调用） */
  const stop = () => {
    if (current) {
      const { controller } = current
      controller.abort()
      finish(controller)
    }
  }

  /**
   * 开始朗读一条回复的正文；同一条正在朗读时调用等于停止。
   * 必须在点击事件中同步调用：AudioContext 需要用户手势才能出声。
   */
  const toggle = (
    messageId: string,
    text: string,
    onError: (message: (locale?: Locale) => string) => void
  ) => {
    const reading = state.status === 'idle' ? null : state.messageId
    stop()
    if (reading === messageId) {
      return
    }
    const controller = new AbortController()
    const player = deps.audio.createPlayer(TTS_SAMPLE_RATE)
    current = { controller, player }
    setState({ status: 'loading', messageId })
    // 音色在开始朗读时读取，设置中切换后下一次朗读生效
    const apiKey = deps.apiKey()
    const voice = deps.voice()

    void (async () => {
      let nextTime = 0
      let scheduledChunks = 0
      /** 最后排程的那段已播完（按顺序排程，它播完即全部播完） */
      let lastEnded = false
      let streamDone = false
      // 流结束与最后一段播完先后不定，两者都发生后才结束朗读
      const finishIfDone = () => {
        if (streamDone && (scheduledChunks === 0 || lastEnded)) {
          finish(controller)
        }
      }
      let rest = new Uint8Array(0)
      try {
        const stream = await deps.api.synthesize(apiKey ?? '', text, voice, controller.signal)
        const reader = stream.getReader()
        controller.signal.addEventListener('abort', () => void reader.cancel().catch(() => {}))
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          const bytes = new Uint8Array(rest.length + value.length)
          bytes.set(rest)
          bytes.set(value, rest.length)
          const samples = toFloat32(bytes)
          rest = bytes.slice(samples.length * 2)
          if (samples.length === 0) {
            continue
          }
          // 网络慢于播放时从当前时间续上，不补播过去的时间
          nextTime = Math.max(
            nextTime,
            player.currentTime + (scheduledChunks > 0 ? 0 : START_DELAY)
          )
          const chunkId = ++scheduledChunks
          lastEnded = false
          const duration = player.schedule(samples, nextTime, () => {
            if (scheduledChunks === chunkId) {
              lastEnded = true
              finishIfDone()
            }
          })
          nextTime += duration
          if (state.status === 'loading' && current?.controller === controller) {
            setState({ status: 'playing', messageId })
          }
        }
        streamDone = true
        finishIfDone()
      } catch (error) {
        if (!controller.signal.aborted) {
          finish(controller)
          onError(describeReadAloudError(error))
        }
      }
    })()
  }

  return {
    toggle,
    stop,
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type ReadAloud = ReturnType<typeof createReadAloud>
