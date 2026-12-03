import { ApiError } from './client.js'
import { encodeGeminiInteractionsSignature } from './reasoningEffort.js'
import type { MessageStreamEvent, StopReason } from './types.js'

type InteractionsTextPart = {
  readonly type?: string
  readonly text?: string
}

type InteractionsUsage = {
  readonly total_input_tokens?: number
  readonly total_cached_tokens?: number
  readonly total_output_tokens?: number
  readonly total_thought_tokens?: number
}

export type InteractionsStepPayload = {
  readonly type?: string
  readonly id?: string
  readonly name?: string
  readonly arguments?: unknown
  readonly signature?: string
  readonly summary?: readonly InteractionsTextPart[]
  readonly content?: readonly InteractionsTextPart[]
}

type InteractionsDeltaPayload = {
  readonly type?: string
  readonly text?: string
  readonly signature?: string
  readonly arguments?: string
  readonly content?: InteractionsTextPart
}

type InteractionsErrorObj = {
  readonly code?: string
  readonly message?: string
}

type InteractionsResource = {
  readonly id?: string
  readonly model?: string
  readonly status?: string
  readonly usage?: InteractionsUsage | null
  readonly steps?: readonly InteractionsStepPayload[]
  readonly error?: InteractionsErrorObj | null
}

export type GeminiInteractionsStreamPayload = {
  readonly event_type?: string
  readonly index?: number
  readonly step?: InteractionsStepPayload
  readonly delta?: InteractionsDeltaPayload
  readonly interaction?: InteractionsResource
  readonly status?: string
  readonly usage?: InteractionsUsage | null
  readonly metadata?: {
    readonly total_usage?: InteractionsUsage | null
  }
  readonly error?: InteractionsErrorObj | string | null
}

type StepSlot = {
  readonly kind: 'thought' | 'model_output' | 'function_call'
  blockIdx: number | null
  sawAnyText: boolean
  sawSignature: boolean
  sawArgs: boolean
  callId?: string
  callName?: string
}

const TERMINAL_STATUSES = new Set([
  'completed',
  'requires_action',
  'incomplete',
  'failed',
  'cancelled',
])

const BLOCKED_ERROR_CODES = new Set([
  'safety',
  'recitation',
  'language',
  'prohibited_content',
  'spii',
  'blocklist',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
  'image_other',
  'content_blocked',
])

const mapInteractionsErrorStatus = (code: string | undefined): number | undefined => {
  switch (code) {
    case 'rate_limit_exceeded':
    case 'quota_exceeded':
    case 'too_many_requests':
      return 429
    case 'payment_required':
      return 402
    case 'authentication':
      return 401
    case 'permission_denied':
      return 403
    case 'invalid_request':
    case 'failed_precondition':
    case 'parameter_unknown':
      return 400
    case 'service_unavailable':
    case 'deadline_exceeded':
      return 503
    case 'api_error':
      return 500
    default:
      return undefined
  }
}

const normalizeInteractionsError = (
  raw: InteractionsErrorObj | string | null | undefined
): InteractionsErrorObj | null => {
  if (!raw) {
    return null
  }
  if (typeof raw === 'string') {
    return raw.trim() ? { message: raw } : null
  }
  if (raw.message || raw.code) {
    return raw
  }
  return null
}

const buildInteractionsApiError = (
  message: string | undefined,
  code: string | undefined
): ApiError => {
  const base = message?.trim() || code?.trim() || 'Gemini Interactions stream failed.'
  const withCode =
    code && !base.toLowerCase().includes(code.toLowerCase()) ? `${base} (${code})` : base
  return new ApiError('stream', withCode, mapInteractionsErrorStatus(code))
}

export type GeminiInteractionsStreamTranslator = {
  readonly pushEvent: (
    eventName: string | undefined,
    payload: GeminiInteractionsStreamPayload
  ) => MessageStreamEvent[]
  readonly finish: () => MessageStreamEvent[]
}

