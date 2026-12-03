import type { ModelSpec } from './models.js'
import {
  clampEffort,
  decodeGeminiInteractionsSignature,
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

const INTERACTIONS_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const

type InteractionsThinkingLevel = (typeof INTERACTIONS_THINKING_LEVELS)[number]

const normalizeInteractionsEffort = (raw: string): string => {
  const lower = raw.trim().toLowerCase()
  return lower === 'max' ? 'xhigh' : lower
}

const mapBudgetToInteractionsLevel = (budget: number): InteractionsThinkingLevel => {
  if (budget <= 4096) {
    return 'low'
  }
  if (budget <= 16_384) {
    return 'medium'
  }
  return 'high'
}

export type InteractionsReasoningConfig = {
  readonly thinking_level?: InteractionsThinkingLevel
  readonly thinking_summaries?: 'auto' | 'none'
}

/**
 * Resolves Gemini Interactions API `generation_config` thinking fields.
 * Interactions uses `thinking_level` exclusively (never `thinking_budget`); effort always wins.
 */
export const resolveGeminiInteractionsReasoning = (
  spec: ModelSpec,
  thinking: CreateMessageRequest['thinking']
): InteractionsReasoningConfig => {
  if (!spec.capabilities.thinking || !thinking) {
    return {}
  }

  const levels = spec.reasoningLevels ?? []
  const effortValues: InteractionsThinkingLevel[] = []
  const budgetValues: number[] = []

  for (const level of levels) {
    if (level.kind === 'effort') {
      const normalized = normalizeInteractionsEffort(level.value)
      if (
        (INTERACTIONS_THINKING_LEVELS as readonly string[]).includes(normalized) &&
        !(effortValues as readonly string[]).includes(normalized)
      ) {
        effortValues.push(normalized as InteractionsThinkingLevel)
      }
    } else if (level.kind === 'budget') {
      budgetValues.push(level.tokens)
    }
  }

  if (thinking.type === 'disabled') {
    if (effortValues.includes('minimal')) {
      return { thinking_level: 'minimal', thinking_summaries: 'none' }
    }
    return { thinking_summaries: 'none' }
  }

  // Enabled: effort levels always win over budget_tokens.
  if (effortValues.length > 0 || thinking.effort !== undefined) {
    const requested = thinking.effort
      ? normalizeInteractionsEffort(thinking.effort)
      : effortValues.includes('medium')
        ? 'medium'
        : (effortValues[Math.floor(effortValues.length / 2)] ?? 'medium')
    const allowed: readonly string[] =
      effortValues.length > 0 ? effortValues : INTERACTIONS_THINKING_LEVELS
    const clamped = clampEffort(requested, allowed) as InteractionsThinkingLevel
    return { thinking_level: clamped, thinking_summaries: 'auto' }
  }

  if (budgetValues.length > 0 || thinking.budget_tokens !== undefined) {
    const budget = thinking.budget_tokens ?? budgetValues[Math.floor(budgetValues.length / 2)]
    if (budget !== undefined) {
      return {
        thinking_level: mapBudgetToInteractionsLevel(budget),
        thinking_summaries: 'auto',
      }
    }
  }

  return { thinking_summaries: 'auto' }
}

type InteractionsContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mime_type: string }
  | { readonly type: 'document'; readonly data: string; readonly mime_type: string }

type InteractionsStep =
  | { readonly type: 'user_input'; readonly content: InteractionsContentPart[] }
  | {
      readonly type: 'model_output'
      readonly content: { readonly type: 'text'; readonly text: string }[]
    }
  | {
      readonly type: 'thought'
      readonly signature: string
      readonly summary?: { readonly type: 'text'; readonly text: string }[]
    }
  | {
      readonly type: 'function_call'
      readonly id: string
      readonly name: string
      readonly arguments: Record<string, unknown>
    }
  | {
      readonly type: 'function_result'
      readonly call_id: string
      readonly name?: string
      readonly result: string
    }

