import type { ModelSpec } from './models.js'
import {
  clampEffort,
  decodeGeminiThoughtSignature,
  normalizeGeminiBaseUrl,
  sanitizeToolParameters,
  stripGeminiModelPrefix,
} from './reasoningEffort.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  ToolChoice,
  ToolResultBlockParam,
} from './types.js'

const GEMINI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator'

type GeminiThinkingLevelWire = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH'

const normalizeLevel = (raw: string): string => {
  const lower = raw.trim().toLowerCase()
  return lower === 'max' ? 'xhigh' : lower
}

const toWireLevel = (effort: string): GeminiThinkingLevelWire =>
  effort.toUpperCase() as GeminiThinkingLevelWire

const mapEffortToBudget = (effort: string, budgets: readonly number[]): number => {
  if (budgets.length === 0) {
    return 8192
  }
  const lower = effort.trim().toLowerCase()
  if (lower === 'minimal' || lower === 'low') {
    return budgets[0] ?? 2048
  }
  if (lower === 'high' || lower === 'xhigh' || lower === 'max') {
    return budgets[budgets.length - 1] ?? 16_384
  }
  return budgets[Math.floor(budgets.length / 2)] ?? 8192
}

/**
 * Builds the native Gemini `:streamGenerateContent?alt=sse` URL for Google AI Studio, Vertex AI,
 * and custom Gemini gateways.
 */
export const buildGeminiStreamUrl = (baseUrl: string, modelId: string): string => {
  const normalized = normalizeGeminiBaseUrl(baseUrl)
  if (normalized.includes(':streamGenerateContent')) {
    if (normalized.includes('alt=sse')) {
      return normalized
    }
    return normalized.includes('?') ? `${normalized}&alt=sse` : `${normalized}?alt=sse`
  }
  const cleanModel = encodeURIComponent(stripGeminiModelPrefix(modelId))
  const prefix = normalized.endsWith('/models')
    ? `${normalized}/${cleanModel}`
    : `${normalized}/models/${cleanModel}`
  return `${prefix}:streamGenerateContent?alt=sse`
}

export type GeminiThinkingConfigWire = {
  readonly thinkingLevel?: GeminiThinkingLevelWire
  readonly thinkingBudget?: number
  readonly includeThoughts?: boolean
}

/**
 * Resolves `generationConfig.thinkingConfig` for Gemini `generateContent` API:
 * - Gemini 3 / 4 effort models use `thinkingLevel` exclusively (never `thinkingBudget`).
 * - Gemini 2.5 budget models use `thinkingBudget` exclusively (never `thinkingLevel`, which 2.5 rejects).
 * - Toggle-only models (Gemma 4) use `includeThoughts: true` without synthetic budgets/levels.
 * - Never emits `thinkingConfig` on non-thinking models.
 */
export const resolveGeminiThinkingConfig = (
  spec: ModelSpec,
  thinking: CreateMessageRequest['thinking']
): GeminiThinkingConfigWire | undefined => {
  if (!spec.capabilities.thinking || !thinking) {
    return undefined
  }

  const levels = spec.reasoningLevels ?? []
  const hasOff = levels.some((level) => level.kind === 'off')
  const effortValues: string[] = []
  const budgetValues: number[] = []
  let hasOn = false

  for (const level of levels) {
    if (level.kind === 'effort') {
      const normalized = normalizeLevel(level.value)
      if (
        (GEMINI_THINKING_LEVELS as readonly string[]).includes(normalized) &&
        !effortValues.includes(normalized)
      ) {
        effortValues.push(normalized)
      }
    } else if (level.kind === 'budget') {
      budgetValues.push(level.tokens)
    } else if (level.kind === 'on') {
      hasOn = true
    }
  }

  const isLegacy25 = /^gemini-2\.5/i.test(stripGeminiModelPrefix(spec.id))

  if (thinking.type === 'disabled') {
    if (effortValues.length > 0) {
      if (effortValues.includes('minimal')) {
        return { thinkingLevel: 'MINIMAL', includeThoughts: false }
      }
      return undefined
    }
    if (budgetValues.length > 0 && hasOff) {
      return { thinkingBudget: 0 }
    }
    return undefined
  }

  // Enabled: effort-declared models (Gemini 3 / 4) always use thinkingLevel.
  if (effortValues.length > 0) {
    const requested = thinking.effort
      ? normalizeLevel(thinking.effort)
      : effortValues.includes('medium')
        ? 'medium'
        : (effortValues[Math.floor(effortValues.length / 2)] ?? 'medium')
    const clamped = clampEffort(requested, effortValues)
    return { thinkingLevel: toWireLevel(clamped), includeThoughts: true }
  }

  // Budget-declared models (Gemini 2.5): never send thinkingLevel (400 on 2.5).
  if (budgetValues.length > 0) {
    const budget =
      thinking.budget_tokens ??
      (thinking.effort
        ? mapEffortToBudget(thinking.effort, budgetValues)
        : (budgetValues[Math.floor(budgetValues.length / 2)] ?? 8192))
    return { thinkingBudget: budget, includeThoughts: true }
  }

  // Toggle-only models (e.g. Gemma 4).
  if (hasOn) {
    return { includeThoughts: true }
  }

  // Unlisted custom thinking model: effort wins over budget unless explicitly gemini-2.5*.
  if (thinking.effort && !isLegacy25) {
    const clamped = clampEffort(normalizeLevel(thinking.effort), GEMINI_THINKING_LEVELS)
    return { thinkingLevel: toWireLevel(clamped), includeThoughts: true }
  }
  if (thinking.budget_tokens !== undefined) {
    return { thinkingBudget: thinking.budget_tokens, includeThoughts: true }
  }
  return { includeThoughts: true }
}

