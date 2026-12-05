import {
  ApiError,
  applyEvent,
  type AssistantBlockParam,
  type ClientTool,
  type CreateMessageRequest,
  type MessageParam,
  type ModelId,
  type ModelProvider,
  type ToolResultBlockParam,
  type ToolResultContentBlockParam,
  type Transcript,
} from '@simple-syrup/lib-agent'
import type { AgentToolResultEvidence } from '@simple-syrup/lib-tools'
import type { ChildBlock, ChildToolResultBlock, ChildToolUseBlock } from '../../kernel/index.js'

export type RunAgentInput = {
  readonly provider: ModelProvider
  readonly signal: AbortSignal
  readonly request: {
    readonly model: ModelId
    readonly system: string
    readonly thinking: boolean
    readonly tools: ClientTool[]
    readonly messages: MessageParam[]
  }
  readonly finishMode?: 'tool' | 'text'
  readonly finishTool?: string
  readonly deferredTools?: boolean
  readonly declaredToolNames?: ReadonlySet<string>
  /** Discovery tools (e.g. `tool_search`) exempt from `maxToolCalls` up to a small safety cap. */
  readonly freeToolNames?: ReadonlySet<string>
  readonly limits: { readonly maxRounds: number; readonly maxToolCalls: number }
  readonly runCalls: (
    calls: ChildToolUseBlock[],
    signal: AbortSignal
  ) => Promise<ChildToolResultBlock[]>
  readonly inbox: () => string | null
  readonly onStep: (t: Transcript<ChildBlock>, round: number) => void
  readonly onUpdate: (t: Transcript<ChildBlock>, round: number) => void
  readonly retry?: {
    readonly limit: number
    readonly wait: (attempt: number, signal: AbortSignal) => Promise<void>
  }
}

export type FinishOutput =
  | { readonly kind: 'given'; readonly value: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'requestFailed'; readonly error: ApiError }

export type ExhaustedLimit = 'rounds' | 'toolCalls' | 'noFinishCall'

export type AgentOutcome =
  | {
      readonly kind: 'finished'
      readonly output: unknown
      readonly transcript: Transcript<ChildBlock>
      readonly evidence: readonly AgentToolResultEvidence[]
    }
  | {
      readonly kind: 'exhausted'
      readonly limit: ExhaustedLimit
      readonly output: FinishOutput
      readonly transcript: Transcript<ChildBlock>
      readonly evidence: readonly AgentToolResultEvidence[]
    }
  | {
      readonly kind: 'failed'
      readonly error: ApiError
      readonly transcript: Transcript<ChildBlock>
      readonly evidence: readonly AgentToolResultEvidence[]
    }
  | {
      readonly kind: 'stopped'
      readonly transcript: Transcript<ChildBlock>
      readonly evidence: readonly AgentToolResultEvidence[]
    }

const toAssistantParam = (blocks: readonly ChildBlock[]): AssistantBlockParam[] => {
  const out: AssistantBlockParam[] = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      if (block.thinking.trim() || block.signature) {
        out.push({
          type: 'thinking',
          thinking: block.thinking,
          ...(block.signature !== undefined ? { signature: block.signature } : {}),
        })
      }
    } else if (block.type === 'text') {
      if (block.text) {
        out.push({ type: 'text', text: block.text })
      }
    } else if (block.type === 'tool_use') {
      out.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input })
    }
  }
  return out
}

const lastTextOfBlocks = (blocks: readonly ChildBlock[]): string => {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block?.type === 'text' && block.text.trim()) {
      return block.text.trim()
    }
  }
  return ''
}

const appendInboxToMessages = (messages: MessageParam[], note: string | null): MessageParam[] => {
  if (!note) {
    return messages
  }
  const last = messages.at(-1)
  if (!last || last.role !== 'user') {
    return [...messages, { role: 'user', content: note }]
  }
  const next = [...messages]
  if (typeof last.content === 'string') {
    next[next.length - 1] = { role: 'user', content: `${last.content}\n\n${note}` }
    return next
  }
  const parts = [...last.content]
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]
    if (part?.type === 'tool_result') {
      const nextContent: ToolResultBlockParam['content'] = Array.isArray(part.content)
        ? [...part.content, { type: 'text', text: note }]
        : `${part.content}\n\n${note}`
      parts[i] = { ...part, content: nextContent }
      next[next.length - 1] = { role: 'user', content: parts }
      return next
    }
  }
  parts.push({ type: 'text', text: note })
  next[next.length - 1] = { role: 'user', content: parts }
  return next
}

