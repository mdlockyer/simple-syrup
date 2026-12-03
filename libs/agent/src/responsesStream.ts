import { ApiError } from './client.js'
import { encodeResponsesReasoningSignature } from './reasoningEffort.js'
import type { MessageStreamEvent, StopReason } from './types.js'

type ResponsesSummaryPart = {
  readonly type?: string
  readonly text?: string
}

type ResponsesMessageContentPart = {
  readonly type?: string
  readonly text?: string
  readonly refusal?: string
}

export type ResponsesOutputItem = {
  readonly id?: string
  readonly type?: string
  readonly role?: string
  readonly call_id?: string
  readonly name?: string
  readonly arguments?: string
  readonly summary?: readonly ResponsesSummaryPart[]
  readonly encrypted_content?: string | null
  readonly content?: readonly ResponsesMessageContentPart[]
}

type ResponsesUsage = {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly input_tokens_details?: {
    readonly cached_tokens?: number
  }
}

type ResponsesErrorPayload = {
  readonly code?: string | null
  readonly message?: string
}

type ResponsesObject = {
  readonly id?: string
  readonly model?: string
  readonly status?: string
  readonly output?: readonly ResponsesOutputItem[]
  readonly usage?: ResponsesUsage | null
  readonly incomplete_details?: {
    readonly reason?: string | null
  } | null
  readonly error?: ResponsesErrorPayload | null
}

export type ResponsesStreamPayload = {
  readonly type?: string
  readonly response?: ResponsesObject
  readonly output_index?: number
  readonly content_index?: number
  readonly summary_index?: number
  readonly item_id?: string
  readonly item?: ResponsesOutputItem
  readonly delta?: string
  readonly text?: string
  readonly refusal?: string
  readonly name?: string
  readonly arguments?: string
  readonly code?: string | null
  readonly message?: string
  readonly error?: string | ResponsesErrorPayload | null
}

type ReasoningSlot = {
  blockIdx: number | null
  readonly sawSummaryDeltaByIndex: Set<number>
  lastSummaryIndex: number | null
  sawAnyText: boolean
  sawRawDelta: boolean
  sawSignature: boolean
}

type MessageSlot = {
  blockIdx: number | null
  readonly sawTextDeltaByIndex: Set<number>
  readonly sawRefusalDeltaByIndex: Set<number>
  sawAnyContent: boolean
}

type ToolSlot = {
  blockIdx: number | null
  readonly slotIndex: number
  itemId?: string
  outputIdx?: number
  callId?: string
  name: string
  pendingArgs: string[]
  sawArgDelta: boolean
}

type TerminalState =
  | { readonly kind: 'completed' }
  | { readonly kind: 'incomplete'; readonly reason?: string | null }

const mapFailedErrorStatus = (code: string | null | undefined): number | undefined => {
  if (code === 'rate_limit_exceeded') {
    return 429
  }
  if (code === 'server_error') {
    return 503
  }
  if (code === 'insufficient_quota') {
    return 402
  }
  return undefined
}

const buildStreamApiError = (
  message: string | undefined,
  code: string | null | undefined
): ApiError => {
  const baseMessage = message?.trim() || code?.trim() || 'Responses stream failed.'
  const withCode =
    code && !baseMessage.toLowerCase().includes(code.toLowerCase())
      ? `${baseMessage} (${code})`
      : baseMessage
  return new ApiError('stream', withCode, mapFailedErrorStatus(code))
}

export type ResponsesStreamTranslator = {
  readonly pushEvent: (
    eventName: string | undefined,
    payload: ResponsesStreamPayload
  ) => MessageStreamEvent[]
  readonly finish: () => MessageStreamEvent[]
}

/**
 * Pure per-stream translator from OpenAI Responses API SSE payloads to canonical
 * `MessageStreamEvent`s. Keeps `item.id` (`fc_...`) distinct from `call_id` (`call_...`),
 * stitches multi-part reasoning summaries with blank lines, captures `encrypted_content` into
 * tagged `oai-rs:` thinking signatures, maps `response.incomplete` / `response.failed` accurately,
 * and throws `ApiError('interrupted')` on truncated streams.
 */
