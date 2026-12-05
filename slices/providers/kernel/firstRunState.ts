import { KNOWN_PROVIDERS } from './catalog.js'
import { detectSetupKey } from './detect.js'
import type { SetupProviderId, WireFormat } from './types.js'

export type SetupView = 'main' | 'get-key' | 'local' | 'base-url'

/**
 * Where a sub-page goes back to: the key field, the "Other ways to connect" link, or the other
 * ways grid it was opened from.
 */
export type ReturnFocus = 'field' | 'options' | 'ways'

export type LocalPreset = 'ollama' | 'lmstudio' | 'custom'

export const LOCAL_PRESET_URLS: Readonly<Record<Exclude<LocalPreset, 'custom'>, string>> = {
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
}

export const LOCAL_PRESET_NAMES: Readonly<Record<Exclude<LocalPreset, 'custom'>, string>> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
}

export type SetupActivity =
  | { readonly kind: 'key'; readonly providerId: SetupProviderId }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'server'; readonly name: string; readonly from: 'ways' | 'page' }

export type SetupPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly activity: SetupActivity }
  /** Saved and routed; the screen holds the check for a beat before it hands over. */
  | { readonly kind: 'connected'; readonly activity: SetupActivity; readonly name: string }
  /** The screen is fading out; the chat takes over when it finishes. */
  | { readonly kind: 'leaving'; readonly activity: SetupActivity; readonly name: string }

export type KeyError =
  | { readonly kind: 'empty' }
  | { readonly kind: 'rejected'; readonly providerId: SetupProviderId }
  | { readonly kind: 'unreachable'; readonly providerId: SetupProviderId }
  | { readonly kind: 'failed'; readonly providerId: SetupProviderId; readonly message: string }
  | { readonly kind: 'no-models'; readonly providerId: SetupProviderId }
  | { readonly kind: 'not-saved'; readonly providerId: SetupProviderId; readonly message: string }

/** What went wrong on a path from "Other ways to connect", shown above the link. */
export type WayError =
  | { readonly kind: 'sign-in-denied' }
  | { readonly kind: 'sign-in-timed-out' }
  | { readonly kind: 'sign-in-failed'; readonly message: string }
  | { readonly kind: 'env-missing'; readonly name: string }

export type LocalError =
  | { readonly kind: 'no-url' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'no-models' }
  | { readonly kind: 'failed'; readonly message: string }

export type LocalForm = {
  readonly preset: LocalPreset
  readonly name: string
  readonly url: string
  readonly key: string
  readonly revealKey: boolean
  readonly wire: WireFormat
  readonly error: LocalError | null
}

export type PickerMode = 'provider' | 'ways'

export type WayChoice =
  | { readonly kind: 'openrouter' }
  | { readonly kind: 'env'; readonly name: string; readonly providerId: SetupProviderId }
  | { readonly kind: 'server'; readonly preset: Exclude<LocalPreset, 'custom'> }

export type PickerChoice =
  | { readonly kind: 'provider'; readonly providerId: SetupProviderId }
  | WayChoice

export type PickerState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'opening'; readonly mode: PickerMode }
  | { readonly kind: 'open'; readonly mode: PickerMode }
  | {
      readonly kind: 'closing'
      readonly mode: PickerMode
      readonly chosen: PickerChoice | null
    }

export type FoundServer = {
  readonly preset: Exclude<LocalPreset, 'custom'>
  readonly models: number
}

export type FoundEnvKey = { readonly name: string; readonly providerId: SetupProviderId }

export type FirstRunState = {
  readonly view: SetupView
  readonly returnFocus: ReturnFocus
  readonly key: string
  readonly revealKey: boolean
  /** The answer from the provider grid, used when the prefix is unclear or overruled. */
  readonly chosenProviderId: SetupProviderId | null
  /** "Change provider" on a recognised key: the grid's answer wins over the prefix. */
  readonly overrideDetected: boolean
  /** A different address for one provider, from "Use a different URL". */
  readonly baseUrl: { readonly providerId: SetupProviderId; readonly url: string } | null
  readonly baseUrlDraft: string
  readonly keyError: KeyError | null
  readonly wayError: WayError | null
  readonly picker: PickerState
  /**
   * The provider a connection in progress is for while its key is still on the way (the
   * OpenRouter sign-in, a key being read from the environment), so its mark can present.
   */
  readonly pendingProvider: SetupProviderId | null
  readonly phase: SetupPhase
  readonly local: LocalForm
  readonly servers: readonly FoundServer[]
  readonly envKeys: readonly FoundEnvKey[]
}

export type SubmitOutcome = 'checking' | 'picking' | 'empty' | 'refused'

export const HANDOFF_HOLD_MS = 650
export const HANDOFF_FADE_MS = 170
export const DETECT_TIMEOUT_MS = 1500

const INITIAL_LOCAL: LocalForm = {
  preset: 'ollama',
  name: '',
  url: LOCAL_PRESET_URLS.ollama,
  key: '',
  revealKey: false,
  wire: 'openai',
  error: null,
}

export const INITIAL_FIRST_RUN_STATE: FirstRunState = {
  view: 'main',
  returnFocus: 'field',
  key: '',
  revealKey: false,
  chosenProviderId: null,
  overrideDetected: false,
  baseUrl: null,
  baseUrlDraft: '',
  keyError: null,
  wayError: null,
  picker: { kind: 'closed' },
  pendingProvider: null,
  phase: { kind: 'idle' },
  local: INITIAL_LOCAL,
  servers: [],
  envKeys: [],
}

export const setupProviderName = (id: SetupProviderId): string => KNOWN_PROVIDERS[id]?.name ?? id

export const setupProviderKeyUrl = (id: SetupProviderId): string =>
  KNOWN_PROVIDERS[id]?.keyUrl ?? ''

/** The provider the key will go to: the one its prefix names, unless the grid said otherwise. */
export const effectiveProvider = (state: FirstRunState): SetupProviderId | null => {
  const detected = detectSetupKey(state.key)
  if (detected.kind === 'empty') {
    return null
  }
  return detected.kind === 'exact' && !state.overrideDetected
    ? detected.providerId
    : state.chosenProviderId
}
