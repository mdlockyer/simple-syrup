import { ApiError } from './client.js'
import type { MessageStreamEvent, StopReason } from './types.js'

export type OpenAIChunkReasoningDetail = {
  readonly type?: string
  readonly text?: string
  readonly summary?: string
}

export type OpenAIChunkToolCallDelta = {
  readonly index?: number
  readonly id?: string
  readonly function?: {
    readonly name?: string
    readonly arguments?: string
  }
}

export type OpenAIChunkDelta = {
  readonly content?: string | null
  readonly reasoning_content?: string | null
  readonly reasoning?: string | null
  readonly reasoning_details?: readonly OpenAIChunkReasoningDetail[]
  readonly tool_calls?: readonly OpenAIChunkToolCallDelta[]
}

export type OpenAIChunk = {
  readonly id?: string
  readonly model?: string
  readonly choices?: readonly {
    readonly delta?: OpenAIChunkDelta
    readonly finish_reason?: string | null
  }[]
  readonly usage?: {
    readonly prompt_tokens?: number
    readonly completion_tokens?: number
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number
    }
  } | null
  readonly error?:
    | string
    | {
        readonly message?: string
      }
}

type ToolCallSlot = {
  blockIdx: number | null
  id: string
  name: string
  pendingArgs: string[]
}

const mapFinishReason = (reason: string | null | undefined, sawToolCalls: boolean): StopReason => {
  if (reason === 'tool_calls' || reason === 'function_call') {
    return 'tool_use'
  }
  if (reason === 'length') {
    return 'max_tokens'
  }
  if (reason === 'content_filter') {
    return 'refusal'
  }
  return sawToolCalls ? 'tool_use' : 'end_turn'
}

const extractReasoningText = (delta: OpenAIChunkDelta): string => {
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    return delta.reasoning_content
  }
  if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
    return delta.reasoning
  }
  if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
    const parts: string[] = []
    for (const detail of delta.reasoning_details) {
      if (detail.type === 'reasoning.text' && typeof detail.text === 'string' && detail.text) {
        parts.push(detail.text)
      } else if (
        detail.type === 'reasoning.summary' &&
        typeof detail.summary === 'string' &&
        detail.summary
      ) {
        parts.push(detail.summary)
      }
    }
    return parts.join('')
  }
  return ''
}

const extractChunkError = (error: OpenAIChunk['error']): string | null => {
  if (typeof error === 'string' && error.length > 0) {
    return error
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof error.message === 'string' &&
    error.message.length > 0
  ) {
    return error.message
  }
  return null
}

export type ChatCompletionsStreamTranslator = {
  readonly pushChunk: (chunk: OpenAIChunk) => MessageStreamEvent[]
  readonly markDone: () => void
  readonly finish: () => MessageStreamEvent[]
}

/**
 * Pure per-stream translator from OpenAI Chat Completions SSE JSON chunks to canonical
 * `MessageStreamEvent`s. Buffers tool-call starts until `function.name` arrives, isolates
 * parallel tool calls with missing or reused `index` via `id`, and throws `ApiError('interrupted')`
 * if the stream terminates without a `finish_reason` or `[DONE]` sentinel.
 */
