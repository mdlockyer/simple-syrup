import {
  TOOL_SEARCH_TOOL_NAME,
  type ActivityStepEntry,
  type AgentProfileSpec,
  type CompactionLedgerSection,
  type ToolCapability,
} from '@simple-syrup/lib-tools'
import type { SessionDeleted, SessionHistoryReplaced } from '@simple-syrup/spine/facts/session'
import type { KeyValueStore } from '@simple-syrup/spine/ports'
import { createSubagentsPresenter, serializeSubagentForArchive } from './presenter.js'
import {
  createReplySubagentRuntime,
  settleHydratedSubagentsState,
  type ReplySubagentRuntime,
} from './runtime.js'
import { createSubagentsSetting } from './SubagentsSetting.js'
import {
  AUTO_WAIT_ID_PREFIX,
  LEGACY_RESEARCH_TOOL_NAME,
  POST_TOOL_NAME,
  STOP_SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  WAIT_TOOL_NAME,
  buildLeadSubagentInstructions,
  createLeadPostTool,
  createStopSubagentTool,
  createSubagentTool,
  createWaitTool,
} from './tools.js'
import {
  DEFAULT_SUBAGENTS_PARAMS,
  isSubagentsReplyState,
  type SubagentsParams,
  type SubagentsReplyState,
  type SubagentsSliceDeps,
  type SubagentsToolHost,
} from './types.js'

export type { SubagentsParams, SubagentsSliceDeps, SubagentsToolHost }

const SUBAGENTS_STORAGE_KEY = 'chat-demo:subagents'

const waitWithSignal = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

const buildSubagentsCompactionLedger = (
  _entries: readonly ActivityStepEntry[],
  capabilityStates: readonly unknown[]
): CompactionLedgerSection | null => {
  const MAX_LEDGER_RUNS = 16
  const lines: string[] = []
  const seenRunIds = new Set<string>()
  for (const raw of capabilityStates) {
    if (!isSubagentsReplyState(raw)) {
      continue
    }
    for (const agent of raw.agents) {
      if (seenRunIds.has(agent.runId) || agent.state.status === 'running') {
        continue
      }
      seenRunIds.add(agent.runId)
      const label = agent.title || agent.label || agent.profile
      const note = agent.summary ? `: ${agent.summary}` : ''
      if (agent.state.status === 'finished') {
        lines.push(`- ${label} (done)${note}`)
      } else if (agent.state.status === 'exhausted') {
        lines.push(`- ${label} (limit reached: ${agent.state.limit})${note}`)
      } else if (agent.state.status === 'stopped') {
        lines.push(`- ${label} (stopped: ${agent.state.reason})${note}`)
      } else if (agent.state.status === 'failed') {
        const reason =
          agent.state.error.message.split('\n')[0]?.trim().slice(0, 120) || agent.state.error.kind
        lines.push(`- ${label} (failed: ${reason})`)
      }
    }
  }
  if (lines.length === 0) {
    return null
  }
  const omitted = Math.max(0, lines.length - MAX_LEDGER_RUNS)
  const shown = omitted > 0 ? lines.slice(omitted) : lines
  return {
    title: 'Subagents',
    lines:
      omitted > 0
        ? [`(${omitted} earlier subagent ${omitted === 1 ? 'run' : 'runs'} omitted.)`, ...shown]
        : shown,
  }
}

const createSubagentsPreference = (store?: KeyValueStore) => {
  const readEnabled = () => (store ? store.get(SUBAGENTS_STORAGE_KEY) !== 'false' : true)
  let enabled = readEnabled()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const get = () => enabled
  const set = (next: boolean) => {
    if (enabled === next) {
      return
    }
    enabled = next
    store?.set(SUBAGENTS_STORAGE_KEY, String(next))
    notify()
  }
  const unsubscribeStore =
    store?.subscribe?.((key) => {
      if (key !== SUBAGENTS_STORAGE_KEY) {
        return
      }
      const next = readEnabled()
      if (next !== enabled) {
        enabled = next
        notify()
      }
    }) ?? (() => {})
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  return {
    get,
    set,
    subscribe,
    dispose: () => {
      unsubscribeStore()
      listeners.clear()
    },
  }
}