const MAX_FREE_TOOL_CALLS = 4

const hasMalformedToolInput = (call: ChildToolUseBlock): boolean =>
  typeof call.inputJson === 'string' && call.inputJson.trim().length > 0

const malformedChildToolError = (name: string, truncatedByMaxTokens: boolean): string =>
  truncatedByMaxTokens
    ? `Tool call "${name}" was truncated at the output token limit before its JSON arguments finished, so it was not executed. Retry with a smaller payload or more concise output.`
    : `Tool call "${name}" had malformed or incomplete JSON arguments and could not be parsed, so it was not executed. Retry with valid JSON arguments.`

const toChildToolResultContent = (
  res: ChildToolResultBlock,
  deferredTools: boolean,
  declaredToolNames?: ReadonlySet<string>
): ToolResultBlockParam['content'] => {
  if (!deferredTools || !res.loadedTools?.length) {
    return res.content
  }
  const refs: ToolResultContentBlockParam[] = []
  const seen = new Set<string>()
  for (const name of res.loadedTools) {
    if (seen.has(name)) {
      continue
    }
    if (declaredToolNames && !declaredToolNames.has(name)) {
      continue
    }
    seen.add(name)
    refs.push({ type: 'tool_reference', tool_name: name })
  }
  if (refs.length === 0) {
    return res.content
  }
  if (res.content) {
    refs.push({ type: 'text', text: res.content })
  }
  return refs
}