export const createChatCompletionsStreamTranslator = (
  fallbackModel: string
): ChatCompletionsStreamTranslator => {
  let started = false
  let sawDone = false
  let nextBlockIndex = 0
  let thinkingIndex: number | null = null
  let textIndex: number | null = null
  const slots: ToolCallSlot[] = []
  const slotById = new Map<string, ToolCallSlot>()
  const slotByCallIndex = new Map<number, ToolCallSlot>()
  let lastSlot: ToolCallSlot | null = null
  const openBlockIndices = new Set<number>()
  let finishReason: string | null | undefined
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
        id: id || `oai-${Date.now()}`,
        model: model || fallbackModel,
      },
    })
  }

  const closeBlock = (out: MessageStreamEvent[], index: number): void => {
    if (!openBlockIndices.has(index)) {
      return
    }
    openBlockIndices.delete(index)
    out.push({ type: 'content_block_stop', index })
  }

  const openToolSlot = (out: MessageStreamEvent[], slot: ToolCallSlot): void => {
    if (slot.blockIdx !== null) {
      return
    }
    slot.blockIdx = nextBlockIndex++
    openBlockIndices.add(slot.blockIdx)
    out.push({
      type: 'content_block_start',
      index: slot.blockIdx,
      content_block: {
        type: 'tool_use',
        id: slot.id,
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

  const resolveToolSlot = (tc: OpenAIChunkToolCallDelta): ToolCallSlot => {
    if (typeof tc.id === 'string' && tc.id.length > 0) {
      const existing = slotById.get(tc.id)
      if (existing) {
        if (typeof tc.index === 'number') {
          slotByCallIndex.set(tc.index, existing)
        }
        lastSlot = existing
        return existing
      }
      const created: ToolCallSlot = {
        blockIdx: null,
        id: tc.id,
        name: '',
        pendingArgs: [],
      }
      slots.push(created)
      slotById.set(tc.id, created)
      if (typeof tc.index === 'number') {
        slotByCallIndex.set(tc.index, created)
      }
      lastSlot = created
      return created
    }

    if (typeof tc.index === 'number') {
      const existing = slotByCallIndex.get(tc.index)
      if (existing) {
        lastSlot = existing
        return existing
      }
      const created: ToolCallSlot = {
        blockIdx: null,
        id: `call_${tc.index}_${slots.length}`,
        name: '',
        pendingArgs: [],
      }
      slots.push(created)
      slotByCallIndex.set(tc.index, created)
      lastSlot = created
      return created
    }

    if (lastSlot) {
      return lastSlot
    }
    const created: ToolCallSlot = {
      blockIdx: null,
      id: `call_0_${slots.length}`,
      name: '',
      pendingArgs: [],
    }
    slots.push(created)
    lastSlot = created
    return created
  }

  return {
    pushChunk: (chunk: OpenAIChunk): MessageStreamEvent[] => {
      const errorMessage = extractChunkError(chunk.error)
      if (errorMessage !== null) {
        throw new ApiError('stream', errorMessage)
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out, chunk.id, chunk.model)

      if (chunk.usage) {
        sawUsage = true
        if (typeof chunk.usage.prompt_tokens === 'number') {
          inputTokens = chunk.usage.prompt_tokens
        }
        if (typeof chunk.usage.completion_tokens === 'number') {
          outputTokens = chunk.usage.completion_tokens
        }
        if (typeof chunk.usage.prompt_tokens_details?.cached_tokens === 'number') {
          cachedTokens = chunk.usage.prompt_tokens_details.cached_tokens
        }
      }

      const choice = chunk.choices?.[0]
      if (!choice) {
        return out
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason
      }

      const delta = choice.delta
      if (!delta) {
        return out
      }

      const reasoningText = extractReasoningText(delta)
      if (reasoningText.length > 0) {
        if (thinkingIndex === null) {
          thinkingIndex = nextBlockIndex++
          openBlockIndices.add(thinkingIndex)
          out.push({
            type: 'content_block_start',
            index: thinkingIndex,
            content_block: { type: 'thinking', thinking: '' },
          })
        }
        out.push({
          type: 'content_block_delta',
          index: thinkingIndex,
          delta: { type: 'thinking_delta', thinking: reasoningText },
        })
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (thinkingIndex !== null) {
          closeBlock(out, thinkingIndex)
          thinkingIndex = null
        }
        if (textIndex === null) {
          textIndex = nextBlockIndex++
          openBlockIndices.add(textIndex)
          out.push({
            type: 'content_block_start',
            index: textIndex,
            content_block: { type: 'text', text: '' },
          })
        }
        out.push({
          type: 'content_block_delta',
          index: textIndex,
          delta: { type: 'text_delta', text: delta.content },
        })
      }

      if (Array.isArray(delta.tool_calls)) {
        if (thinkingIndex !== null) {
          closeBlock(out, thinkingIndex)
          thinkingIndex = null
        }
        if (textIndex !== null) {
          closeBlock(out, textIndex)
          textIndex = null
        }

        for (const tc of delta.tool_calls) {
          const slot = resolveToolSlot(tc)
          if (!slot.name && typeof tc.function?.name === 'string' && tc.function.name.length > 0) {
            slot.name = tc.function.name
          }
          if (slot.blockIdx === null && slot.name.length > 0) {
            openToolSlot(out, slot)
          }
          const argsDelta = tc.function?.arguments
          if (typeof argsDelta === 'string' && argsDelta.length > 0) {
            if (slot.blockIdx !== null) {
              out.push({
                type: 'content_block_delta',
                index: slot.blockIdx,
                delta: { type: 'input_json_delta', partial_json: argsDelta },
              })
            } else {
              slot.pendingArgs.push(argsDelta)
            }
          }
        }
      }

      return out
    },

    markDone: (): void => {
      sawDone = true
    },

    finish: (): MessageStreamEvent[] => {
      if (finishReason === undefined && !sawDone) {
        throw new ApiError('interrupted', '')
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out)

      for (const slot of slots) {
        if (slot.blockIdx === null) {
          openToolSlot(out, slot)
        }
      }

      for (const index of [...openBlockIndices].sort((a, b) => a - b)) {
        out.push({ type: 'content_block_stop', index })
      }
      openBlockIndices.clear()

      const stopReason = mapFinishReason(finishReason, slots.length > 0)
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