/** Standalone Settings > General subagents toggle (for dedicated settings windows). */
export const createSubagentsSettingRow = (store: KeyValueStore) => {
  const preference = createSubagentsPreference(store)
  return {
    SubagentsSetting: createSubagentsSetting(preference),
    dispose: preference.dispose,
  }
}

export const createSubagentsSlice = (deps: SubagentsSliceDeps) => {
  const params: SubagentsParams = { ...DEFAULT_SUBAGENTS_PARAMS, ...deps.params }
  const newId = deps.newId ?? (() => crypto.randomUUID())
  const activeRuntimes = new Map<string, { sessionId: string; runtime: ReplySubagentRuntime }>()

  const preference = createSubagentsPreference(deps.store)
  const isEnabled = preference.get
  const setEnabled = preference.set
  const subscribe = preference.subscribe
  const SubagentsSetting = createSubagentsSetting(preference)

  const runtimeKey = (sessionId: string, replyId: string) => `${sessionId}:${replyId}`

  const getOrCreateRuntime = (
    sessionId: string,
    replyId: string,
    readReplyState: () => unknown,
    writeReplyState: (next: unknown, opts?: { readonly persist?: boolean }) => void
  ): ReplySubagentRuntime => {
    const key = runtimeKey(sessionId, replyId)
    const existing = activeRuntimes.get(key)
    if (existing) {
      return existing.runtime
    }
    const raw = readReplyState()
    const initialState: SubagentsReplyState = isSubagentsReplyState(raw)
      ? raw
      : { agents: [], board: [] }
    const runtime = createReplySubagentRuntime({
      initialState,
      provider: deps.provider,
      tools: deps.toolHost,
      params,
      newId,
      retry: {
        limit: params.networkRetryLimit,
        wait: (attempt, signal) => waitWithSignal(params.retryBaseDelayMs * 2 ** attempt, signal),
      },
      onSync: (state, persist) => writeReplyState(state, { persist }),
    })
    activeRuntimes.set(key, { sessionId, runtime })
    return runtime
  }

  const cancelRun = (sessionId: string | null, runId: string) => {
    for (const entry of activeRuntimes.values()) {
      if (sessionId && entry.sessionId !== sessionId) {
        continue
      }
      void entry.runtime.stopOne(runId, 'user')
    }
  }

  const stopSession = (sessionId: string) => {
    for (const [key, entry] of activeRuntimes) {
      if (entry.sessionId === sessionId) {
        activeRuntimes.delete(key)
        void entry.runtime.stopAll('user')
      }
    }
  }

  const stopAllSessions = () => {
    for (const [key, entry] of activeRuntimes) {
      activeRuntimes.delete(key)
      void entry.runtime.stopAll('interrupted')
    }
  }

  const unsubscribers = [
    deps.log.subscribe<SessionDeleted>('SessionDeleted', ({ fact }) => {
      stopSession(fact.sessionId)
    }),
    deps.log.subscribe<SessionHistoryReplaced>('SessionHistoryReplaced', () => {
      stopAllSessions()
    }),
  ]

  const isLegacySpawnTool = (name: string) => deps.toolHost.agentProfile(name) !== null
  const isControlTool = (name: string) =>
    name === WAIT_TOOL_NAME || name === POST_TOOL_NAME || name === STOP_SUBAGENT_TOOL_NAME
  const presenter = createSubagentsPresenter({ cancelRun })

  const activeProfilesFor = (
    enabledCapabilities?: Readonly<Record<string, boolean>>
  ): readonly AgentProfileSpec[] => {
    if (!deps.toolHost.declareProfiles || !enabledCapabilities) {
      return []
    }
    return deps.toolHost.declareProfiles({
      questionText: '',
      enabledCapabilities,
    })
  }

  const capability: ToolCapability = {
    id: 'subagents',
    declareTools: ({ declaredToolsSoFar, declaredProfilesSoFar }) => {
      const hasLegacySpawn = declaredToolsSoFar.some((tool) => isLegacySpawnTool(tool.name))
      if (!isEnabled() && !hasLegacySpawn) {
        return []
      }
      const hasDeferredReadTools = declaredToolsSoFar.some(
        (tool) =>
          tool.defer_loading === true &&
          deps.toolHost.effectOf(tool.name) === 'read' &&
          deps.toolHost.agentProfile(tool.name) === null &&
          deps.toolHost.describe(tool.name, 'agent') !== null
      )
      const availableReadTools = declaredToolsSoFar
        .filter(
          (tool) =>
            !tool.defer_loading &&
            tool.name !== TOOL_SEARCH_TOOL_NAME &&
            deps.toolHost.effectOf(tool.name) === 'read' &&
            deps.toolHost.agentProfile(tool.name) === null &&
            deps.toolHost.describe(tool.name, 'agent') !== null
        )
        .map((tool) => tool.name)
      const profiles = declaredProfilesSoFar ?? []
      return [
        ...(isEnabled()
          ? [createSubagentTool(profiles, availableReadTools, hasDeferredReadTools)]
          : []),
        createWaitTool(params),
        createLeadPostTool(params),
        createStopSubagentTool(),
      ]
    },
    instructions: (declaredNames, audience, enabledCapabilities) => {
      if (audience !== 'reply') {
        return null
      }
      const includeGeneralTool = declaredNames.has(SUBAGENT_TOOL_NAME)
      if (
        !includeGeneralTool &&
        !declaredNames.has(WAIT_TOOL_NAME) &&
        !declaredNames.has(POST_TOOL_NAME)
      ) {
        return null
      }
      return buildLeadSubagentInstructions({
        includeGeneralTool,
        activeProfiles: includeGeneralTool ? activeProfilesFor(enabledCapabilities) : [],
      })
    },
    handles: (name) =>
      name === SUBAGENT_TOOL_NAME ||
      name === LEGACY_RESEARCH_TOOL_NAME ||
      isControlTool(name) ||
      isLegacySpawnTool(name),
    effectOf: (name) =>
      name === SUBAGENT_TOOL_NAME || name === LEGACY_RESEARCH_TOOL_NAME || isLegacySpawnTool(name)
        ? 'spawn'
        : 'session',
    run: async (call, ctx) => {
      const runtime = getOrCreateRuntime(
        ctx.sessionId,
        ctx.replyId,
        ctx.readReplyState,
        ctx.writeReplyState
      )
      if (call.name === POST_TOOL_NAME) {
        return runtime.postFromLead(call.input)
      }
      if (call.name === STOP_SUBAGENT_TOOL_NAME) {
        return runtime.stopFromLead(call.input)
      }
      if (call.name === WAIT_TOOL_NAME) {
        return runtime.wait(
          call.input,
          ctx,
          call.id.startsWith(AUTO_WAIT_ID_PREFIX)
            ? { defaultTimeoutS: params.autoWaitTimeoutS }
            : undefined
        )
      }
      return runtime.spawn(call, ctx)
    },
    presenter,
    serializeForArchive: serializeSubagentForArchive,
    buildCompactionLedger: buildSubagentsCompactionLedger,
    turnHooks: {
      onTurnEndWithoutToolCalls: ({ sessionId, replyId }) => {
        const entry = activeRuntimes.get(runtimeKey(sessionId, replyId))
        if (!entry || !entry.runtime.hasRunning()) {
          return null
        }
        return {
          syntheticCall: {
            id: `${AUTO_WAIT_ID_PREFIX}${newId().slice(0, 8)}`,
            name: WAIT_TOOL_NAME,
            input: { until: 'all', timeout_s: params.autoWaitTimeoutS },
          },
        }
      },
      onTurnSettled: ({ sessionId, replyId, reason }) => {
        const key = runtimeKey(sessionId, replyId)
        const entry = activeRuntimes.get(key)
        if (!entry) {
          return
        }
        activeRuntimes.delete(key)
        if (reason !== 'done') {
          void entry.runtime.stopAll(reason)
        }
      },
      onReplyHydrated: (raw) =>
        isSubagentsReplyState(raw) ? settleHydratedSubagentsState(raw) : raw,
    },
  }

  return {
    capability,
    SubagentsSetting,
    isEnabled,
    setEnabled,
    subscribe,
    dispose: () => {
      stopAllSessions()
      preference.dispose()
      for (const unsubscribe of unsubscribers) {
        unsubscribe()
      }
    },
  }
}

export type SubagentsSlice = ReturnType<typeof createSubagentsSlice>
