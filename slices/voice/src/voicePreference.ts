import type { KeyValueStore } from '@deepseek-chat/spine/ports'
import type { TtsVoice } from './speechApi.js'

/** Storage key kept from the original app so the saved voice survives the upgrade. */
const STORAGE_KEY = 'chat-demo:tts-voice'

/** The read-aloud voice the user picked. Unset or unknown → the service default, stella. */
export const createVoicePreference = (store: KeyValueStore) => {
  const read = (): TtsVoice => (store.get(STORAGE_KEY) === 'tide' ? 'tide' : 'stella')
  let voice: TtsVoice = read()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const unsubscribeStore =
    store.subscribe?.((key) => {
      if (key !== STORAGE_KEY) {
        return
      }
      const next = read()
      if (next !== voice) {
        voice = next
        notify()
      }
    }) ?? (() => {})

  return {
    get: (): TtsVoice => voice,
    set: (next: TtsVoice) => {
      voice = next
      store.set(STORAGE_KEY, next)
      notify()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: () => {
      unsubscribeStore()
      listeners.clear()
    },
  }
}

export type VoicePreference = ReturnType<typeof createVoicePreference>
