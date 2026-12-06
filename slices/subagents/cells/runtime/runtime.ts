import type { ClientTool, MessageParam, ModelProvider } from '@simple-syrup/lib-agent'
import {
  TOOL_SEARCH_TOOL,
  TOOL_SEARCH_TOOL_NAME,
  withSummaryParam,
  type AgentProfileSpec,
  type CitedSourceMeta,
  type ToolCallRecord,
  type ToolRunContext,
  type ToolRunResult,
} from '@simple-syrup/lib-tools'
import {
  POST_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  assignChildCitations,
  createMessageBoard,
  formatBoardDigest,
  type AgentRun,
  type AgentRunResult,
  type AgentRunState,
  type ChildBlock,
  type ChildToolResultBlock,
  type ChildToolUseBlock,
  type SubagentsParams,
  type SubagentsReplyState,
  type SubagentsToolHost,
} from '../../kernel/index.js'
import { runAgent, type AgentOutcome, type RunAgentInput } from './runAgent.js'
import { buildSubagentOrientation, createChildPostTool } from './tools.js'

type StopReason = Extract<AgentRunState, { status: 'stopped' }>['reason']
const STOP_REASONS: readonly StopReason[] = ['user', 'lead', 'interrupted', 'roundLimit']

const stopReasonOf = (signal: AbortSignal): StopReason =>
  STOP_REASONS.find((reason) => reason === signal.reason) ?? 'user'

type ManagedRun = {
  run: AgentRun
  live?: { readonly controller: AbortController; readonly promise: Promise<void> }
  reportedToLead: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const trimString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const getSummary = (input: unknown): string | undefined => {
  if (isRecord(input) && typeof input.summary === 'string' && input.summary.trim()) {
    return input.summary.replace(/\s+/g, ' ').trim()
  }
  return undefined
}

const getTaskPreview = (input: unknown, fallbackMessage: string): string | undefined => {
  if (isRecord(input)) {
    const raw = trimString(input.task) || trimString(input.objective)
    if (raw) {
      return raw.length > 360 ? `${raw.slice(0, 359)}…` : raw
    }
  }
  const clean = fallbackMessage.replace(/\s+/g, ' ').trim()
  if (!clean) {
    return undefined
  }
  return clean.length > 360 ? `${clean.slice(0, 359)}…` : clean
}

const trimChildBlocks = (blocks: readonly ChildBlock[], maxChars: number): ChildBlock[] =>
  blocks.map((block) => {
    if (block.type !== 'tool_result' || block.content.length <= maxChars) {
      return block
    }
    return {
      ...block,
      content: `${block.content.slice(0, maxChars)}\n[Truncated for display]`,
    }
  })

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const lastTextBlock = (blocks: readonly ChildBlock[]): string => {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block?.type === 'text' && block.text.trim()) {
      return block.text.trim()
    }
  }
  return ''
}

const appendTaskToFork = (prefix: readonly MessageParam[], taskMessage: string): MessageParam[] => {
  if (prefix.length === 0) {
    return [{ role: 'user', content: taskMessage }]
  }
  const copy = [...prefix]
  const last = copy.at(-1)
  if (last?.role === 'user') {
    if (typeof last.content === 'string') {
      copy[copy.length - 1] = { role: 'user', content: `${last.content}\n\n${taskMessage}` }
    } else {
      copy[copy.length - 1] = {
        role: 'user',
        content: [...last.content, { type: 'text', text: taskMessage }],
      }
    }
    return copy
  }
  return [...copy, { role: 'user', content: taskMessage }]
}

const GENERAL_EFFORT_LIMITS: Record<
  'quick' | 'standard' | 'thorough',
  { readonly maxRounds: number; readonly maxToolCalls: number }
> = {
  quick: { maxRounds: 4, maxToolCalls: 6 },
  standard: { maxRounds: 8, maxToolCalls: 12 },
  thorough: { maxRounds: 12, maxToolCalls: 16 },
}

const GENERAL_ROLE_PROMPT = [
  'Stay strictly inside your assigned task and boundaries. If you notice an important issue outside your scope, note it in one short line at the end rather than chasing it.',
  'Be direct and evidence-based. Quote exact filenames, headings, numbers, or links when referencing material you read, and state plainly anything you could not verify.',
].join('\n\n')

