import { KNOWN_PROVIDERS, makeQualifiedModelId } from './catalog.js'
import { detectProviderFromKey } from './detect.js'
import type { ProvidersController } from './providers.js'
import type { ProviderMarkId } from './providerMarks.js'
import type { ProviderVerifyResult, WireFormat } from './types.js'

/**
 * The first-run flow's single state owner. Every command is synchronous and either applies or is
 * refused; async work (checking a key, probing a server, the OpenRouter sign-in) reports its result
 * back through the same state. Views read the state and run the motion; they keep no copy of it.
 */

export type SetupProviderId = ProviderMarkId

/** Order of the logo rail, the provider grid and detection. */
export const SETUP_PROVIDERS: readonly SetupProviderId[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'openrouter',
  'xai',
  'mistral',
  'groq',
  'togetherai',
  'fireworks-ai',
]

const DEEPSEEK_KEY_URL = 'https://platform.deepseek.com/api_keys'

const isSetupProvider = (id: string): id is SetupProviderId =>
  (SETUP_PROVIDERS as readonly string[]).includes(id)

export const setupProviderName = (id: SetupProviderId): string =>
  id === 'deepseek' ? 'DeepSeek' : (KNOWN_PROVIDERS[id]?.name ?? id)

export const setupProviderKeyUrl = (id: SetupProviderId): string =>
  id === 'deepseek' ? DEEPSEEK_KEY_URL : (KNOWN_PROVIDERS[id]?.keyUrl ?? DEEPSEEK_KEY_URL)

export type KeyDetection =
  | { readonly kind: 'empty' }
  | { readonly kind: 'exact'; readonly providerId: SetupProviderId }
  | { readonly kind: 'unclear' }

/** What the key's prefix says. A bare `sk-` key (OpenAI, DeepSeek, Together AI) is unclear. */
export const detectSetupKey = (raw: string): KeyDetection => {
  if (!raw.trim()) {
    return { kind: 'empty' }
  }
  const detected = detectProviderFromKey(raw)
  return detected.kind === 'exact' && isSetupProvider(detected.providerId)
    ? { kind: 'exact', providerId: detected.providerId }
    : { kind: 'unclear' }
}

/** Provider key variables the host may find, and whose key each one is. */
const ENV_KEY_PROVIDERS: Readonly<Record<string, SetupProviderId>> = {
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
  GEMINI_API_KEY: 'google',
  GOOGLE_API_KEY: 'google',
  DEEPSEEK_API_KEY: 'deepseek',
  OPENROUTER_API_KEY: 'openrouter',
  XAI_API_KEY: 'xai',
  GROQ_API_KEY: 'groq',
  MISTRAL_API_KEY: 'mistral',
  TOGETHER_API_KEY: 'togetherai',
  FIREWORKS_API_KEY: 'fireworks-ai',
}

/** DeepSeek's key lives in the account slice; the app passes its check and save in. */
export type DeepSeekKeyPort = {
  readonly verifyKey: (key: string, signal?: AbortSignal) => Promise<ProviderVerifyResult>
  readonly saveKey: (key: string) => Promise<void>
}

/** What the host can do beyond fetch: sign in to OpenRouter, read keys from the environment. */
export type SetupHost = {
  readonly signInWithOpenRouter?: (signal: AbortSignal) => Promise<string>
  readonly listEnvKeyNames?: () => Promise<readonly string[]>
  readonly readEnvKey?: (name: string) => Promise<string | null>
}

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

