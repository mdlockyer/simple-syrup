import { ApiError } from './client.js'
import { encodeGeminiThoughtSignature } from './reasoningEffort.js'
import type { MessageStreamEvent, StopReason } from './types.js'

type GeminiWirePart = {
  readonly text?: string
  readonly thought?: boolean
  readonly thoughtSignature?: string
  readonly functionCall?: {
    readonly id?: string
    readonly name?: string
    readonly args?: unknown
  }
}

type GeminiWireCandidate = {
  readonly content?: {
    readonly role?: string
    readonly parts?: readonly GeminiWirePart[]
  }
  readonly finishReason?: string
  readonly finishMessage?: string
}

type GeminiWireUsage = {
  readonly promptTokenCount?: number
  readonly cachedContentTokenCount?: number
  readonly candidatesTokenCount?: number
  readonly thoughtsTokenCount?: number
}

export type GeminiStreamChunk = {
  readonly responseId?: string
  readonly modelVersion?: string
  readonly candidates?: readonly GeminiWireCandidate[]
  readonly promptFeedback?: {
    readonly blockReason?: string
  }
  readonly usageMetadata?: GeminiWireUsage
  readonly error?: {
    readonly code?: number | string
    readonly message?: string
    readonly status?: string
  }
}

const REFUSAL_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
])

const ERROR_FINISH_REASONS = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
  'MISSING_THOUGHT_SIGNATURE',
  'MALFORMED_RESPONSE',
])

export type GeminiStreamTranslator = {
  readonly pushChunk: (chunk: GeminiStreamChunk) => MessageStreamEvent[]
  readonly finish: () => MessageStreamEvent[]
}

/**
 * Pure per-stream translator from Gemini `streamGenerateContent` SSE chunks to canonical
 * `MessageStreamEvent`s. Preserves `thoughtSignature` metadata on thought, `functionCall`, and
 * text parts using tagged `gem-ts:<kind>:` signatures, sums `candidatesTokenCount + thoughtsTokenCount`,
 * and throws `ApiError('interrupted')` on streams ending without a terminal reason.
 */