type GeminiPart =
  | { readonly text: string; readonly thought?: boolean; thoughtSignature?: string }
  | { readonly inlineData: { readonly mimeType: string; readonly data: string } }
  | {
      readonly functionCall: {
        readonly id?: string
        readonly name: string
        readonly args: Record<string, unknown>
      }
      thoughtSignature?: string
    }
  | {
      readonly functionResponse: {
        readonly id?: string
        readonly name: string
        readonly response: Record<string, unknown>
      }
    }

type GeminiContent = {
  readonly role: 'user' | 'model'
  readonly parts: GeminiPart[]
}

const flattenToolResult = (content: ToolResultBlockParam['content']): string => {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

const toArgsObject = (input: unknown): Record<string, unknown> => {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Malformed string arguments fall back to empty object.
    }
  }
  return {}
}

const requiresThoughtSignatureOnToolCalls = (spec: ModelSpec): boolean => {
  if (!spec.capabilities.thinking) {
    return false
  }
  const hasEffort = spec.reasoningLevels?.some((level) => level.kind === 'effort') ?? false
  if (hasEffort) {
    return true
  }
  return /^gemini-[3-9]/i.test(stripGeminiModelPrefix(spec.id))
}

const pushContent = (contents: GeminiContent[], role: 'user' | 'model', parts: GeminiPart[]) => {
  if (parts.length === 0) {
    return
  }
  const prev = contents[contents.length - 1]
  if (prev && prev.role === role) {
    prev.parts.push(...parts)
  } else {
    contents.push({ role, parts })
  }
}

/**
 * Serializes canonical `MessageParam[]` into Gemini `generateContent` `contents[]`, preserving
 * `thoughtSignature` placement on `functionCall` / `thought` / `text` parts and injecting Google's
 * documented `skip_thought_signature_validator` sentinel only for unsigned cross-provider transfers.
 */