export const runAgent = async (input: RunAgentInput): Promise<AgentOutcome> => {
  const finishMode: 'tool' | 'text' = input.finishMode ?? 'tool'
  const finishTool = input.finishTool
  const deferredTools = Boolean(input.deferredTools)
  let transcript: Transcript<ChildBlock> = { blocks: [] }
  let messages: MessageParam[] = [...input.request.messages]
  const evidence: AgentToolResultEvidence[] = []
  let toolCallsUsed = 0
  let freeToolCallsUsed = 0
  let currentRound = 0
  let networkRetries = 0

  const streamOneRound = async (
    roundMessages: MessageParam[],
    options?: {
      readonly toolChoice?: CreateMessageRequest['tool_choice']
      readonly toolsOverride?: ClientTool[]
    }
  ): Promise<
    | { ok: true; roundBlocks: ChildBlock[] }
    | { ok: false; outcome: Extract<AgentOutcome, { kind: 'stopped' | 'failed' }> }
  > => {
    const startIdx = transcript.blocks.length
    const before = transcript
    const body: CreateMessageRequest = {
      model: input.request.model,
      system: input.request.system,
      messages: roundMessages,
      thinking: { type: input.request.thinking ? 'enabled' : 'disabled' },
      tools: options?.toolsOverride ?? input.request.tools,
      ...(options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
    }
    for (;;) {
      if (input.signal.aborted) {
        return { ok: false, outcome: { kind: 'stopped', transcript, evidence } }
      }
      let receivedContent = false
      let receivedStopReason = false
      try {
        for await (const event of input.provider.streamMessage(body, input.signal)) {
          receivedContent ||= event.type === 'content_block_start'
          receivedStopReason ||= event.type === 'message_delta' && Boolean(event.delta.stop_reason)
          transcript = applyEvent(transcript, event, Date.now())
          input.onUpdate(transcript, currentRound)
        }
      } catch (error) {
        if (input.signal.aborted) {
          return { ok: false, outcome: { kind: 'stopped', transcript, evidence } }
        }
        const apiError =
          error instanceof ApiError
            ? error
            : new ApiError('protocol', error instanceof Error ? error.message : String(error))
        if (apiError.kind === 'interrupted' && receivedStopReason) {
          return { ok: true, roundBlocks: transcript.blocks.slice(startIdx) }
        }
        if (
          apiError.kind === 'network' &&
          !receivedContent &&
          input.retry &&
          networkRetries < input.retry.limit
        ) {
          await input.retry.wait(networkRetries, input.signal)
          networkRetries += 1
          transcript = before
          continue
        }
        return { ok: false, outcome: { kind: 'failed', error: apiError, transcript, evidence } }
      }
      return { ok: true, roundBlocks: transcript.blocks.slice(startIdx) }
    }
  }

  const runForcedFinish = async (
    reason: string,
    mode: { kind: 'exhausted'; limit: 'rounds' | 'toolCalls' } | { kind: 'noFinishCall' }
  ): Promise<AgentOutcome> => {
    if (input.signal.aborted) {
      return { kind: 'stopped', transcript, evidence }
    }
    currentRound += 1
    const inboxNote = input.inbox()
    const nudge = inboxNote ? `${reason}\n\n${inboxNote}` : reason
    const last = messages.at(-1)
    const finishMessages: MessageParam[] =
      last?.role === 'user'
        ? appendInboxToMessages(messages, nudge)
        : [...messages, { role: 'user', content: nudge }]

    const limit: ExhaustedLimit = mode.kind === 'exhausted' ? mode.limit : 'noFinishCall'

    if (finishMode === 'text' || !finishTool) {
      const round = await streamOneRound(finishMessages, { toolsOverride: [] })
      if (!round.ok) {
        if (round.outcome.kind === 'stopped') {
          return round.outcome
        }
        input.onStep(transcript, currentRound)
        return {
          kind: 'exhausted',
          limit,
          output: { kind: 'requestFailed', error: round.outcome.error },
          transcript,
          evidence,
        }
      }
      input.onStep(transcript, currentRound)
      const text = lastTextOfBlocks(round.roundBlocks)
      return {
        kind: 'exhausted',
        limit,
        output: text ? { kind: 'given', value: text } : { kind: 'missing' },
        transcript,
        evidence,
      }
    }

    const toolChoice: CreateMessageRequest['tool_choice'] = input.request.thinking
      ? undefined
      : { type: 'tool', name: finishTool }
    const round = await streamOneRound(finishMessages, { toolChoice })
    if (!round.ok) {
      if (round.outcome.kind === 'stopped') {
        return round.outcome
      }
      input.onStep(transcript, currentRound)
      return {
        kind: 'exhausted',
        limit,
        output: { kind: 'requestFailed', error: round.outcome.error },
        transcript,
        evidence,
      }
    }

    const finishCall = round.roundBlocks.find(
      (b): b is ChildToolUseBlock =>
        b.type === 'tool_use' && b.name === finishTool && !hasMalformedToolInput(b)
    )
    if (finishCall) {
      transcript = {
        ...transcript,
        blocks: [
          ...transcript.blocks,
          {
            type: 'tool_result',
            tool_use_id: finishCall.id,
            content: 'Finished.',
            status: 'ok',
          },
        ],
      }
      input.onStep(transcript, currentRound)
      if (mode.kind === 'noFinishCall') {
        return { kind: 'finished', output: finishCall.input, transcript, evidence }
      }
      return {
        kind: 'exhausted',
        limit: mode.limit,
        output: { kind: 'given', value: finishCall.input },
        transcript,
        evidence,
      }
    }

    input.onStep(transcript, currentRound)
    return { kind: 'exhausted', limit, output: { kind: 'missing' }, transcript, evidence }
  }

  const maxRounds = Math.max(1, input.limits.maxRounds)
  const maxToolCalls = Math.max(0, input.limits.maxToolCalls)

  for (let roundNum = 1; roundNum <= maxRounds; roundNum += 1) {
    if (input.signal.aborted) {
      return { kind: 'stopped', transcript, evidence }
    }
    currentRound = roundNum
    messages = appendInboxToMessages(messages, input.inbox())

    const round = await streamOneRound(messages)
    if (!round.ok) {
      return round.outcome
    }

    const calls = round.roundBlocks.filter((b): b is ChildToolUseBlock => b.type === 'tool_use')
    const truncatedByMaxTokens = transcript.stopReason === 'max_tokens'
    const finishCall =
      finishMode === 'tool' && finishTool
        ? calls.find((call) => call.name === finishTool && !hasMalformedToolInput(call))
        : undefined
    if (finishCall) {
      transcript = {
        ...transcript,
        blocks: [
          ...transcript.blocks,
          {
            type: 'tool_result',
            tool_use_id: finishCall.id,
            content: 'Finished.',
            status: 'ok',
          },
        ],
      }
      input.onStep(transcript, currentRound)
      return { kind: 'finished', output: finishCall.input, transcript, evidence }
    }

    const assistantBlocks = toAssistantParam(round.roundBlocks)
    if (assistantBlocks.length > 0) {
      messages = [...messages, { role: 'assistant', content: assistantBlocks }]
    }

    if (calls.length === 0) {
      input.onStep(transcript, currentRound)
      if (finishMode === 'text' || !finishTool) {
        return {
          kind: 'finished',
          output: lastTextOfBlocks(round.roundBlocks),
          transcript,
          evidence,
        }
      }
      return runForcedFinish(
        `You ended your turn without calling \`${finishTool}\`. Call \`${finishTool}\` now with your findings.`,
        { kind: 'noFinishCall' }
      )
    }

    const toRunEntries: { readonly index: number; readonly call: ChildToolUseBlock }[] = []
    const malformedEntries: { readonly index: number; readonly call: ChildToolUseBlock }[] = []
    const overflowEntries: { readonly index: number; readonly call: ChildToolUseBlock }[] = []
    for (let idx = 0; idx < calls.length; idx += 1) {
      const call = calls[idx]
      if (hasMalformedToolInput(call)) {
        malformedEntries.push({ index: idx, call })
      } else if (input.freeToolNames?.has(call.name) && freeToolCallsUsed < MAX_FREE_TOOL_CALLS) {
        freeToolCallsUsed += 1
        toRunEntries.push({ index: idx, call })
      } else if (toolCallsUsed < maxToolCalls) {
        toolCallsUsed += 1
        toRunEntries.push({ index: idx, call })
      } else {
        overflowEntries.push({ index: idx, call })
      }
    }

    const toRun = toRunEntries.map((entry) => entry.call)
    const ranResults = toRun.length > 0 ? await input.runCalls(toRun, input.signal) : []
    if (input.signal.aborted) {
      return { kind: 'stopped', transcript, evidence }
    }

    for (let idx = 0; idx < toRun.length; idx += 1) {
      const call = toRun[idx]
      const res = ranResults[idx]
      if (call && res && res.status !== 'running') {
        evidence.push({
          toolName: call.name,
          input: call.input,
          content: res.content,
          status: res.status,
          ...(res.sources ? { sources: res.sources } : {}),
          ...(res.payload !== undefined ? { payload: res.payload } : {}),
        })
      }
    }

    const overflowMessage =
      finishMode === 'tool' && finishTool
        ? `Tool call budget reached (${maxToolCalls} tool calls). Call \`${finishTool}\` now with what you have.`
        : `Tool call budget reached (${maxToolCalls} tool calls). Write your final answer now with what you have.`

    const orderedResults: ChildToolResultBlock[] = new Array(calls.length)
    for (let idx = 0; idx < toRunEntries.length; idx += 1) {
      const entry = toRunEntries[idx]
      const res = ranResults[idx]
      if (entry && res) {
        orderedResults[entry.index] = res
      }
    }
    for (const entry of malformedEntries) {
      orderedResults[entry.index] = {
        type: 'tool_result',
        tool_use_id: entry.call.id,
        content: malformedChildToolError(entry.call.name, truncatedByMaxTokens),
        status: 'error',
      }
    }
    for (const entry of overflowEntries) {
      orderedResults[entry.index] = {
        type: 'tool_result',
        tool_use_id: entry.call.id,
        content: overflowMessage,
        status: 'error',
      }
    }
    const allResults = orderedResults.filter(
      (item): item is ChildToolResultBlock => item !== undefined
    )
    transcript = { ...transcript, blocks: [...transcript.blocks, ...allResults] }

    const toolResultParams: ToolResultBlockParam[] = allResults.map((res) => ({
      type: 'tool_result',
      tool_use_id: res.tool_use_id,
      content: toChildToolResultContent(res, deferredTools, input.declaredToolNames),
    }))
    messages = [...messages, { role: 'user', content: toolResultParams }]
    input.onStep(transcript, currentRound)

    if (toolCallsUsed >= maxToolCalls) {
      const prompt =
        finishMode === 'tool' && finishTool
          ? `You have reached your budget of ${maxToolCalls} tool calls. Call \`${finishTool}\` now with what you have.`
          : `You have reached your budget of ${maxToolCalls} tool calls. Write your final answer now with what you have.`
      return runForcedFinish(prompt, { kind: 'exhausted', limit: 'toolCalls' })
    }
    if (roundNum >= maxRounds) {
      const prompt =
        finishMode === 'tool' && finishTool
          ? `You have reached your limit of ${maxRounds} rounds. Call \`${finishTool}\` now with what you have.`
          : `You have reached your limit of ${maxRounds} rounds. Write your final answer now with what you have.`
      return runForcedFinish(prompt, { kind: 'exhausted', limit: 'rounds' })
    }
  }

  return {
    kind: 'exhausted',
    limit: 'rounds',
    output: { kind: 'missing' },
    transcript,
    evidence,
  }
}
