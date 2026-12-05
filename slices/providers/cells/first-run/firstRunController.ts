import {
  DETECT_TIMEOUT_MS,
  ENV_KEY_PROVIDERS,
  HANDOFF_FADE_MS,
  HANDOFF_HOLD_MS,
  INITIAL_FIRST_RUN_STATE,
  LOCAL_PRESET_NAMES,
  LOCAL_PRESET_URLS,
  detectSetupKey,
  effectiveProvider,
  makeQualifiedModelId,
  setupProviderKeyUrl,
  setupProviderName,
  type FirstRunProvidersPort,
  type FirstRunState,
  type FoundEnvKey,
  type FoundServer,
  type KeyError,
  type LocalError,
  type LocalForm,
  type LocalPreset,
  type ProviderVerifyResult,
  type ReturnFocus,
  type SetupActivity,
  type SetupHost,
  type SetupProviderId,
  type SetupView,
  type SubmitOutcome,
  type WayChoice,
  type WayError,
  type WireFormat,
} from '../../kernel/index.js'

export type FirstRunControllerDeps = {
  readonly providers: FirstRunProvidersPort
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

/**
 * The first-run flow's single state owner. Every provider — including DeepSeek — connects through
 * `providers.verifyAndConnectProvider`; async work reports back into the same state, and views
 * run motion only.
 */
export const createFirstRunController = ({ providers, host }: FirstRunControllerDeps) => {
  let state: FirstRunState = INITIAL_FIRST_RUN_STATE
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
        set({ ...INITIAL_FIRST_RUN_STATE, servers: state.servers, envKeys: state.envKeys })
      }, HANDOFF_FADE_MS)
    }, HANDOFF_HOLD_MS)
  }

  /** Saves a key that checks out and routes chats to its first enabled model. */
  const connectKey = async (
    providerId: SetupProviderId,
    key: string,
    baseUrlOverride: string | undefined,
    signal: AbortSignal
  ): Promise<ConnectResult> => {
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
   * it. A prefix that names a provider still wins; an unclear one goes to `providerId` instead of
   * opening the grid.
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

    openWays: () => {
      if (!isIdle()) {
        return
      }
      set({ picker: { kind: 'opening', mode: 'ways' }, wayError: null })
      detect()
    },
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
    backFromPicker: () => {
      if (state.picker.kind !== 'open') {
        return
      }
      set({
        picker: { kind: 'closing', mode: state.picker.mode, chosen: null },
        ...(state.picker.mode === 'provider' ? { overrideDetected: false } : {}),
      })
    },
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
      set({
        view: 'main',
        local: { ...state.local, error: null },
        ...(state.returnFocus === 'ways' ? { picker: { kind: 'open', mode: 'ways' } } : {}),
      })
    },

    signInWithOpenRouter: () => {
      if (host.signInWithOpenRouter && isIdle()) {
        beginSignIn({})
      }
    },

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