export const createGeminiStreamTranslator = (fallbackModel: string): GeminiStreamTranslator => {
  let started = false
  let nextBlockIndex = 0
  let activeThinkingIdx: number | null = null
  let activeThinkingHasSignature = false
  let activeTextIdx: number | null = null
  let toolCallCount = 0

  let terminalFinishReason: string | null = null
  let terminalFinishMessage: string | undefined
  let promptBlocked = false

  let promptTokenCount = 0
  let cachedContentTokenCount = 0
  let candidatesTokenCount = 0
  let thoughtsTokenCount = 0
  let sawUsage = false

  const ensureMessageStart = (out: MessageStreamEvent[], id?: string, model?: string): void => {
    if (started) {
      return
    }
    started = true
    out.push({
      type: 'message_start',
      message: {
        id: id || `gem-${Date.now()}`,
        model: model || fallbackModel,
      },
    })
  }

  const closeThinking = (out: MessageStreamEvent[]): void => {
    if (activeThinkingIdx === null) {
      return
    }
    out.push({ type: 'content_block_stop', index: activeThinkingIdx })
    activeThinkingIdx = null
    activeThinkingHasSignature = false
  }

  const closeText = (out: MessageStreamEvent[]): void => {
    if (activeTextIdx === null) {
      return
    }
    out.push({ type: 'content_block_stop', index: activeTextIdx })
    activeTextIdx = null
  }

  const openThinking = (out: MessageStreamEvent[]): number => {
    if (activeThinkingIdx !== null) {
      return activeThinkingIdx
    }
    closeText(out)
    activeThinkingIdx = nextBlockIndex++
    activeThinkingHasSignature = false
    out.push({
      type: 'content_block_start',
      index: activeThinkingIdx,
      content_block: { type: 'thinking', thinking: '' },
    })
    return activeThinkingIdx
  }

  const openText = (out: MessageStreamEvent[]): number => {
    if (activeTextIdx !== null) {
      return activeTextIdx
    }
    closeThinking(out)
    activeTextIdx = nextBlockIndex++
    out.push({
      type: 'content_block_start',
      index: activeTextIdx,
      content_block: { type: 'text', text: '' },
    })
    return activeTextIdx
  }

  const emitStandaloneSignature = (
    out: MessageStreamEvent[],
    kind: 'part' | 'thought' | 'text',
    signature: string
  ): void => {
    closeThinking(out)
    closeText(out)
    const idx = openThinking(out)
    activeThinkingHasSignature = true
    out.push({
      type: 'content_block_delta',
      index: idx,
      delta: {
        type: 'signature_delta',
        signature: encodeGeminiThoughtSignature(kind, signature),
      },
    })
    closeThinking(out)
  }

  const recordUsage = (usage: GeminiWireUsage | undefined): void => {
    if (!usage) {
      return
    }
    sawUsage = true
    if (typeof usage.promptTokenCount === 'number') {
      promptTokenCount = usage.promptTokenCount
    }
    if (typeof usage.cachedContentTokenCount === 'number') {
      cachedContentTokenCount = usage.cachedContentTokenCount
    }
    if (typeof usage.candidatesTokenCount === 'number') {
      candidatesTokenCount = usage.candidatesTokenCount
    }
    if (typeof usage.thoughtsTokenCount === 'number') {
      thoughtsTokenCount = usage.thoughtsTokenCount
    }
  }

  return {
    pushChunk: (chunk: GeminiStreamChunk): MessageStreamEvent[] => {
      if (chunk.error) {
        const status = typeof chunk.error.code === 'number' ? chunk.error.code : undefined
        const msg = chunk.error.message || chunk.error.status || 'Gemini stream error.'
        throw new ApiError('stream', msg, status)
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out, chunk.responseId, chunk.modelVersion)
      recordUsage(chunk.usageMetadata)

      if (
        chunk.promptFeedback?.blockReason &&
        chunk.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
      ) {
        promptBlocked = true
      }

      const candidate = chunk.candidates?.[0]
      if (!candidate) {
        return out
      }

      const parts = candidate.content?.parts ?? []
      for (const part of parts) {
        if (part.thought === true) {
          if (typeof part.text === 'string' && part.text.length > 0) {
            if (activeThinkingHasSignature) {
              closeThinking(out)
            }
            const idx = openThinking(out)
            out.push({
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'thinking_delta', thinking: part.text },
            })
          }
          if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
            if (activeThinkingIdx !== null && !activeThinkingHasSignature) {
              activeThinkingHasSignature = true
              out.push({
                type: 'content_block_delta',
                index: activeThinkingIdx,
                delta: {
                  type: 'signature_delta',
                  signature: encodeGeminiThoughtSignature('thought', part.thoughtSignature),
                },
              })
            } else {
              emitStandaloneSignature(out, 'thought', part.thoughtSignature)
            }
          }
          continue
        }

        if (part.functionCall) {
          if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
            if (activeThinkingIdx !== null && !activeThinkingHasSignature) {
              activeThinkingHasSignature = true
              out.push({
                type: 'content_block_delta',
                index: activeThinkingIdx,
                delta: {
                  type: 'signature_delta',
                  signature: encodeGeminiThoughtSignature('part', part.thoughtSignature),
                },
              })
              closeThinking(out)
            } else {
              emitStandaloneSignature(out, 'part', part.thoughtSignature)
            }
          } else {
            closeThinking(out)
          }
          closeText(out)

          toolCallCount += 1
          const callIdx = nextBlockIndex++
          const callId = part.functionCall.id?.trim() || `gemini_call_${toolCallCount}`
          const callName = part.functionCall.name ?? ''
          out.push({
            type: 'content_block_start',
            index: callIdx,
            content_block: {
              type: 'tool_use',
              id: callId,
              name: callName,
              input: {},
            },
          })
          const argsJson = JSON.stringify(part.functionCall.args ?? {})
          if (argsJson && argsJson !== '{}') {
            out.push({
              type: 'content_block_delta',
              index: callIdx,
              delta: { type: 'input_json_delta', partial_json: argsJson },
            })
          }
          out.push({ type: 'content_block_stop', index: callIdx })
          continue
        }

        if (typeof part.text === 'string' && part.text.length > 0) {
          const idx = openText(out)
          out.push({
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'text_delta', text: part.text },
          })
        }

        if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
          emitStandaloneSignature(out, 'text', part.thoughtSignature)
        }
      }

      if (candidate.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
        terminalFinishReason = candidate.finishReason
        if (candidate.finishMessage) {
          terminalFinishMessage = candidate.finishMessage
        }
      }

      return out
    },

    finish: (): MessageStreamEvent[] => {
      if (!terminalFinishReason && !promptBlocked) {
        throw new ApiError('interrupted', '')
      }

      if (terminalFinishReason && ERROR_FINISH_REASONS.has(terminalFinishReason)) {
        const msg = terminalFinishMessage || `Gemini generation failed (${terminalFinishReason}).`
        throw new ApiError('stream', msg)
      }

      const out: MessageStreamEvent[] = []
      ensureMessageStart(out)
      closeThinking(out)
      closeText(out)

      let stopReason: StopReason
      if (
        promptBlocked ||
        (terminalFinishReason && REFUSAL_FINISH_REASONS.has(terminalFinishReason))
      ) {
        stopReason = 'refusal'
      } else if (terminalFinishReason === 'MAX_TOKENS' || terminalFinishReason === 'CONTINUATION') {
        stopReason = 'max_tokens'
      } else if (toolCallCount > 0) {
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
                input_tokens: Math.max(0, promptTokenCount - cachedContentTokenCount),
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: cachedContentTokenCount,
                output_tokens: candidatesTokenCount + thoughtsTokenCount,
              },
            }
          : {}),
      })
      out.push({ type: 'message_stop' })
      return out
    },
  }
}