export const serializeGeminiContents = (
  spec: ModelSpec,
  messages: readonly MessageParam[]
): GeminiContent[] => {
  const contents: GeminiContent[] = []
  const toolNameById = new Map<string, string>()
  const needsSignatureFallback = requiresThoughtSignatureOnToolCalls(spec)

  for (const message of messages) {
    if (message.role === 'assistant') {
      const parts: GeminiPart[] = []
      let pendingPartSignature: string | undefined

      const flushUnusedPartSig = () => {
        if (!pendingPartSignature) {
          return
        }
        const last = parts[parts.length - 1]
        if (last && 'text' in last && last.thought && !last.thoughtSignature) {
          last.thoughtSignature = pendingPartSignature
        } else {
          parts.push({ text: '', thoughtSignature: pendingPartSignature })
        }
        pendingPartSignature = undefined
      }

      for (const block of message.content) {
        if (block.type === 'thinking') {
          const decoded = decodeGeminiThoughtSignature(block.signature)
          if (!decoded) {
            continue
          }
          if (decoded.kind === 'part') {
            flushUnusedPartSig()
            if (block.thinking.trim()) {
              parts.push({ text: block.thinking, thought: true })
            }
            pendingPartSignature = decoded.signature
          } else if (decoded.kind === 'thought') {
            flushUnusedPartSig()
            parts.push({
              text: block.thinking,
              thought: true,
              thoughtSignature: decoded.signature,
            })
          } else {
            flushUnusedPartSig()
            const prev = parts[parts.length - 1]
            if (prev && 'text' in prev && !prev.thought && !prev.thoughtSignature) {
              prev.thoughtSignature = decoded.signature
            } else {
              parts.push({ text: '', thoughtSignature: decoded.signature })
            }
          }
        } else if (block.type === 'text') {
          if (block.text) {
            flushUnusedPartSig()
            parts.push({ text: block.text })
          }
        } else if (block.type === 'tool_use') {
          toolNameById.set(block.id, block.name)
          const fcPart: GeminiPart = {
            functionCall: {
              id: block.id,
              name: block.name,
              args: toArgsObject(block.input),
            },
            ...(pendingPartSignature ? { thoughtSignature: pendingPartSignature } : {}),
          }
          pendingPartSignature = undefined
          parts.push(fcPart)
        }
      }

      flushUnusedPartSig()

      if (needsSignatureFallback) {
        const firstFc = parts.find((part) => 'functionCall' in part)
        const hasAnyFcSig = parts.some(
          (part) => 'functionCall' in part && Boolean(part.thoughtSignature)
        )
        if (firstFc && 'functionCall' in firstFc && !hasAnyFcSig) {
          firstFc.thoughtSignature = SKIP_THOUGHT_SIGNATURE_VALIDATOR
        }
      }

      pushContent(contents, 'model', parts)
      continue
    }

    if (typeof message.content === 'string') {
      pushContent(contents, 'user', [{ text: message.content }])
      continue
    }

    const functionResponses: GeminiPart[] = []
    const userParts: GeminiPart[] = []

    for (const block of message.content) {
      if (block.type === 'tool_result') {
        const name = toolNameById.get(block.tool_use_id) ?? 'tool'
        functionResponses.push({
          functionResponse: {
            id: block.tool_use_id,
            name,
            response: { output: flattenToolResult(block.content) },
          },
        })
      } else if (block.type === 'text') {
        userParts.push({ text: block.text })
      } else if (block.type === 'image' && block.source.type === 'base64') {
        userParts.push({
          inlineData: {
            mimeType: block.source.media_type,
            data: block.source.data,
          },
        })
      } else if (block.type === 'document' && block.source.type === 'base64') {
        if (spec.capabilities.documents) {
          userParts.push({
            inlineData: {
              mimeType: block.source.media_type,
              data: block.source.data,
            },
          })
        } else {
          userParts.push({
            text: `[Attached document (${block.source.media_type}); binary documents are not supported inline by this model]`,
          })
        }
      }
    }

    pushContent(contents, 'user', [...functionResponses, ...userParts])
  }

  return contents
}

type GeminiFunctionDeclaration = {
  readonly name: string
  readonly description: string
  readonly parametersJsonSchema: Record<string, unknown>
}

const serializeGeminiTools = (
  tools: readonly ClientTool[]
): { readonly functionDeclarations: GeminiFunctionDeclaration[] }[] => {
  if (tools.length === 0) {
    return []
  }
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: sanitizeToolParameters(tool.input_schema),
      })),
    },
  ]
}

const serializeGeminiToolConfig = (
  choice: ToolChoice | undefined
):
  | {
      readonly functionCallingConfig: {
        readonly mode: 'AUTO' | 'ANY'
        readonly allowedFunctionNames?: readonly string[]
      }
    }
  | undefined => {
  if (!choice) {
    return undefined
  }
  if (choice.type === 'auto') {
    return { functionCallingConfig: { mode: 'AUTO' } }
  }
  if (choice.type === 'any') {
    return { functionCallingConfig: { mode: 'ANY' } }
  }
  return {
    functionCallingConfig: {
      mode: 'ANY',
      allowedFunctionNames: [choice.name],
    },
  }
}

/**
 * Builds a Gemini `generateContent` / `streamGenerateContent` request body.
 */
export const buildGeminiGenerateContentBody = (
  spec: ModelSpec,
  body: CreateMessageRequest
): Record<string, unknown> => {
  const tools = serializeGeminiTools(body.tools)
  const toolConfig = tools.length > 0 ? serializeGeminiToolConfig(body.tool_choice) : undefined
  const thinkingConfig = resolveGeminiThinkingConfig(spec, body.thinking)

  const generationConfig: Record<string, unknown> = {
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(body.max_tokens !== undefined ? { maxOutputTokens: body.max_tokens } : {}),
  }

  return {
    ...(body.system ? { systemInstruction: { parts: [{ text: body.system }] } } : {}),
    contents: serializeGeminiContents(spec, body.messages),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
  }
}