const parseRequestedTools = (raw: unknown): 'all' | 'none' | readonly string[] | undefined => {
  if (raw === undefined || raw === null) {
    return undefined
  }
  if (raw === 'none') {
    return 'none'
  }
  if (raw === 'all') {
    return 'all'
  }
  if (Array.isArray(raw)) {
    const names = raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
    return names.length === 0 ? 'none' : names
  }
  return undefined
}

const createGeneralProfile = (): AgentProfileSpec => ({
  id: 'general',
  label: 'Subagent',
  thinking: true,
  system: GENERAL_ROLE_PROMPT,
  tools: 'all',
  context: 'clean',
  finishMode: 'text',
  limits: GENERAL_EFFORT_LIMITS.standard,
  task: (input) => {
    if (!isRecord(input)) {
      return { kind: 'invalid', reason: 'Expected an object with "title" and "task".' }
    }
    const task = trimString(input.task) || trimString(input.objective)
    if (!task) {
      return {
        kind: 'invalid',
        reason: 'Missing or blank "task": describe clearly what this subagent should accomplish.',
      }
    }
    const title = trimString(input.title) || undefined
    const boundaries = trimString(input.boundaries)
    const context: 'clean' | 'fork' = input.context === 'fork' ? 'fork' : 'clean'
    const requestedTools = parseRequestedTools(input.tools)
    const effort: 'quick' | 'standard' | 'thorough' =
      input.effort === 'quick' || input.effort === 'thorough' ? input.effort : 'standard'
    const limits =
      requestedTools === 'none' ? { maxRounds: 2, maxToolCalls: 0 } : GENERAL_EFFORT_LIMITS[effort]

    const parts = [
      title ? `Task: ${title}` : 'Here is your assigned subtask.',
      `**Objective:** ${task}`,
      ...(boundaries
        ? [`**Out of scope** (covered by the lead or other subagents): ${boundaries}`]
        : []),
    ]
    return {
      kind: 'ok',
      ...(title ? { title } : {}),
      message: parts.join('\n\n'),
      context,
      ...(requestedTools !== undefined ? { tools: requestedTools } : {}),
      limits,
    }
  },
  complete: async (output) => {
    const text =
      typeof output === 'string' && output.trim()
        ? output.trim()
        : isRecord(output) && typeof output.answer === 'string' && output.answer.trim()
          ? output.answer.trim()
          : 'No findings were returned before the run ended.'
    return { content: text, sources: [] }
  },
})

const GENERAL_PROFILE = createGeneralProfile()

export type ReplySubagentRuntime = {
  readonly snapshot: () => SubagentsReplyState
  readonly hasRunning: () => boolean
  readonly runningCount: () => number
  readonly spawn: (call: ToolCallRecord, ctx: ToolRunContext) => ToolRunResult
  readonly postFromLead: (input: unknown) => ToolRunResult
  readonly stopFromLead: (input: unknown) => Promise<ToolRunResult>
  readonly stopOne: (runId: string, reason: 'user' | 'lead') => Promise<boolean>
  readonly wait: (
    input: unknown,
    ctx: ToolRunContext,
    options?: { readonly defaultTimeoutS?: number }
  ) => Promise<ToolRunResult>
  readonly stopAll: (reason: StopReason) => Promise<void>
}

export const settleHydratedSubagentsState = (state: SubagentsReplyState): SubagentsReplyState => ({
  ...state,
  agents: state.agents.map((agent) =>
    agent.state.status === 'running'
      ? { ...agent, state: { status: 'stopped', reason: 'interrupted' } }
      : agent
  ),
})