type InteractionsToolDef = {
  readonly type: 'function'
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

type InteractionsToolChoice =
  | 'auto'
  | 'any'
  | { readonly allowed_tools: { readonly mode: 'any'; readonly tools: readonly string[] } }

const flattenToolResult = (content: ToolResultBlockParam['content']): string => {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

const toArgumentsObject = (input: unknown): Record<string, unknown> => {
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

/**
 * Serializes canonical `MessageParam[]` into stateless Gemini Interactions `Step[]` entries.
 */
export const serializeGeminiInteractionsInput = (
  spec: ModelSpec,
  messages: readonly MessageParam[]
): InteractionsStep[] => {
  const steps: InteractionsStep[] = []
  const toolNameById = new Map<string, string>()

  for (const message of messages) {
    if (message.role === 'assistant') {
      let pendingText: string[] = []
      const flushAssistantText = () => {
        if (pendingText.length === 0) {
          return
        }
        steps.push({
          type: 'model_output',
          content: [{ type: 'text', text: pendingText.join('') }],
        })
        pendingText = []
      }

      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text) {
            pendingText.push(block.text)
          }
          continue
        }
        flushAssistantText()
        if (block.type === 'thinking') {
          const sig = decodeGeminiInteractionsSignature(block.signature)
          if (sig) {
            steps.push({
              type: 'thought',
              signature: sig,
              ...(block.thinking.trim()
                ? { summary: [{ type: 'text', text: block.thinking }] }
                : {}),
            })
          }
        } else if (block.type === 'tool_use') {
          toolNameById.set(block.id, block.name)
          steps.push({
            type: 'function_call',
            id: block.id,
            name: block.name,
            arguments: toArgumentsObject(block.input),
          })
        }
      }
      flushAssistantText()
      continue
    }

    if (typeof message.content === 'string') {
      steps.push({
        type: 'user_input',
        content: [{ type: 'text', text: message.content }],
      })
      continue
    }

    const toolResults: ToolResultBlockParam[] = []
    const userParts: InteractionsContentPart[] = []
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.push(block)
      } else if (block.type === 'text') {
        userParts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.source.type === 'base64') {
        userParts.push({
          type: 'image',
          data: block.source.data,
          mime_type: block.source.media_type,
        })
      } else if (block.type === 'document' && block.source.type === 'base64') {
        if (spec.capabilities.documents) {
          userParts.push({
            type: 'document',
            data: block.source.data,
            mime_type: block.source.media_type,
          })
        } else {
          userParts.push({
            type: 'text',
            text: `[Attached document (${block.source.media_type}); binary documents are not supported inline by this model]`,
          })
        }
      }
    }

    for (const result of toolResults) {
      const name = toolNameById.get(result.tool_use_id)
      steps.push({
        type: 'function_result',
        call_id: result.tool_use_id,
        ...(name ? { name } : {}),
        result: flattenToolResult(result.content),
      })
    }

    if (userParts.length > 0) {
      steps.push({
        type: 'user_input',
        content: userParts,
      })
    }
  }

  return steps
}

const serializeInteractionsTools = (tools: readonly ClientTool[]): InteractionsToolDef[] =>
  tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: sanitizeToolParameters(tool.input_schema),
  }))

const serializeInteractionsToolChoice = (
  choice: ToolChoice | undefined
): InteractionsToolChoice | undefined => {
  if (!choice) {
    return undefined
  }
  if (choice.type === 'auto') {
    return 'auto'
  }
  if (choice.type === 'any') {
    return 'any'
  }
  return { allowed_tools: { mode: 'any', tools: [choice.name] } }
}

/**
 * Builds a stateless (`store: false`) Gemini Interactions API request body.
 */
export const buildGeminiInteractionsBody = (
  spec: ModelSpec,
  body: CreateMessageRequest
): Record<string, unknown> => {
  const tools = serializeInteractionsTools(body.tools)
  const toolChoice =
    tools.length > 0 ? serializeInteractionsToolChoice(body.tool_choice) : undefined
  const reasoning = resolveGeminiInteractionsReasoning(spec, body.thinking)

  const generationConfig: Record<string, unknown> = {
    ...(reasoning.thinking_level !== undefined ? { thinking_level: reasoning.thinking_level } : {}),
    ...(reasoning.thinking_summaries !== undefined
      ? { thinking_summaries: reasoning.thinking_summaries }
      : {}),
    ...(body.max_tokens !== undefined ? { max_output_tokens: body.max_tokens } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  }

  return {
    model: stripGeminiModelPrefix(body.model),
    ...(body.system ? { system_instruction: body.system } : {}),
    input: serializeGeminiInteractionsInput(spec, body.messages),
    stream: true,
    store: false,
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  }
}