/**
 * Pure per-stream translator from Gemini Interactions API SSE frames to canonical
 * `MessageStreamEvent`s. Maps `thought` / `model_output` / `function_call` steps, tags thought
 * signatures with `gem-int:`, sums `total_output_tokens + total_thought_tokens`, and throws
 * `ApiError('interrupted')` if the stream closes without a terminal event.
 */
export const createGeminiInteractionsStreamTranslator = (
  fallbackModel: string
): GeminiInteractionsStreamTranslator => {
  let started = false
  let terminalStatus: string | null = null
  let terminalError: InteractionsErrorObj | null = null
  let sawRefusalError = false
  let nextBlockIndex = 0
  const openBlockIndices = new Set<number>()
  const slotsByIndex = new Map<number, StepSlot>()
  let toolCallCount = 0

  let totalInputTokens = 0
  let totalCachedTokens = 0
  let totalOutputTokens = 0
  let totalThoughtTokens = 0
  let sawUsage = false

  const ensureMessageStart = (out: MessageStreamEvent[], id?: string, model?: string): void => {
    if (started) {
      return
    }
    started = true
    out.push({
      type: 'message_start',
      message: {
        id: id || `int-${Date.now()}`,
        model: model || fallbackModel,
      },
    })
  }

  const closeBlock = (out: MessageStreamEvent[], blockIdx: number): void => {
    if (!openBlockIndices.has(blockIdx)) {
      return
    }
    openBlockIndices.delete(blockIdx)
    out.push({ type: 'content_block_stop', index: blockIdx })
  }

  const closeAllOpen = (out: MessageStreamEvent[]): void => {
    for (const idx of [...openBlockIndices]) {
      closeBlock(out, idx)
    }
  }

  const recordUsage = (usage: InteractionsUsage | null | undefined): void => {
    if (!usage) {
      return
    }
    sawUsage = true
    if (typeof usage.total_input_tokens === 'number') {
      totalInputTokens = usage.total_input_tokens
    }
    if (typeof usage.total_cached_tokens === 'number') {
      totalCachedTokens = usage.total_cached_tokens
    }
    if (typeof usage.total_output_tokens === 'number') {
      totalOutputTokens = usage.total_output_tokens
    }
    if (typeof usage.total_thought_tokens === 'number') {
      totalThoughtTokens = usage.total_thought_tokens
    }
  }

  const openSlotBlock = (out: MessageStreamEvent[], slot: StepSlot): number => {
    if (slot.blockIdx !== null) {
      return slot.blockIdx
    }
    closeAllOpen(out)
    slot.blockIdx = nextBlockIndex++
    openBlockIndices.add(slot.blockIdx)
    if (slot.kind === 'thought') {
      out.push({
        type: 'content_block_start',
        index: slot.blockIdx,
        content_block: { type: 'thinking', thinking: '' },
      })
    } else if (slot.kind === 'model_output') {
      out.push({
        type: 'content_block_start',
        index: slot.blockIdx,
        content_block: { type: 'text', text: '' },
      })
    } else {
      toolCallCount += 1
      out.push({
        type: 'content_block_start',
        index: slot.blockIdx,
        content_block: {
          type: 'tool_use',
          id: slot.callId || `gemini_call_${toolCallCount}`,
          name: slot.callName || '',
          input: {},
        },
      })
    }
    return slot.blockIdx
  }

  const emitThoughtSummaryText = (
    out: MessageStreamEvent[],
    slot: StepSlot,
    text: string
  ): void => {
    if (!text) {
      return
    }
    const idx = openSlotBlock(out, slot)
    const chunk = slot.sawAnyText ? `\n\n${text}` : text
    slot.sawAnyText = true
    out.push({
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'thinking_delta', thinking: chunk },
    })
  }

  const emitThoughtSignature = (
    out: MessageStreamEvent[],
    slot: StepSlot,
    signature: string
  ): void => {
    if (!signature || slot.sawSignature) {
      return
    }
    const idx = openSlotBlock(out, slot)
    slot.sawSignature = true
    out.push({
      type: 'content_block_delta',
      index: idx,
      delta: {
        type: 'signature_delta',
        signature: encodeGeminiInteractionsSignature(signature),
      },
    })
  }

  const applyStepStart = (
    out: MessageStreamEvent[],
    index: number,
    step: InteractionsStepPayload
  ): void => {
    if (step.type === 'thought') {
      const slot: StepSlot = {
        kind: 'thought',
        blockIdx: null,
        sawAnyText: false,
        sawSignature: false,
        sawArgs: false,
      }
      slotsByIndex.set(index, slot)
      if (Array.isArray(step.summary)) {
        for (const part of step.summary) {
          if (typeof part.text === 'string' && part.text.length > 0) {
            emitThoughtSummaryText(out, slot, part.text)
          }
        }
      }
      if (typeof step.signature === 'string' && step.signature.length > 0) {
        emitThoughtSignature(out, slot, step.signature)
      }
      return
    }

    if (step.type === 'model_output') {
      const slot: StepSlot = {
        kind: 'model_output',
        blockIdx: null,
        sawAnyText: false,
        sawSignature: false,
        sawArgs: false,
      }
      slotsByIndex.set(index, slot)
      if (Array.isArray(step.content)) {
        for (const part of step.content) {
          if (typeof part.text === 'string' && part.text.length > 0) {
            const idx = openSlotBlock(out, slot)
            slot.sawAnyText = true
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text: part.text },
            })
          }
        }
      }
      return
    }

    if (step.type === 'function_call') {
      const slot: StepSlot = {
        kind: 'function_call',
        blockIdx: null,
        sawAnyText: false,
        sawSignature: false,
        sawArgs: false,
        callId: step.id || `gemini_call_${index}`,
        callName: step.name || '',
      }
      slotsByIndex.set(index, slot)
      const idx = openSlotBlock(out, slot)
      if (step.arguments !== undefined && step.arguments !== null) {
        const serialized =
          typeof step.arguments === 'string' ? step.arguments : JSON.stringify(step.arguments)
        if (serialized.length > 0 && serialized !== '{}') {
          slot.sawArgs = true
          out.push({
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'input_json_delta', partial_json: serialized },
          })
        } else if (typeof step.arguments === 'object' && Object.keys(step.arguments).length === 0) {
          // Empty object args may be either final empty args or initial placeholder before deltas.
        }
      }
    }
  }

  return {
    pushEvent: (
      eventName: string | undefined,
      payload: GeminiInteractionsStreamPayload
    ): MessageStreamEvent[] => {
      const type = payload.event_type || eventName || ''
      const out: MessageStreamEvent[] = []

      if (type === 'error') {
        const nested =
          typeof payload.error === 'object' && payload.error !== null ? payload.error : undefined
        const code = nested?.code
        const msg = typeof payload.error === 'string' ? payload.error : nested?.message
        if (code && BLOCKED_ERROR_CODES.has(code)) {
          ensureMessageStart(out)
          sawRefusalError = true
          terminalStatus = 'completed'
          return out
        }
        throw buildInteractionsApiError(msg, code)
      }

      if (type === 'interaction.created') {
        ensureMessageStart(out, payload.interaction?.id, payload.interaction?.model)
        recordUsage(payload.interaction?.usage)
        return out
      }

      ensureMessageStart(out, payload.interaction?.id, payload.interaction?.model)

      if (type === 'step.start' && payload.step) {
        const index = payload.index ?? slotsByIndex.size
        applyStepStart(out, index, payload.step)
        return out
      }

      if (type === 'step.delta' && payload.delta) {
        recordUsage(payload.metadata?.total_usage)
        const index = payload.index ?? 0
        const delta = payload.delta

        if (delta.type === 'thought_summary') {
          let slot = slotsByIndex.get(index)
          if (!slot) {
            slot = {
              kind: 'thought',
              blockIdx: null,
              sawAnyText: false,
              sawSignature: false,
              sawArgs: false,
            }
            slotsByIndex.set(index, slot)
          }
          const text = typeof delta.content?.text === 'string' ? delta.content.text : delta.text
          if (typeof text === 'string' && text.length > 0) {
            emitThoughtSummaryText(out, slot, text)
          }
          return out
        }

        if (delta.type === 'thought_signature') {
          let slot = slotsByIndex.get(index)
          if (!slot) {
            slot = {
              kind: 'thought',
              blockIdx: null,
              sawAnyText: false,
              sawSignature: false,
              sawArgs: false,
            }
            slotsByIndex.set(index, slot)
          }
          if (typeof delta.signature === 'string' && delta.signature.length > 0) {
            emitThoughtSignature(out, slot, delta.signature)
          }
          return out
        }

        if (delta.type === 'text') {
          let slot = slotsByIndex.get(index)
          if (!slot) {
            slot = {
              kind: 'model_output',
              blockIdx: null,
              sawAnyText: false,
              sawSignature: false,
              sawArgs: false,
            }
            slotsByIndex.set(index, slot)
          }
          if (typeof delta.text === 'string' && delta.text.length > 0) {
            const idx = openSlotBlock(out, slot)
            slot.sawAnyText = true
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'text_delta', text: delta.text },
            })
          }
          return out
        }

        if (delta.type === 'arguments_delta') {
          const slot = slotsByIndex.get(index)
          if (
            slot &&
            slot.kind === 'function_call' &&
            typeof delta.arguments === 'string' &&
            delta.arguments.length > 0
          ) {
            const idx = openSlotBlock(out, slot)
            slot.sawArgs = true
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'input_json_delta', partial_json: delta.arguments },
            })
          }
          return out
        }

        return out
      }

      if (type === 'step.stop') {
        recordUsage(payload.usage)
        const slot = payload.index !== undefined ? slotsByIndex.get(payload.index) : undefined
        if (slot && slot.blockIdx !== null) {
          closeBlock(out, slot.blockIdx)
        }
        return out
      }

      if (type === 'interaction.status_update') {
        recordUsage(payload.usage ?? payload.interaction?.usage)
        const nextStatus = payload.status ?? payload.interaction?.status
        if (nextStatus && TERMINAL_STATUSES.has(nextStatus)) {
          terminalStatus = nextStatus
        }
        const statusError = normalizeInteractionsError(payload.error ?? payload.interaction?.error)
        if (statusError) {
          terminalError = statusError
        }
        return out
      }

      if (type === 'interaction.completed') {
        const interaction = payload.interaction
        recordUsage(interaction?.usage ?? payload.usage)
        if (Array.isArray(interaction?.steps)) {
          interaction.steps.forEach((step, idx) => {
            if (!slotsByIndex.has(idx)) {
              applyStepStart(out, idx, step)
              const created = slotsByIndex.get(idx)
              if (created && created.blockIdx !== null) {
                closeBlock(out, created.blockIdx)
              }
            }
          })
        }
        terminalStatus = interaction?.status ?? 'completed'
        const completedError = normalizeInteractionsError(interaction?.error ?? payload.error)
        if (completedError) {
          terminalError = completedError
        }
        return out
      }

      return out
    },

    finish: (): MessageStreamEvent[] => {
      if (!terminalStatus) {
        throw new ApiError('interrupted', '')
      }
      if (terminalStatus === 'cancelled') {
        throw new ApiError('interrupted', '')
      }
      if (terminalStatus === 'failed') {
        throw buildInteractionsApiError(terminalError?.message, terminalError?.code)
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out)
      closeAllOpen(out)

      let stopReason: StopReason
      if (sawRefusalError) {
        stopReason = 'refusal'
      } else if (terminalStatus === 'incomplete') {
        stopReason = 'max_tokens'
      } else if (terminalStatus === 'requires_action' || toolCallCount > 0) {
        stopReason = 'tool_use'
      } else {
        stopReason = 'end_turn'
      }

      out.push({
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          ...(stopReason === 'refusal'
            ? { stop_details: { type: 'refusal' as const, category: null, explanation: null } }
            : {}),
        },
        ...(sawUsage
          ? {
              usage: {
                input_tokens: Math.max(0, totalInputTokens - totalCachedTokens),
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: totalCachedTokens,
                output_tokens: totalOutputTokens + totalThoughtTokens,
              },
            }
          : {}),
      })
      out.push({ type: 'message_stop' })
      return out
    },
  }
}