export const createReplySubagentRuntime = (options: {
  readonly initialState: SubagentsReplyState
  readonly deliveredRunIds?: ReadonlySet<string>
  readonly provider: ModelProvider
  readonly tools: SubagentsToolHost
  readonly params: SubagentsParams
  readonly onSync: (state: SubagentsReplyState, persist: boolean) => void
  readonly retry?: RunAgentInput['retry']
  readonly newId: () => string
}): ReplySubagentRuntime => {
  const { tools, params, onSync, newId } = options
  const runs = new Map<string, ManagedRun>()
  const undeliveredQueue: string[] = []
  let waiters: Array<() => void> = []

  const wakeWaiters = () => {
    const current = waiters
    waiters = []
    for (const wake of current) {
      wake()
    }
  }

  const labelOf = (runId: string): string | undefined => {
    const run = runs.get(runId)?.run
    return run?.title || run?.label
  }

  const snapshot = (): SubagentsReplyState => ({
    agents: [...runs.values()].map((entry) => entry.run),
    board: board.posts(),
  })

  const sync = (persist: boolean) => {
    onSync(snapshot(), persist)
  }

  const board = createMessageBoard(
    options.initialState.board,
    params,
    (post) => {
      sync(true)
      if (post.kind === 'question') {
        wakeWaiters()
      }
    },
    newId
  )

  for (const existing of options.initialState.agents) {
    const reportedToLead = options.deliveredRunIds?.has(existing.runId) ?? false
    runs.set(existing.runId, { run: existing, reportedToLead })
    if (!reportedToLead && existing.state.status !== 'running') {
      undeliveredQueue.push(existing.runId)
    }
  }

  const activeRunIds = () => {
    const set = new Set<string>()
    for (const [id, entry] of runs) {
      if (entry.run.state.status === 'running') {
        set.add(id)
      }
    }
    return set
  }

  const runningCount = () => activeRunIds().size

  const resolveSpawnProfile = (
    call: ToolCallRecord,
    ctx: ToolRunContext
  ): { readonly profileId: string; readonly profile: AgentProfileSpec } | null => {
    if (call.name !== SUBAGENT_TOOL_NAME) {
      const legacy = tools.agentProfile(call.name)
      return legacy ? { profileId: legacy.id ?? call.name, profile: legacy } : null
    }
    const requested = isRecord(call.input) ? trimString(call.input.profile) : ''
    if (!requested || requested === 'general') {
      return { profileId: 'general', profile: GENERAL_PROFILE }
    }
    if (tools.declareProfiles && ctx.enabledCapabilities) {
      const declared = tools.declareProfiles({
        questionText: '',
        enabledCapabilities: ctx.enabledCapabilities,
      })
      const active = declared.find((candidate) => candidate.id === requested)
      if (active) {
        return { profileId: requested, profile: active }
      }
      return null
    }
    const direct = tools.agentProfile(requested)
    return direct ? { profileId: requested, profile: direct } : null
  }

  const resolveChildTools = (
    requested: 'all' | 'none' | readonly string[],
    ctx: ToolRunContext,
    childDeferredSupported: boolean
  ): {
    readonly allowedToolNames: Set<string>
    readonly childTools: ClientTool[]
    readonly hasDeferred: boolean
  } => {
    const allowedToolNames = new Set<string>()
    const childTools: ClientTool[] = []
    if (requested === 'none') {
      return { allowedToolNames, childTools, hasDeferred: false }
    }
    const isExplicitList = Array.isArray(requested)
    const candidates: readonly string[] =
      requested === 'all' ? [...(ctx.declaredToolNames ?? [])] : requested
    for (const name of candidates) {
      if (name === TOOL_SEARCH_TOOL_NAME || allowedToolNames.has(name)) {
        continue
      }
      if (ctx.declaredToolNames && !ctx.declaredToolNames.has(name)) {
        continue
      }
      const canCall = tools.canAgentCall
        ? tools.canAgentCall(name)
        : tools.effectOf(name) === 'read'
      if (!canCall || tools.agentProfile(name) !== null) {
        continue
      }
      const described = tools.describe(name, 'agent')
      if (described) {
        allowedToolNames.add(name)
        if ((isExplicitList || !childDeferredSupported) && described.defer_loading) {
          childTools.push({
            name: described.name,
            description: described.description,
            input_schema: described.input_schema,
          })
        } else {
          childTools.push(described)
        }
      }
    }
    const hasDeferred = childDeferredSupported && childTools.some((t) => t.defer_loading === true)
    if (hasDeferred) {
      allowedToolNames.add(TOOL_SEARCH_TOOL_NAME)
      childTools.push(withSummaryParam(TOOL_SEARCH_TOOL))
    }
    return { allowedToolNames, childTools, hasDeferred }
  }

  const spawn = (call: ToolCallRecord, ctx: ToolRunContext): ToolRunResult => {
    const resolved = resolveSpawnProfile(call, ctx)
    if (!resolved) {
      const requestedName =
        call.name === SUBAGENT_TOOL_NAME && isRecord(call.input)
          ? trimString(call.input.profile) || 'unknown'
          : call.name
      return {
        content: `Unknown or inactive subagent profile: "${requestedName}".`,
        status: 'error',
      }
    }
    const { profileId, profile } = resolved

    if (runningCount() >= params.maxRunningChildren) {
      return {
        content: `Cannot start subagent: running limit reached (maxRunningChildren = ${params.maxRunningChildren}). Wait for a running subagent to finish before starting another.`,
        status: 'error',
      }
    }
    if (runs.size >= params.maxChildrenPerReply) {
      return {
        content: `Cannot start subagent: per-reply limit reached (maxChildrenPerReply = ${params.maxChildrenPerReply}). Do not start more subagents in this reply.`,
        status: 'error',
      }
    }
    const builtTask = profile.task(call.input)
    if (builtTask.kind === 'invalid') {
      return { content: `Invalid subagent task: ${builtTask.reason}`, status: 'error' }
    }

    const effectiveContext = builtTask.context ?? profile.context
    const effectiveThinking = builtTask.thinking ?? profile.thinking
    const effectiveLimits = builtTask.limits ?? profile.limits
    const effectiveFinishMode: 'tool' | 'text' =
      profile.finishMode ?? (profile.finish ? 'tool' : 'text')
    const finishTool = effectiveFinishMode === 'tool' ? profile.finish : undefined
    const childModel = profile.model ?? options.provider.defaultModel
    const childDeferredSupported = Boolean(
      options.provider.modelSpec(childModel).capabilities.deferredTools
    )
    const requestedTools = builtTask.tools ?? profile.tools
    const {
      allowedToolNames,
      childTools,
      hasDeferred: childHasDeferred,
    } = resolveChildTools(requestedTools, ctx, childDeferredSupported)
    if (Array.isArray(requestedTools) && requestedTools.length > 0 && allowedToolNames.size === 0) {
      return {
        content: `Cannot start subagent: none of the requested tools (${requestedTools.join(', ')}) are available to read-only subagents in this turn. Omit "tools" to use active read-only tools or pass [] for pure reasoning.`,
        status: 'error',
      }
    }
    const hasTools = allowedToolNames.size > 0
    const pureReasoning = effectiveFinishMode === 'text' && !hasTools
    const hasBoard = !pureReasoning

    if (hasBoard) {
      childTools.push(createChildPostTool(params))
    }
    if (finishTool) {
      childTools.push(withSummaryParam(finishTool))
    }

    const orientation = buildSubagentOrientation({
      finishMode: effectiveFinishMode,
      ...(finishTool ? { finishTool: finishTool.name } : {}),
      context: effectiveContext,
      hasTools,
      hasBoard,
      maxPosts: params.maxPostsPerChild,
      maxPostChars: params.maxPostChars,
      maxToolCalls: effectiveLimits.maxToolCalls,
      maxRounds: effectiveLimits.maxRounds,
    })
    const toolSections = hasTools
      ? tools.instructions(allowedToolNames, 'agent', ctx.enabledCapabilities)
      : []
    const system = [orientation, ...toolSections, profile.system]
      .filter((section) => section.trim().length > 0)
      .join('\n\n')

    const childDeferredManifest = childHasDeferred
      ? (tools.formatDeferredManifest?.(childTools) ?? null)
      : null
    const taskWithManifest = childDeferredManifest
      ? `${childDeferredManifest}\n\n${builtTask.message}`
      : builtTask.message
    const forkPrefix = (ctx.forkMessages?.() ?? []) as readonly MessageParam[]
    const cleanUserContent = ctx.environmentContext
      ? `${ctx.environmentContext}\n\n${taskWithManifest}`
      : taskWithManifest
    const initialMessages: MessageParam[] =
      effectiveContext === 'fork'
        ? appendTaskToFork(forkPrefix, taskWithManifest)
        : [{ role: 'user' as const, content: cleanUserContent }]

    const runId = `agent-${runs.size + 1}-${newId().slice(0, 6)}`
    const childController = new AbortController()
    const summary = getSummary(call.input)
    const inputTitle =
      builtTask.title || (isRecord(call.input) ? trimString(call.input.title) : '') || undefined
    const taskPreview = getTaskPreview(call.input, builtTask.message)
    const startedAt = Date.now()
    const entry: ManagedRun = {
      run: {
        runId,
        profile: profileId,
        label: profile.label ?? profileId,
        ...(inputTitle ? { title: inputTitle } : {}),
        context: effectiveContext,
        ...(taskPreview ? { taskPreview } : {}),
        startedBy: call.id,
        ...(summary ? { summary } : {}),
        startedAt,
        state: { status: 'running', round: 1 },
        blocks: [],
      },
      reportedToLead: false,
    }
    runs.set(runId, entry)
    sync(true)

    const childLoadedToolNames = new Set<string>()
    const runChildCalls = async (
      childCalls: ChildToolUseBlock[],
      signal: AbortSignal
    ): Promise<ChildToolResultBlock[]> => {
      const results: ChildToolResultBlock[] = new Array(childCalls.length)
      const maxParallel = Math.max(1, params.maxParallelReadCalls)

      const executeChildCall = async (childCall: ChildToolUseBlock, index: number) => {
        if (childCall.name === POST_TOOL_NAME && hasBoard) {
          const outcome = board.postFromChild(runId, childCall.input)
          results[index] = outcome.ok
            ? {
                type: 'tool_result',
                tool_use_id: childCall.id,
                content: `Posted ${outcome.post.kind} to the shared board.`,
                status: 'ok',
              }
            : {
                type: 'tool_result',
                tool_use_id: childCall.id,
                content: outcome.error,
                status: 'error',
              }
          return
        }
        const childEffect = tools.effectOf(childCall.name)
        if (
          !allowedToolNames.has(childCall.name) ||
          (childEffect !== 'read' && childEffect !== 'session') ||
          tools.agentProfile(childCall.name) !== null
        ) {
          results[index] = {
            type: 'tool_result',
            tool_use_id: childCall.id,
            content: `Error: tool "${childCall.name}" is not allowed for subagent "${profileId}". Subagents may only use their assigned tools${hasBoard ? ' and "post"' : ''}.`,
            status: 'error',
          }
          return
        }
        const toolOutcome = await tools.run(childCall, {
          sessionId: ctx.sessionId,
          replyId: ctx.replyId,
          signal,
          caller: {
            kind: 'agent',
            profile: profileId,
            runId,
            ...(profile.sandboxed !== undefined ? { sandboxed: profile.sandboxed } : {}),
          },
          ...(childCall.inputJson !== undefined ? { inputJson: childCall.inputJson } : {}),
          citedUrls: new Map(),
          isActive: ctx.isActive,
          onProgress: () => undefined,
          readReplyState: () => undefined,
          writeReplyState: () => undefined,
          declaredToolNames: allowedToolNames,
          declaredTools: childTools,
          alreadyLoadedToolNames: childLoadedToolNames,
          enabledCapabilities: ctx.enabledCapabilities,
        })
        if (toolOutcome.loadedTools) {
          for (const loadedName of toolOutcome.loadedTools) {
            childLoadedToolNames.add(loadedName)
          }
        }
        results[index] = {
          type: 'tool_result',
          tool_use_id: childCall.id,
          content: toolOutcome.content,
          status: toolOutcome.status,
          ...(toolOutcome.sources ? { sources: toolOutcome.sources } : {}),
          ...(toolOutcome.loadedTools && toolOutcome.loadedTools.length > 0
            ? { loadedTools: toolOutcome.loadedTools }
            : {}),
          ...(toolOutcome.payload !== undefined ? { payload: toolOutcome.payload } : {}),
        }
      }

      for (let i = 0; i < childCalls.length; ) {
        if (signal.aborted) {
          break
        }
        const first = childCalls[i]
        const isAllowedRead =
          first.name !== POST_TOOL_NAME &&
          allowedToolNames.has(first.name) &&
          tools.effectOf(first.name) === 'read' &&
          tools.agentProfile(first.name) === null
        if (!isAllowedRead) {
          await executeChildCall(first, i)
          i += 1
          continue
        }
        let end = i + 1
        while (end < childCalls.length) {
          const next = childCalls[end]
          const nextIsAllowedRead =
            next.name !== POST_TOOL_NAME &&
            allowedToolNames.has(next.name) &&
            tools.effectOf(next.name) === 'read' &&
            tools.agentProfile(next.name) === null
          if (!nextIsAllowedRead) {
            break
          }
          end += 1
        }
        let cursor = i
        const segmentEnd = end
        i = end
        const workers = Math.min(maxParallel, segmentEnd - cursor)
        const worker = async () => {
          while (!signal.aborted) {
            const idx = cursor
            if (idx >= segmentEnd) {
              return
            }
            cursor += 1
            await executeChildCall(childCalls[idx], idx)
          }
        }
        await Promise.all(Array.from({ length: workers }, () => worker()))
      }

      for (let idx = 0; idx < childCalls.length; idx += 1) {
        if (!results[idx]) {
          results[idx] = {
            type: 'tool_result',
            tool_use_id: childCalls[idx].id,
            content: 'Aborted.',
            status: 'aborted',
          }
        }
      }
      return results
    }

    const endStateOf = async (outcome: AgentOutcome): Promise<AgentRunState> => {
      switch (outcome.kind) {
        case 'finished':
          try {
            const result = await profile.complete(outcome.output, {
              runId,
              outcome: 'finished',
              toolResults: outcome.evidence,
            })
            return { status: 'finished', result }
          } catch (error) {
            return { status: 'failed', error: { kind: 'protocol', message: messageOf(error) } }
          }
        case 'exhausted': {
          const lastText = lastTextBlock(outcome.transcript.blocks)
          const requestNote =
            outcome.output.kind === 'requestFailed'
              ? `(The request asking this subagent to finish failed: ${outcome.output.error.message || outcome.output.error.kind}.)`
              : null
          const rawOutput =
            outcome.output.kind === 'given'
              ? outcome.output.value
              : effectiveFinishMode === 'text'
                ? lastText
                : { answer: lastText, sources: [] }
          let result: AgentRunResult
          try {
            result = await profile.complete(rawOutput, {
              runId,
              outcome: 'exhausted',
              toolResults: outcome.evidence,
            })
          } catch (error) {
            const readNote = `(Its final output could not be read: ${messageOf(error)}.)`
            result = { content: [lastText, readNote].filter(Boolean).join('\n\n'), sources: [] }
          }
          return {
            status: 'exhausted',
            limit: outcome.limit,
            result: requestNote
              ? { ...result, content: `${result.content}\n\n${requestNote}` }
              : result,
          }
        }
        case 'failed':
          return {
            status: 'failed',
            error: { kind: outcome.error.kind, message: outcome.error.message },
          }
        case 'stopped':
          return { status: 'stopped', reason: stopReasonOf(childController.signal) }
      }
    }

    const promise = (async () => {
      try {
        const outcome = await runAgent({
          provider: options.provider,
          signal: childController.signal,
          request: {
            model: childModel,
            system,
            thinking: effectiveThinking,
            tools: childTools,
            messages: initialMessages,
          },
          finishMode: effectiveFinishMode,
          ...(finishTool ? { finishTool: finishTool.name } : {}),
          deferredTools: childHasDeferred,
          declaredToolNames: allowedToolNames,
          ...(childHasDeferred ? { freeToolNames: new Set([TOOL_SEARCH_TOOL_NAME]) } : {}),
          limits: effectiveLimits,
          ...(options.retry ? { retry: options.retry } : {}),
          runCalls: runChildCalls,
          inbox: () => (hasBoard ? formatBoardDigest(board.drainForAgent(runId), labelOf) : null),
          onUpdate: (t, round) => {
            entry.run = {
              ...entry.run,
              state: { status: 'running', round: Math.max(1, round) },
              blocks: t.blocks,
              usage: t.usage ?? entry.run.usage,
            }
            sync(false)
          },
          onStep: (t, round) => {
            entry.run = {
              ...entry.run,
              state: { status: 'running', round: Math.max(1, round) },
              blocks: t.blocks,
              usage: t.usage ?? entry.run.usage,
            }
            sync(true)
          },
        })

        entry.run = {
          ...entry.run,
          endedAt: Date.now(),
          state: await endStateOf(outcome),
          blocks: trimChildBlocks(outcome.transcript.blocks, params.childToolResultDisplayChars),
          usage: outcome.transcript.usage ?? entry.run.usage,
        }
      } catch (error) {
        entry.run = {
          ...entry.run,
          endedAt: Date.now(),
          state: { status: 'failed', error: { kind: 'protocol', message: messageOf(error) } },
        }
      }
      undeliveredQueue.push(runId)
      sync(true)
      wakeWaiters()
    })()
    entry.live = { controller: childController, promise }

    const descriptor = inputTitle ? `${inputTitle} (${profileId})` : profileId
    return {
      content: `Started subagent "${runId}" (${descriptor}). Call \`wait\` to collect its result or board updates.`,
      status: 'ok',
      payload: {
        kind: 'spawn',
        runId,
        profile: profileId,
        ...(inputTitle ? { title: inputTitle } : {}),
      },
    }
  }

  const postFromLead = (input: unknown): ToolRunResult => {
    const known = new Set(runs.keys())
    const outcome = board.postFromLead(input, activeRunIds(), known)
    if (!outcome.ok) {
      return { content: outcome.error, status: 'error' }
    }
    const target =
      outcome.post.kind === 'direction'
        ? outcome.post.to.kind === 'all'
          ? 'all running subagents'
          : outcome.post.to.runId
        : 'board'
    return {
      content: `Posted direction to ${target}.`,
      status: 'ok',
      payload: { kind: 'post', post: outcome.post },
    }
  }

  const stopOne = async (runId: string, reason: 'user' | 'lead'): Promise<boolean> => {
    const entry = runs.get(runId)
    if (!entry || entry.run.state.status !== 'running' || !entry.live) {
      return false
    }
    entry.live.controller.abort(reason)
    await Promise.allSettled([entry.live.promise])
    return true
  }

  const stopFromLead = async (input: unknown): Promise<ToolRunResult> => {
    const runId = isRecord(input) ? trimString(input.run_id) || trimString(input.runId) : ''
    if (!runId) {
      return { content: 'Invalid stop_subagent input: "run_id" is required.', status: 'error' }
    }
    const entry = runs.get(runId)
    if (!entry) {
      return { content: `Cannot stop subagent: unknown runId "${runId}".`, status: 'error' }
    }
    if (entry.run.state.status !== 'running') {
      return {
        content: `Subagent "${runId}" has already ended (status: ${entry.run.state.status}).`,
        status: 'error',
      }
    }
    await stopOne(runId, 'lead')
    const remaining = runningCount()
    const current = runs.get(runId)?.run
    const settledStatus = current?.state.status
    if (settledStatus !== 'stopped') {
      return {
        content: `Subagent "${runId}" (${current?.title ?? current?.profile ?? entry.run.profile}) already ended (${settledStatus ?? 'unknown'}) before stop took effect. Call \`wait\` to collect its result. ${remaining} subagent(s) still running.`,
        status: 'ok',
        payload: { kind: 'stop', runId, alreadySettled: true, settledStatus },
      }
    }
    // Mark as reported only when actually stopped so a concurrently finished result is never dropped.
    entry.reportedToLead = true
    const idx = undeliveredQueue.indexOf(runId)
    if (idx >= 0) {
      undeliveredQueue.splice(idx, 1)
    }
    return {
      content: `Stopped subagent "${runId}" (${entry.run.title ?? entry.run.profile}). ${remaining} subagent(s) still running.`,
      status: 'ok',
      payload: { kind: 'stop', runId },
    }
  }

  const wait = async (
    input: unknown,
    ctx: ToolRunContext,
    waitOptions?: { readonly defaultTimeoutS?: number }
  ): Promise<ToolRunResult> => {
    const record = isRecord(input) ? input : {}
    const until: 'any' | 'all' = record.until === 'all' ? 'all' : 'any'
    const rawTimeout =
      typeof record.timeout_s === 'number' &&
      Number.isFinite(record.timeout_s) &&
      record.timeout_s > 0
        ? record.timeout_s
        : (waitOptions?.defaultTimeoutS ?? params.waitDefaultTimeoutS)
    const timeoutMs = Math.max(1, Math.round(rawTimeout * 1000))

    const shouldWakeNow = () => {
      if (ctx.signal.aborted) {
        return true
      }
      if (until === 'all') {
        return runningCount() === 0
      }
      return undeliveredQueue.length > 0 || board.hasUnseenQuestionForLead() || runningCount() === 0
    }

    let timedOut = false
    if (!shouldWakeNow()) {
      await new Promise<void>((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = () => {
          if (settled) {
            return
          }
          settled = true
          if (timer !== undefined) {
            clearTimeout(timer)
          }
          ctx.signal.removeEventListener('abort', onAbort)
          waiters = waiters.filter((w) => w !== check)
          resolve()
        }
        const onAbort = () => done()
        const check = () => {
          if (shouldWakeNow()) {
            done()
          } else {
            waiters.push(check)
          }
        }
        timer = setTimeout(() => {
          timedOut = true
          done()
        }, timeoutMs)
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        waiters.push(check)
      })
    }

    if (ctx.signal.aborted) {
      return { content: 'Aborted.', status: 'aborted' }
    }

    const sections: string[] = []
    const unseenPosts = board.drainForLead()
    const boardText = formatBoardDigest(unseenPosts, labelOf)
    if (boardText) {
      sections.push(boardText)
    }

    let citedUrls = new Map(ctx.citedUrls)
    const collectedSources: CitedSourceMeta[] = []
    const deliveredIds = undeliveredQueue.splice(0, undeliveredQueue.length)

    for (const runId of deliveredIds) {
      const entry = runs.get(runId)
      if (!entry || entry.reportedToLead) {
        continue
      }
      entry.reportedToLead = true
      const label = entry.run.title ? `${entry.run.title}, ${entry.run.profile}` : entry.run.profile
      const heading = `### Subagent ${runId} (${label}):`
      const { state } = entry.run
      switch (state.status) {
        case 'finished':
        case 'exhausted': {
          const numbered = assignChildCitations(
            state.result.content,
            state.result.sources,
            citedUrls
          )
          citedUrls = numbered.citedUrls
          collectedSources.push(...numbered.sources)
          const statusLabel =
            state.status === 'finished'
              ? 'finished'
              : state.limit === 'noFinishCall'
                ? 'exhausted (ended without calling its finish tool)'
                : `exhausted (${state.limit} limit)`
          sections.push(`${heading} ${statusLabel}\n${numbered.content}`)
          break
        }
        case 'failed':
          sections.push(
            `${heading} failed (${state.error.kind})\n${state.error.message || 'Subagent request failed.'}`
          )
          break
        case 'stopped':
          sections.push(
            `${heading} stopped (${state.reason})\nSubagent stopped before finishing (reason: ${state.reason}).`
          )
          break
        case 'running':
          throw new Error(`Subagent ${runId} was queued for delivery while still running.`)
      }
    }

    const stillRunning = runningCount()
    if (timedOut && sections.length === 0) {
      sections.push(
        `Wait timed out after ${rawTimeout}s. ${stillRunning} subagent(s) still running.`
      )
    } else if (sections.length === 0) {
      sections.push(
        stillRunning === 0
          ? 'No subagents are running.'
          : `${stillRunning} subagent(s) still running.`
      )
    } else if (stillRunning > 0) {
      sections.push(`${stillRunning} subagent(s) still running.`)
    }

    return {
      content: sections.join('\n\n'),
      status: ctx.signal.aborted ? 'aborted' : 'ok',
      ...(collectedSources.length > 0 ? { sources: collectedSources } : {}),
      payload: { kind: 'wait', deliveredIds, until },
    }
  }

  const stopAll = async (reason: StopReason) => {
    const pending: Promise<void>[] = []
    for (const entry of runs.values()) {
      if (entry.run.state.status === 'running' && entry.live) {
        entry.live.controller.abort(reason)
        pending.push(entry.live.promise)
      }
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  return {
    snapshot,
    hasRunning: () => runningCount() > 0,
    runningCount,
    spawn,
    postFromLead,
    stopFromLead,
    stopOne,
    wait,
    stopAll,
  }
}