const LOCAL_PRESET_NAMES: Readonly<Record<Exclude<LocalPreset, 'custom'>, string>> = {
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

/**
 * The grid over the main view has two uses: `provider` asks which provider an unclear key is
 * for; `ways` lists the other ways to connect.
 */
export type PickerMode = 'provider' | 'ways'

/** A way to connect from the `ways` grid that starts from the main view. */
export type WayChoice =
  | { readonly kind: 'openrouter' }
  | { readonly kind: 'env'; readonly name: string; readonly providerId: SetupProviderId }
  | { readonly kind: 'server'; readonly preset: Exclude<LocalPreset, 'custom'> }

export type PickerChoice =
  | { readonly kind: 'provider'; readonly providerId: SetupProviderId }
  | WayChoice

/** The grid: closed, flying in, waiting for an answer, or flying out with one. */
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

const INITIAL_LOCAL: LocalForm = {
  preset: 'ollama',
  name: '',
  url: LOCAL_PRESET_URLS.ollama,
  key: '',
  revealKey: false,
  wire: 'openai',
  error: null,
}

const INITIAL_STATE: FirstRunState = {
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

/** Holds the check on screen, then fades, before the chat takes over. */
export const HANDOFF_HOLD_MS = 650
export const HANDOFF_FADE_MS = 170
const DETECT_TIMEOUT_MS = 1500

export type SubmitOutcome = 'checking' | 'picking' | 'empty' | 'refused'

export type FirstRunControllerDeps = {
  readonly providers: ProvidersController
  readonly deepSeek: DeepSeekKeyPort | null
  readonly host: SetupHost
}

export type FirstRunController = ReturnType<typeof createFirstRunController>

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

type ConnectResult =
  | { readonly kind: 'connected' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'no-models' }
  | { readonly kind: 'not-saved'; readonly message: string }

export const createFirstRunController = ({ providers, deepSeek, host }: FirstRunControllerDeps) => {
  let state: FirstRunState = INITIAL_STATE
  const listeners = new Set<() => void>()
  /** The one piece of async work allowed at a time; replacing or aborting it drops its result. */
  let work: AbortController | null = null
  let detecting: AbortController | null = null
  let handoffTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const set = (patch: Partial<FirstRunState>) => {
    if (disposed) {
      return
    }
    state = { ...state, ...patch }
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const isIdle = () => state.phase.kind === 'idle' && state.picker.kind === 'closed'

  const beginWork = (): AbortController => {
    work?.abort()
    const controller = new AbortController()
    work = controller
    return controller
  }

  /** True when `controller` is still the current work; clears it so a result is applied once. */
  const finishWork = (controller: AbortController): boolean => {
    if (work !== controller || controller.signal.aborted) {
      return false
    }
    work = null
    return true
  }

  const clearHandoff = () => {
    if (handoffTimer !== null) {
      clearTimeout(handoffTimer)
      handoffTimer = null
    }
  }

  const connected = (activity: SetupActivity, name: string) => {
    set({ phase: { kind: 'connected', activity, name }, keyError: null, wayError: null })
    clearHandoff()
    handoffTimer = setTimeout(() => {
      set({ phase: { kind: 'leaving', activity, name } })
      handoffTimer = setTimeout(() => {
        handoffTimer = null
        // Fresh state for next time; the gate shows the chat once the phase is idle.
        set({ ...INITIAL_STATE, servers: state.servers, envKeys: state.envKeys })
      }, HANDOFF_FADE_MS)
    }, HANDOFF_HOLD_MS)
  }

  /** Saves a key that checks out and routes chats to it. DeepSeek goes through the account. */
  const connectKey = async (
    providerId: SetupProviderId,
    key: string,
    baseUrlOverride: string | undefined,
    signal: AbortSignal
  ): Promise<ConnectResult> => {
    if (providerId === 'deepseek') {
      if (!deepSeek) {
        return { kind: 'failed', message: 'DeepSeek is not available in this build' }
      }
      let result: ProviderVerifyResult
      try {
        result = await deepSeek.verifyKey(key, signal)
      } catch (error) {
        // An aborted check rejects; its result is dropped by the caller either way.
        return { kind: 'failed', message: messageOf(error) }
      }
      if (result.kind !== 'valid') {
        return result
      }
      if (signal.aborted) {
        return { kind: 'failed', message: 'cancelled' }
      }
      try {
        await deepSeek.saveKey(key)
      } catch (error) {
        return { kind: 'not-saved', message: messageOf(error) }
      }
      // DeepSeek is the primary route: a leftover model choice must not shadow it.
      providers.setActiveModel(null)
      return { kind: 'connected' }
    }

    let result: ProviderVerifyResult
    try {
      result = await providers.verifyAndConnectProvider(providerId, key, {
        ...(baseUrlOverride ? { baseUrlOverride } : {}),
        signal,
      })
    } catch (error) {
      return { kind: 'not-saved', message: messageOf(error) }
    }
    if (result.kind !== 'valid') {
      return result
    }
    const models = providers.getState().providers[providerId]?.enabledModels ?? []
    const first = models[0]
    if (!first) {
      return { kind: 'no-models' }
    }
    providers.setEnabled(true)
    providers.setActiveModel(makeQualifiedModelId(providerId, first))
    return { kind: 'connected' }
  }

  const checkKey = (providerId: SetupProviderId) => {
    const controller = beginWork()
    const key = state.key.trim()
    const baseUrl = state.baseUrl?.providerId === providerId ? state.baseUrl.url : undefined
    const activity: SetupActivity = { kind: 'key', providerId }
    set({ phase: { kind: 'busy', activity }, keyError: null, wayError: null })
    const settle = (result: ConnectResult) => {
      if (!finishWork(controller)) {
        return
      }
      if (result.kind === 'connected') {
        connected(activity, setupProviderName(providerId))
        return
      }
      const keyError: KeyError =
        result.kind === 'invalid'
          ? { kind: 'rejected', providerId }
          : result.kind === 'unreachable'
            ? { kind: 'unreachable', providerId }
            : result.kind === 'no-models'
              ? { kind: 'no-models', providerId }
              : result.kind === 'not-saved'
                ? { kind: 'not-saved', providerId, message: result.message }
                : { kind: 'failed', providerId, message: result.message }
      set({ phase: { kind: 'idle' }, keyError })
    }
    void connectKey(providerId, key, baseUrl, controller.signal).then(settle, (error: unknown) =>
      settle({ kind: 'failed', message: messageOf(error) })
    )
  }

  /** Probes a local or custom server, saves it with its models, and routes chats to the first. */
  const connectServer = (params: {
    readonly name: string
    readonly url: string
    readonly wire: WireFormat
    readonly key: string
    readonly from: 'ways' | 'page'
    readonly preset: LocalPreset
  }) => {
    const controller = beginWork()
    const activity: SetupActivity = { kind: 'server', name: params.name, from: params.from }
    set({
      phase: { kind: 'busy', activity },
      wayError: null,
      local: { ...state.local, error: null },
    })
    const fail = (error: LocalError) => {
      // A server found on this machine that fails opens its page, where the address can be fixed.
      set({
        phase: { kind: 'idle' },
        view: 'local',
        returnFocus: params.from === 'ways' ? 'ways' : state.returnFocus,
        local: {
          ...state.local,
          preset: params.preset,
          url: params.url,
          ...(params.preset === 'custom' ? {} : { name: '' }),
          error,
        },
      })
    }
    const run = async (): Promise<LocalError | null> => {
      const apiKey = params.key.trim() || null
      const probe = await providers.probeCustomEndpoint({
        baseUrl: params.url,
        wire: params.wire,
        apiKey,
        signal: controller.signal,
      })
      if (probe.kind === 'invalid') {
        return { kind: 'rejected' }
      }
      if (probe.kind === 'unreachable') {
        return { kind: 'unreachable' }
      }
      if (probe.kind === 'failed') {
        return { kind: 'failed', message: probe.message }
      }
      if ((probe.availableModelIds ?? []).length === 0) {
        return { kind: 'no-models' }
      }
      if (controller.signal.aborted) {
        return null
      }
      const cleanUrl = params.url.trim().replace(/\/+$/, '')
      const existing = providers.getState().customEndpoints.find((e) => e.baseUrl === cleanUrl)
      const saved = await providers.probeAndSaveCustomEndpoint({
        ...(existing ? { id: existing.id } : {}),
        name: params.name,
        baseUrl: params.url,
        wire: params.wire,
        ...(apiKey ? { apiKey } : {}),
        signal: controller.signal,
      })
      if (saved.kind !== 'saved') {
        return saved.kind === 'failed'
          ? { kind: 'failed', message: saved.message }
          : { kind: saved.kind === 'invalid' ? 'rejected' : 'unreachable' }
      }
      const first = saved.endpoint.enabledModels[0]
      if (!first) {
        return { kind: 'no-models' }
      }
      providers.setEnabled(true)
      providers.setActiveModel(makeQualifiedModelId(saved.endpoint.id, first))
      return null
    }
    void run().then(
      (error) => {
        if (!finishWork(controller)) {
          return
        }
        if (error) {
          fail(error)
        } else {
          connected(activity, params.name)
        }
      },
      (error: unknown) => {
        if (finishWork(controller)) {
          fail({ kind: 'failed', message: messageOf(error) })
        }
      }
    )
  }

  /**
   * Puts a key into the field as if pasted, with `providerId` as the grid's answer, then connects
   * it. A prefix that names a provider still wins; an unclear one (a bare `sk-` DeepSeek key)
   * goes to `providerId` instead of opening the grid. `patch` lands in the same update, so the
   * field never shows an in-between state.
   */
  const fillAndSubmit = (
    key: string,
    providerId: SetupProviderId,
    patch: Partial<FirstRunState> = {}
  ) => {
    set({
      ...patch,
      key,
      chosenProviderId: providerId,
      overrideDetected: false,
      keyError: null,
      view: 'main',
    })
    submitKey()
  }

  /** The OpenRouter sign-in: OpenRouter's mark presents while the browser is out. */
  const beginSignIn = (patch: Partial<FirstRunState>) => {
    const signIn = host.signInWithOpenRouter
    if (!signIn) {
      set(patch)
      return
    }
    const controller = beginWork()
    set({
      ...patch,
      view: 'main',
      returnFocus: 'options',
      wayError: null,
      keyError: null,
      pendingProvider: 'openrouter',
      phase: { kind: 'busy', activity: { kind: 'sign-in' } },
    })
    void signIn(controller.signal).then(
      (key) => {
        if (finishWork(controller)) {
          fillAndSubmit(key, 'openrouter', { phase: { kind: 'idle' }, pendingProvider: null })
        }
      },
      (error: unknown) => {
        if (!finishWork(controller)) {
          return
        }
        const message = messageOf(error)
        const wayError: WayError | null =
          message === 'cancelled'
            ? null
            : message === 'denied'
              ? { kind: 'sign-in-denied' }
              : message === 'timed-out'
                ? { kind: 'sign-in-timed-out' }
                : { kind: 'sign-in-failed', message }
        set({ phase: { kind: 'idle' }, wayError, pendingProvider: null })
      }
    )
  }

  /** A key found in the environment, used as if it had been pasted. */
  const beginEnvKey = (
    name: string,
    providerId: SetupProviderId,
    patch: Partial<FirstRunState>
  ) => {
    const read = host.readEnvKey
    if (!read) {
      set(patch)
      return
    }
    set({ ...patch, wayError: null, pendingProvider: providerId })
    const missing = () => set({ wayError: { kind: 'env-missing', name }, pendingProvider: null })
    void read(name).then((value) => {
      // Dropped if anything else started, or the screen went away, while it was being read.
      if (!isIdle() || state.pendingProvider !== providerId) {
        return
      }
      if (value?.trim()) {
        fillAndSubmit(value.trim(), providerId, { pendingProvider: null })
      } else {
        missing()
      }
    }, missing)
  }

  const submitKey = (): SubmitOutcome => {
    if (!isIdle()) {
      return 'refused'
    }
    if (!state.key.trim()) {
      set({ keyError: { kind: 'empty' } })
      return 'empty'
    }
    const providerId = effectiveProvider(state)
    if (!providerId) {
      set({ picker: { kind: 'opening', mode: 'provider' }, keyError: null, wayError: null })
      return 'picking'
    }
    checkKey(providerId)
    return 'checking'
  }

  const detect = () => {
    if (detecting) {
      return
    }
    const controller = new AbortController()
    detecting = controller
    const timer = setTimeout(() => controller.abort(), DETECT_TIMEOUT_MS)
    const probeServer = async (
      preset: Exclude<LocalPreset, 'custom'>
    ): Promise<FoundServer | null> => {
      const result = await providers.probeCustomEndpoint({
        baseUrl: LOCAL_PRESET_URLS[preset],
        wire: 'openai',
        apiKey: null,
        signal: controller.signal,
      })
      const models = result.kind === 'valid' ? (result.availableModelIds ?? []).length : 0
      return models > 0 ? { preset, models } : null
    }
    const listEnv = async (): Promise<readonly FoundEnvKey[]> => {
      if (!host.listEnvKeyNames) {
        return []
      }
      const names = await host.listEnvKeyNames()
      return names.flatMap((name) => {
        const providerId = ENV_KEY_PROVIDERS[name]
        return providerId ? [{ name, providerId }] : []
      })
    }
    void Promise.allSettled([probeServer('ollama'), probeServer('lmstudio'), listEnv()]).then(
      ([ollama, lmstudio, env]) => {
        clearTimeout(timer)
        detecting = null
        const servers = [ollama, lmstudio].flatMap((r) =>
          r.status === 'fulfilled' && r.value ? [r.value] : []
        )
        set({ servers, envKeys: env.status === 'fulfilled' ? env.value : state.envKeys })
      }
    )
  }

  return {
    getState: (): FirstRunState => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    /** Typing or pasting. Clearing the field forgets the grid's answer too. */
    setKey: (value: string) => {
      if (state.phase.kind !== 'idle') {
        return
      }
      const cleared = !value.trim()
      set({
        key: value,
        keyError: null,
        wayError: null,
        ...(cleared ? { chosenProviderId: null, overrideDetected: false } : {}),
      })
    },
    toggleReveal: () => set({ revealKey: !state.revealKey }),
    submitKey,

    /** "Other ways to connect": the grid of other ways, in the provider grid's place. */
    openWays: () => {
      if (!isIdle()) {
        return
      }
      set({ picker: { kind: 'opening', mode: 'ways' }, wayError: null })
      detect()
    },
    /** "Change provider": the presented provider was wrong, so ask the grid instead of the prefix. */
    changeProvider: () => {
      if (!isIdle() || state.pendingProvider || !effectiveProvider(state)) {
        return
      }
      set({
        overrideDetected: true,
        chosenProviderId: null,
        keyError: null,
        wayError: null,
        picker: { kind: 'opening', mode: 'provider' },
      })
    },
    choose: (providerId: SetupProviderId) => {
      if (state.picker.kind !== 'open' || state.picker.mode !== 'provider') {
        return
      }
      const detected = detectSetupKey(state.key)
      set({
        picker: { kind: 'closing', mode: 'provider', chosen: { kind: 'provider', providerId } },
        chosenProviderId: providerId,
        overrideDetected: detected.kind === 'exact' && detected.providerId !== providerId,
      })
    },
    /** A way that starts here flies back to the main view; a way with its own page opens it. */
    chooseWay: (
      choice: WayChoice | { readonly kind: 'page'; readonly view: 'get-key' | 'local' }
    ) => {
      if (state.picker.kind !== 'open' || state.picker.mode !== 'ways') {
        return
      }
      if (choice.kind === 'page') {
        set({ view: choice.view, returnFocus: 'ways', picker: { kind: 'closed' } })
        return
      }
      set({ picker: { kind: 'closing', mode: 'ways', chosen: choice } })
    },
    /** Leaves the grid without an answer; a recognised key goes back to its own provider. */
    backFromPicker: () => {
      if (state.picker.kind !== 'open') {
        return
      }
      set({
        picker: { kind: 'closing', mode: state.picker.mode, chosen: null },
        ...(state.picker.mode === 'provider' ? { overrideDetected: false } : {}),
      })
    },
    /** The grid's flight finished; an answer starts its connection without asking twice. */
    pickerSettled: () => {
      const picker = state.picker
      if (picker.kind === 'opening') {
        set({ picker: { kind: 'open', mode: picker.mode } })
        return
      }
      if (picker.kind !== 'closing') {
        return
      }
      const closed: Partial<FirstRunState> = { picker: { kind: 'closed' } }
      const chosen = picker.chosen
      if (!chosen) {
        set(closed)
      } else if (chosen.kind === 'provider') {
        set(closed)
        checkKey(chosen.providerId)
      } else if (chosen.kind === 'openrouter') {
        beginSignIn(closed)
      } else if (chosen.kind === 'env') {
        beginEnvKey(chosen.name, chosen.providerId, closed)
      } else {
        set(closed)
        connectServer({
          name: LOCAL_PRESET_NAMES[chosen.preset],
          url: LOCAL_PRESET_URLS[chosen.preset],
          wire: 'openai',
          key: '',
          from: 'ways',
          preset: chosen.preset,
        })
      }
    },

    /** Stops whatever is running and returns to the form as it was. */
    cancel: () => {
      if (state.phase.kind !== 'busy') {
        return
      }
      work?.abort()
      work = null
      set({ phase: { kind: 'idle' }, pendingProvider: null })
    },

    openView: (view: Exclude<SetupView, 'main'>, returnFocus: ReturnFocus) => {
      if (!isIdle()) {
        return
      }
      set({
        view,
        returnFocus,
        wayError: null,
        keyError: view === 'base-url' ? null : state.keyError,
        ...(view === 'base-url'
          ? {
              baseUrlDraft:
                state.baseUrl && state.baseUrl.providerId === effectiveProvider(state)
                  ? state.baseUrl.url
                  : '',
            }
          : {}),
      })
    },
    back: () => {
      if (state.view === 'main' || state.phase.kind !== 'idle') {
        return
      }
      // Pages opened from the other ways grid go back to it, already open.
      set({
        view: 'main',
        local: { ...state.local, error: null },
        ...(state.returnFocus === 'ways' ? { picker: { kind: 'open', mode: 'ways' } } : {}),
      })
    },

    /** The OpenRouter sign-in from the "Get an API key" page. */
    signInWithOpenRouter: () => {
      if (host.signInWithOpenRouter && isIdle()) {
        beginSignIn({})
      }
    },

    /** Opens a provider's key page and comes back to the field, ready for the paste. */
    openKeyPage: (providerId: SetupProviderId) => {
      void providers.openExternal(setupProviderKeyUrl(providerId)).catch(() => undefined)
      if (state.view === 'get-key') {
        set({ view: 'main', returnFocus: 'field' })
      }
    },

    setLocal: (patch: Partial<Omit<LocalForm, 'error'>>) => {
      if (state.phase.kind !== 'idle') {
        return
      }
      const preset = patch.preset
      const presetUrl =
        preset === undefined || preset === state.local.preset
          ? {}
          : { url: preset === 'custom' ? '' : LOCAL_PRESET_URLS[preset] }
      set({ local: { ...state.local, ...patch, ...presetUrl, error: null } })
    },
    submitLocal: (fallbackName: string) => {
      if (!isIdle()) {
        return
      }
      const local = state.local
      if (!local.url.trim()) {
        set({ local: { ...local, error: { kind: 'no-url' } } })
        return
      }
      const name =
        local.preset === 'custom'
          ? local.name.trim() || fallbackName
          : LOCAL_PRESET_NAMES[local.preset]
      connectServer({
        name,
        url: local.url.trim(),
        wire: local.preset === 'custom' ? local.wire : 'openai',
        key: local.preset === 'custom' ? local.key : '',
        from: 'page',
        preset: local.preset,
      })
    },

    setBaseUrlDraft: (value: string) => set({ baseUrlDraft: value }),
    /** Saves the address for the key's provider and checks the key again through it. */
    submitBaseUrl: () => {
      const providerId = effectiveProvider(state)
      if (!providerId || !isIdle()) {
        return
      }
      const url = state.baseUrlDraft.trim()
      set({ view: 'main', returnFocus: 'field', baseUrl: url ? { providerId, url } : null })
      checkKey(providerId)
    },

    detect,

    /** The screen went away (a chat opened): stop any check and close what was open. */
    hidden: () => {
      if (state.phase.kind === 'busy') {
        work?.abort()
        work = null
        set({ phase: { kind: 'idle' } })
      }
      if (state.picker.kind !== 'closed' || state.pendingProvider) {
        set({ picker: { kind: 'closed' }, pendingProvider: null, overrideDetected: false })
      }
    },

    dispose: () => {
      disposed = true
      work?.abort()
      work = null
      detecting?.abort()
      detecting = null
      clearHandoff()
      listeners.clear()
    },
  }
}