export const createResponsesStreamTranslator = (
  fallbackModel: string
): ResponsesStreamTranslator => {
  let started = false
  let terminal: TerminalState | null = null
  let nextBlockIndex = 0
  const openBlockIndices = new Set<number>()
  let activeThinkingIdx: number | null = null
  let activeTextIdx: number | null = null

  const reasoningByItemId = new Map<string, ReasoningSlot>()
  const reasoningByOutputIdx = new Map<number, ReasoningSlot>()
  const messageByItemId = new Map<string, MessageSlot>()
  const messageByOutputIdx = new Map<number, MessageSlot>()
  const toolSlots: ToolSlot[] = []
  const toolByItemId = new Map<string, ToolSlot>()
  const toolByOutputIdx = new Map<number, ToolSlot>()
  const toolByCallId = new Map<string, ToolSlot>()
  const finalizedItemIds = new Set<string>()
  const finalizedOutputIndices = new Set<number>()

  let sawNormalText = false
  let sawRefusal = false
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let sawUsage = false

  const ensureMessageStart = (out: MessageStreamEvent[], id?: string, model?: string): void => {
    if (started) {
      return
    }
    started = true
    out.push({
      type: 'message_start',
      message: {
        id: id || `resp-${Date.now()}`,
        model: model || fallbackModel,
      },
    })
  }

  const closeBlock = (out: MessageStreamEvent[], index: number): void => {
    if (!openBlockIndices.has(index)) {
      return
    }
    openBlockIndices.delete(index)
    if (activeThinkingIdx === index) {
      activeThinkingIdx = null
    }
    if (activeTextIdx === index) {
      activeTextIdx = null
    }
    out.push({ type: 'content_block_stop', index })
  }

  const recordUsage = (usage: ResponsesUsage | null | undefined): void => {
    if (!usage) {
      return
    }
    sawUsage = true
    if (typeof usage.input_tokens === 'number') {
      inputTokens = usage.input_tokens
    }
    if (typeof usage.output_tokens === 'number') {
      outputTokens = usage.output_tokens
    }
    if (typeof usage.input_tokens_details?.cached_tokens === 'number') {
      cachedTokens = usage.input_tokens_details.cached_tokens
    }
  }

  const getOrCreateReasoningSlot = (itemId?: string, outputIdx?: number): ReasoningSlot => {
    const existing =
      (itemId ? reasoningByItemId.get(itemId) : undefined) ??
      (outputIdx !== undefined ? reasoningByOutputIdx.get(outputIdx) : undefined)
    if (existing) {
      if (itemId) {
        reasoningByItemId.set(itemId, existing)
      }
      if (outputIdx !== undefined) {
        reasoningByOutputIdx.set(outputIdx, existing)
      }
      return existing
    }
    const created: ReasoningSlot = {
      blockIdx: null,
      sawSummaryDeltaByIndex: new Set<number>(),
      lastSummaryIndex: null,
      sawAnyText: false,
      sawRawDelta: false,
      sawSignature: false,
    }
    if (itemId) {
      reasoningByItemId.set(itemId, created)
    }
    if (outputIdx !== undefined) {
      reasoningByOutputIdx.set(outputIdx, created)
    }
    return created
  }

  const openReasoningBlock = (out: MessageStreamEvent[], slot: ReasoningSlot): number => {
    if (slot.blockIdx !== null) {
      return slot.blockIdx
    }
    if (activeTextIdx !== null) {
      closeBlock(out, activeTextIdx)
    }
    slot.blockIdx = nextBlockIndex++
    openBlockIndices.add(slot.blockIdx)
    activeThinkingIdx = slot.blockIdx
    out.push({
      type: 'content_block_start',
      index: slot.blockIdx,
      content_block: { type: 'thinking', thinking: '' },
    })
    return slot.blockIdx
  }

  const emitReasoningSummaryChunk = (
    out: MessageStreamEvent[],
    slot: ReasoningSlot,
    summaryIndex: number,
    text: string
  ): void => {
    if (!text) {
      return
    }
    const idx = openReasoningBlock(out, slot)
    const needsSeparator =
      slot.sawAnyText && slot.lastSummaryIndex !== null && slot.lastSummaryIndex !== summaryIndex
    const chunk = needsSeparator ? `\n\n${text}` : text
    slot.sawAnyText = true
    slot.lastSummaryIndex = summaryIndex
    out.push({
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'thinking_delta', thinking: chunk },
    })
  }

  const getOrCreateMessageSlot = (itemId?: string, outputIdx?: number): MessageSlot => {
    const existing =
      (itemId ? messageByItemId.get(itemId) : undefined) ??
      (outputIdx !== undefined ? messageByOutputIdx.get(outputIdx) : undefined)
    if (existing) {
      if (itemId) {
        messageByItemId.set(itemId, existing)
      }
      if (outputIdx !== undefined) {
        messageByOutputIdx.set(outputIdx, existing)
      }
      return existing
    }
    const created: MessageSlot = {
      blockIdx: null,
      sawTextDeltaByIndex: new Set<number>(),
      sawRefusalDeltaByIndex: new Set<number>(),
      sawAnyContent: false,
    }
    if (itemId) {
      messageByItemId.set(itemId, created)
    }
    if (outputIdx !== undefined) {
      messageByOutputIdx.set(outputIdx, created)
    }
    return created
  }

  const openMessageBlock = (out: MessageStreamEvent[], slot: MessageSlot): number => {
    if (slot.blockIdx !== null) {
      return slot.blockIdx
    }
    if (activeThinkingIdx !== null) {
      closeBlock(out, activeThinkingIdx)
    }
    slot.blockIdx = nextBlockIndex++
    openBlockIndices.add(slot.blockIdx)
    activeTextIdx = slot.blockIdx
    out.push({
      type: 'content_block_start',
      index: slot.blockIdx,
      content_block: { type: 'text', text: '' },
    })
    return slot.blockIdx
  }

  const getOrCreateToolSlot = (params: {
    readonly itemId?: string
    readonly outputIdx?: number
    readonly callId?: string
    readonly name?: string
  }): ToolSlot => {
    const existing =
      (params.itemId ? toolByItemId.get(params.itemId) : undefined) ??
      (params.callId ? toolByCallId.get(params.callId) : undefined) ??
      (params.outputIdx !== undefined ? toolByOutputIdx.get(params.outputIdx) : undefined)

    if (existing) {
      if (params.itemId) {
        existing.itemId = params.itemId
        toolByItemId.set(params.itemId, existing)
      }
      if (params.callId && existing.blockIdx === null) {
        existing.callId = params.callId
        toolByCallId.set(params.callId, existing)
      }
      if (params.outputIdx !== undefined) {
        existing.outputIdx = params.outputIdx
        toolByOutputIdx.set(params.outputIdx, existing)
      }
      if (!existing.name && params.name) {
        existing.name = params.name
      }
      return existing
    }

    const created: ToolSlot = {
      blockIdx: null,
      slotIndex: toolSlots.length,
      ...(params.itemId ? { itemId: params.itemId } : {}),
      ...(params.outputIdx !== undefined ? { outputIdx: params.outputIdx } : {}),
      ...(params.callId ? { callId: params.callId } : {}),
      name: params.name ?? '',
      pendingArgs: [],
      sawArgDelta: false,
    }
    toolSlots.push(created)
    if (params.itemId) {
      toolByItemId.set(params.itemId, created)
    }
    if (params.callId) {
      toolByCallId.set(params.callId, created)
    }
    if (params.outputIdx !== undefined) {
      toolByOutputIdx.set(params.outputIdx, created)
    }
    return created
  }

  const resolveToolSlotId = (slot: ToolSlot): string =>
    slot.callId || slot.itemId || `call_${slot.outputIdx ?? slot.slotIndex}_${slot.slotIndex}`

  const openToolSlot = (out: MessageStreamEvent[], slot: ToolSlot): void => {
    if (slot.blockIdx !== null) {
      return
    }
    if (activeThinkingIdx !== null) {
      closeBlock(out, activeThinkingIdx)
    }
    if (activeTextIdx !== null) {
      closeBlock(out, activeTextIdx)
    }
    slot.blockIdx = nextBlockIndex++
    openBlockIndices.add(slot.blockIdx)
    out.push({
      type: 'content_block_start',
      index: slot.blockIdx,
      content_block: {
        type: 'tool_use',
        id: resolveToolSlotId(slot),
        name: slot.name,
        input: {},
      },
    })
    for (const buffered of slot.pendingArgs) {
      out.push({
        type: 'content_block_delta',
        index: slot.blockIdx,
        delta: { type: 'input_json_delta', partial_json: buffered },
      })
    }
    slot.pendingArgs.length = 0
  }

  const emitToolArgs = (out: MessageStreamEvent[], slot: ToolSlot, args: string): void => {
    if (!args) {
      return
    }
    slot.sawArgDelta = true
    if (slot.blockIdx !== null) {
      out.push({
        type: 'content_block_delta',
        index: slot.blockIdx,
        delta: { type: 'input_json_delta', partial_json: args },
      })
    } else {
      slot.pendingArgs.push(args)
    }
  }

  const finalizeOutputItem = (
    out: MessageStreamEvent[],
    item: ResponsesOutputItem,
    outputIdx?: number
  ): void => {
    if (item.id) {
      finalizedItemIds.add(item.id)
    }
    if (outputIdx !== undefined) {
      finalizedOutputIndices.add(outputIdx)
    }

    if (item.type === 'reasoning') {
      const slot = getOrCreateReasoningSlot(item.id, outputIdx)
      if (!slot.sawAnyText && Array.isArray(item.summary)) {
        item.summary.forEach((part, idx) => {
          if (typeof part.text === 'string' && part.text.length > 0) {
            emitReasoningSummaryChunk(out, slot, idx, part.text)
          }
        })
      }
      if (
        typeof item.encrypted_content === 'string' &&
        item.encrypted_content.length > 0 &&
        !slot.sawSignature
      ) {
        const idx = openReasoningBlock(out, slot)
        slot.sawSignature = true
        out.push({
          type: 'content_block_delta',
          index: idx,
          delta: {
            type: 'signature_delta',
            signature: encodeResponsesReasoningSignature(item.encrypted_content),
          },
        })
      }
      if (slot.blockIdx !== null) {
        closeBlock(out, slot.blockIdx)
      }
      return
    }

    if (item.type === 'message') {
      const slot = getOrCreateMessageSlot(item.id, outputIdx)
      if (!slot.sawAnyContent && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (
            part.type === 'output_text' &&
            typeof part.text === 'string' &&
            part.text.length > 0
          ) {
            const idx = openMessageBlock(out, slot)
            slot.sawAnyContent = true
            sawNormalText = true
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text: part.text },
            })
          } else if (
            part.type === 'refusal' &&
            typeof part.refusal === 'string' &&
            part.refusal.length > 0
          ) {
            const idx = openMessageBlock(out, slot)
            slot.sawAnyContent = true
            sawRefusal = true
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text: part.refusal },
            })
          }
        }
      }
      if (slot.blockIdx !== null) {
        closeBlock(out, slot.blockIdx)
      }
      return
    }

    if (item.type === 'function_call') {
      const slot = getOrCreateToolSlot({
        itemId: item.id,
        outputIdx,
        callId: item.call_id,
        name: item.name,
      })
      if (slot.blockIdx === null && slot.name) {
        openToolSlot(out, slot)
      }
      if (!slot.sawArgDelta && typeof item.arguments === 'string' && item.arguments.length > 0) {
        emitToolArgs(out, slot, item.arguments)
      }
      if (slot.blockIdx !== null) {
        closeBlock(out, slot.blockIdx)
      }
    }
  }

  return {
    pushEvent: (
      eventName: string | undefined,
      payload: ResponsesStreamPayload
    ): MessageStreamEvent[] => {
      const type = payload.type || eventName || ''
      const out: MessageStreamEvent[] = []

      if (type === 'error') {
        const nested =
          typeof payload.error === 'object' && payload.error !== null ? payload.error : undefined
        const msg =
          typeof payload.error === 'string' ? payload.error : (nested?.message ?? payload.message)
        const code = nested?.code ?? payload.code
        throw buildStreamApiError(msg, code)
      }

      if (type === 'response.failed') {
        const err = payload.response?.error
        throw buildStreamApiError(err?.message ?? payload.message, err?.code ?? payload.code)
      }

      if (type === 'response.created' || type === 'response.in_progress') {
        ensureMessageStart(out, payload.response?.id, payload.response?.model)
        return out
      }

      ensureMessageStart(out, payload.response?.id, payload.response?.model)

      if (type === 'response.output_item.added' && payload.item) {
        const item = payload.item
        const outputIdx = payload.output_index
        if (item.type === 'reasoning') {
          getOrCreateReasoningSlot(item.id, outputIdx)
        } else if (item.type === 'message') {
          getOrCreateMessageSlot(item.id, outputIdx)
        } else if (item.type === 'function_call') {
          const slot = getOrCreateToolSlot({
            itemId: item.id,
            outputIdx,
            callId: item.call_id,
            name: item.name,
          })
          // Open eagerly only once both name and explicit call_id are known; otherwise buffer
          // arguments until output_item.done supplies call_id (or finish() falls back to item.id).
          if (slot.name && slot.callId) {
            openToolSlot(out, slot)
          }
          if (typeof item.arguments === 'string' && item.arguments.length > 0) {
            emitToolArgs(out, slot, item.arguments)
          }
        }
        return out
      }

      if (type === 'response.reasoning_summary_text.delta') {
        const delta = payload.delta
        if (typeof delta === 'string' && delta.length > 0) {
          const slot = getOrCreateReasoningSlot(payload.item_id, payload.output_index)
          const summaryIndex = payload.summary_index ?? 0
          slot.sawSummaryDeltaByIndex.add(summaryIndex)
          emitReasoningSummaryChunk(out, slot, summaryIndex, delta)
        }
        return out
      }

      if (type === 'response.reasoning_summary_text.done') {
        const text = payload.text
        if (typeof text === 'string' && text.length > 0) {
          const slot = getOrCreateReasoningSlot(payload.item_id, payload.output_index)
          const summaryIndex = payload.summary_index ?? 0
          if (!slot.sawSummaryDeltaByIndex.has(summaryIndex)) {
            slot.sawSummaryDeltaByIndex.add(summaryIndex)
            emitReasoningSummaryChunk(out, slot, summaryIndex, text)
          }
        }
        return out
      }

      if (type === 'response.reasoning_text.delta') {
        const delta = payload.delta
        if (typeof delta === 'string' && delta.length > 0) {
          const slot = getOrCreateReasoningSlot(payload.item_id, payload.output_index)
          if (slot.sawSummaryDeltaByIndex.size === 0) {
            slot.sawRawDelta = true
            slot.sawAnyText = true
            const idx = openReasoningBlock(out, slot)
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'thinking_delta', thinking: delta },
            })
          }
        }
        return out
      }

      if (type === 'response.reasoning_text.done') {
        const text = payload.text
        if (typeof text === 'string' && text.length > 0) {
          const slot = getOrCreateReasoningSlot(payload.item_id, payload.output_index)
          if (slot.sawSummaryDeltaByIndex.size === 0 && !slot.sawRawDelta) {
            slot.sawRawDelta = true
            slot.sawAnyText = true
            const idx = openReasoningBlock(out, slot)
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'thinking_delta', thinking: text },
            })
          }
        }
        return out
      }

      if (type === 'response.output_text.delta') {
        const delta = payload.delta
        if (typeof delta === 'string' && delta.length > 0) {
          const slot = getOrCreateMessageSlot(payload.item_id, payload.output_index)
          const contentIndex = payload.content_index ?? 0
          slot.sawTextDeltaByIndex.add(contentIndex)
          slot.sawAnyContent = true
          sawNormalText = true
          const idx = openMessageBlock(out, slot)
          out.push({
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'text_delta', text: delta },
          })
        }
        return out
      }

      if (type === 'response.output_text.done') {
        const text = payload.text
        if (typeof text === 'string' && text.length > 0) {
          const slot = getOrCreateMessageSlot(payload.item_id, payload.output_index)
          const contentIndex = payload.content_index ?? 0
          if (!slot.sawTextDeltaByIndex.has(contentIndex)) {
            slot.sawTextDeltaByIndex.add(contentIndex)
            slot.sawAnyContent = true
            sawNormalText = true
            const idx = openMessageBlock(out, slot)
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text },
            })
          }
        }
        return out
      }

      if (type === 'response.refusal.delta') {
        const delta = payload.delta
        if (typeof delta === 'string' && delta.length > 0) {
          const slot = getOrCreateMessageSlot(payload.item_id, payload.output_index)
          const contentIndex = payload.content_index ?? 0
          slot.sawRefusalDeltaByIndex.add(contentIndex)
          slot.sawAnyContent = true
          sawRefusal = true
          const idx = openMessageBlock(out, slot)
          out.push({
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'text_delta', text: delta },
          })
        }
        return out
      }

      if (type === 'response.refusal.done') {
        const refusal = payload.refusal
        if (typeof refusal === 'string' && refusal.length > 0) {
          const slot = getOrCreateMessageSlot(payload.item_id, payload.output_index)
          const contentIndex = payload.content_index ?? 0
          if (!slot.sawRefusalDeltaByIndex.has(contentIndex)) {
            slot.sawRefusalDeltaByIndex.add(contentIndex)
            slot.sawAnyContent = true
            sawRefusal = true
            const idx = openMessageBlock(out, slot)
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text: refusal },
            })
          }
        }
        return out
      }

      if (type === 'response.function_call_arguments.delta') {
        const delta = payload.delta
        if (typeof delta === 'string' && delta.length > 0) {
          const slot = getOrCreateToolSlot({
            itemId: payload.item_id,
            outputIdx: payload.output_index,
          })
          emitToolArgs(out, slot, delta)
        }
        return out
      }

      if (type === 'response.function_call_arguments.done') {
        const slot = getOrCreateToolSlot({
          itemId: payload.item_id,
          outputIdx: payload.output_index,
          name: payload.name,
        })
        if (slot.blockIdx === null && slot.name && slot.callId) {
          openToolSlot(out, slot)
        }
        if (
          !slot.sawArgDelta &&
          typeof payload.arguments === 'string' &&
          payload.arguments.length > 0
        ) {
          emitToolArgs(out, slot, payload.arguments)
        }
        return out
      }

      if (type === 'response.output_item.done' && payload.item) {
        finalizeOutputItem(out, payload.item, payload.output_index)
        return out
      }

      const finalizeRemainingOutput = (
        output: readonly ResponsesOutputItem[] | undefined
      ): void => {
        if (!Array.isArray(output)) {
          return
        }
        output.forEach((item, idx) => {
          const alreadyFinalized =
            (item.id ? finalizedItemIds.has(item.id) : false) || finalizedOutputIndices.has(idx)
          if (!alreadyFinalized) {
            finalizeOutputItem(out, item, idx)
          }
        })
      }

      if (type === 'response.completed') {
        recordUsage(payload.response?.usage)
        finalizeRemainingOutput(payload.response?.output)
        terminal = { kind: 'completed' }
        return out
      }

      if (type === 'response.incomplete') {
        recordUsage(payload.response?.usage)
        finalizeRemainingOutput(payload.response?.output)
        terminal = {
          kind: 'incomplete',
          reason: payload.response?.incomplete_details?.reason,
        }
        return out
      }

      return out
    },

    finish: (): MessageStreamEvent[] => {
      if (!terminal) {
        throw new ApiError('interrupted', '')
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out)

      for (const slot of toolSlots) {
        if (slot.blockIdx === null) {
          openToolSlot(out, slot)
        }
      }

      for (const index of [...openBlockIndices].sort((a, b) => a - b)) {
        out.push({ type: 'content_block_stop', index })
      }
      openBlockIndices.clear()
      activeThinkingIdx = null
      activeTextIdx = null

      let stopReason: StopReason
      if (terminal.kind === 'incomplete') {
        if (terminal.reason === 'max_output_tokens') {
          stopReason = 'max_tokens'
        } else if (terminal.reason === 'content_filter') {
          stopReason = 'refusal'
        } else {
          stopReason = toolSlots.length > 0 ? 'tool_use' : 'end_turn'
        }
      } else if (toolSlots.length > 0) {
        stopReason = 'tool_use'
      } else if (sawRefusal && !sawNormalText) {
        stopReason = 'refusal'
      } else {
        stopReason = 'end_turn'
      }

      out.push({
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopReason === 'refusal'
            ? { stop_details: { type: 'refusal', category: null, explanation: null } }
            : {}),
        },
        ...(sawUsage
          ? {
              usage: {
                input_tokens: Math.max(0, inputTokens - cachedTokens),
                cache_read_input_tokens: cachedTokens,
                cache_creation_input_tokens: 0,
                output_tokens: outputTokens,
              },
            }
          : {}),
      })
      out.push({ type: 'message_stop' })
      return out
    },
  }
}
