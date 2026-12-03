import type { ModelSpec, ProviderId } from './models.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  ToolChoice,
  ToolResultBlockParam,
} from './types.js'

export type ChatCompletionsDialectId =
  | 'openai'
  | 'openrouter'
  | 'google'
  | 'xai'
  | 'groq'
  | 'mistral'
  | 'togetherai'
  | 'fireworks'
  | 'generic'

export type ChatCompletionsDialect = {
  readonly id: ChatCompletionsDialectId
  readonly tokenLimitField: 'max_completion_tokens' | 'max_tokens'
  readonly systemRole: 'developer-when-reasoning' | 'system'
  readonly reasoningWire: 'openai-effort' | 'openrouter' | 'google-openai' | 'compat-effort'
  readonly supportsStreamOptions: boolean
  readonly supportsInlinePdfFile: boolean
  readonly sendInProgressReasoningContent: boolean
}

const DIALECTS: Readonly<Record<ChatCompletionsDialectId, ChatCompletionsDialect>> = {
  openai: {
    id: 'openai',
    tokenLimitField: 'max_completion_tokens',
    systemRole: 'developer-when-reasoning',
    reasoningWire: 'openai-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: true,
    sendInProgressReasoningContent: false,
  },
  openrouter: {
    id: 'openrouter',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'openrouter',
    supportsStreamOptions: true,
    supportsInlinePdfFile: true,
    sendInProgressReasoningContent: false,
  },
  google: {
    id: 'google',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'google-openai',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: false,
  },
  xai: {
    id: 'xai',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: false,
  },
  groq: {
    id: 'groq',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: false,
  },
  mistral: {
    id: 'mistral',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: false,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: false,
  },
  togetherai: {
    id: 'togetherai',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: true,
  },
  fireworks: {
    id: 'fireworks',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: true,
  },
  generic: {
    id: 'generic',
    tokenLimitField: 'max_tokens',
    systemRole: 'system',
    reasoningWire: 'compat-effort',
    supportsStreamOptions: true,
    supportsInlinePdfFile: false,
    sendInProgressReasoningContent: true,
  },
}

const hostnameOf = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * Resolves the Chat Completions wire dialect from the configured provider id and base URL.
 */
export const resolveChatCompletionsDialect = (
  providerId: ProviderId,
  baseUrl: string
): ChatCompletionsDialect => {
  switch (providerId) {
    case 'openai':
      return DIALECTS.openai
    case 'openrouter':
      return DIALECTS.openrouter
    case 'google':
      return DIALECTS.google
    case 'xai':
      return DIALECTS.xai
    case 'groq':
      return DIALECTS.groq
    case 'mistral':
      return DIALECTS.mistral
    case 'togetherai':
      return DIALECTS.togetherai
    case 'fireworks-ai':
    case 'fireworks':
      return DIALECTS.fireworks
    default:
      break
  }

  const host = hostnameOf(baseUrl)
  if (host === 'api.openai.com') {
    return DIALECTS.openai
  }
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
    return DIALECTS.openrouter
  }
  if (host === 'generativelanguage.googleapis.com') {
    return DIALECTS.google
  }
  if (host === 'api.x.ai') {
    return DIALECTS.xai
  }
  if (host === 'api.groq.com') {
    return DIALECTS.groq
  }
  if (host === 'api.mistral.ai') {
    return DIALECTS.mistral
  }
  if (host === 'api.together.xyz') {
    return DIALECTS.togetherai
  }
  if (host === 'api.fireworks.ai') {
    return DIALECTS.fireworks
  }
  return DIALECTS.generic
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
}

const clampEffort = (requested: string, allowed: readonly string[]): string => {
  if (allowed.length === 0 || allowed.includes(requested)) {
    return requested
  }
  const targetRank = EFFORT_RANK[requested]
  if (targetRank === undefined) {
    return allowed[Math.floor(allowed.length / 2)] ?? requested
  }
  let best = allowed[0] ?? requested
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of allowed) {
    const rank = EFFORT_RANK[candidate]
    if (rank === undefined) {
      continue
    }
    const distance = Math.abs(rank - targetRank)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

/**
 * Resolves provider-specific reasoning wire fields for a Chat Completions request.
 * Effort levels always win over budget tokens; the two are never sent together.
 */
export const resolveChatCompletionsReasoning = (
  dialect: ChatCompletionsDialect,
  spec: ModelSpec,
  thinking: CreateMessageRequest['thinking']
): Record<string, unknown> => {
  if (!spec.capabilities.thinking || !thinking) {
    return {}
  }

  const levels = spec.reasoningLevels ?? []
  const offLevel = levels.find((level) => level.kind === 'off')
  const hasOff = offLevel !== undefined
  const supportsNoneEffort = offLevel?.kind === 'off' && offLevel.wire === 'none'
  const effortValues: string[] = []
  const budgetValues: number[] = []
  let hasOn = false

  for (const level of levels) {
    if (level.kind === 'effort') {
      effortValues.push(level.value)
    } else if (level.kind === 'budget') {
      budgetValues.push(level.tokens)
    } else if (level.kind === 'on') {
      hasOn = true
    }
  }

  if (thinking.type === 'disabled') {
    if (dialect.reasoningWire === 'openrouter') {
      return hasOff ? { reasoning: { enabled: false } } : {}
    }
    if (supportsNoneEffort) {
      return { reasoning_effort: 'none' }
    }
    if (dialect.reasoningWire === 'google-openai' && budgetValues.length > 0 && hasOff) {
      return { extra_body: { google: { thinking_config: { thinking_budget: 0 } } } }
    }
    return {}
  }

  // Enabled: effort always wins over budget_tokens, and the two are never mixed.
  if (effortValues.length > 0 || thinking.effort !== undefined) {
    const requested =
      thinking.effort ??
      (effortValues.includes('medium')
        ? 'medium'
        : effortValues[Math.floor(effortValues.length / 2)])
    if (!requested) {
      return {}
    }
    const effort = clampEffort(requested, effortValues)
    if (dialect.reasoningWire === 'openrouter') {
      return { reasoning: { effort } }
    }
    return { reasoning_effort: effort }
  }

  if (budgetValues.length > 0 || thinking.budget_tokens !== undefined) {
    const budget = thinking.budget_tokens ?? budgetValues[Math.floor(budgetValues.length / 2)]
    if (budget === undefined) {
      return {}
    }
    if (dialect.reasoningWire === 'openrouter') {
      return { reasoning: { max_tokens: budget } }
    }
    if (dialect.reasoningWire === 'google-openai') {
      return {
        extra_body: {
          google: { thinking_config: { thinking_budget: budget, include_thoughts: true } },
        },
      }
    }
    return {}
  }

  if (hasOn && dialect.reasoningWire === 'openrouter') {
    return { reasoning: { enabled: true } }
  }

  return {}
}

type OpenAIContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
  | {
      readonly type: 'file'
      readonly file: { readonly filename: string; readonly file_data: string }
    }

type OpenAIToolCall = {
  readonly id: string
  readonly type: 'function'
  readonly function: { readonly name: string; readonly arguments: string }
}

type OpenAIMessage =
  | { readonly role: 'system' | 'developer'; readonly content: string }
  | { readonly role: 'user'; readonly content: string | OpenAIContentPart[] }
  | {
      readonly role: 'assistant'
      readonly content: string | null
      readonly tool_calls?: OpenAIToolCall[]
      readonly reasoning_content?: string
    }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string }

type OpenAIToolDef = {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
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

export const serializeChatCompletionsMessages = (
  dialect: ChatCompletionsDialect,
  spec: ModelSpec,
  system: string,
  messages: readonly MessageParam[]
): OpenAIMessage[] => {
  const out: OpenAIMessage[] = []
  if (system) {
    const role =
      dialect.systemRole === 'developer-when-reasoning' && spec.capabilities.thinking
        ? 'developer'
        : 'system'
    out.push({ role, content: system })
  }

  for (const message of messages) {
    if (message.role === 'assistant') {
      const textParts: string[] = []
      const thinkingParts: string[] = []
      const toolCalls: OpenAIToolCall[] = []
      for (const block of message.content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text)
        } else if (block.type === 'thinking' && block.thinking) {
          thinkingParts.push(block.thinking)
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments:
                typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
            },
          })
        }
      }
      if (textParts.length === 0 && toolCalls.length === 0) {
        continue
      }
      const reasoningContent =
        dialect.sendInProgressReasoningContent && toolCalls.length > 0 && thinkingParts.length > 0
          ? thinkingParts.join('')
          : undefined
      out.push({
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
      })
      continue
    }

    if (typeof message.content === 'string') {
      out.push({ role: 'user', content: message.content })
      continue
    }

    // Tool results must be emitted as `role: 'tool'` messages before any trailing user content.
    const toolResults: ToolResultBlockParam[] = []
    const userParts: OpenAIContentPart[] = []
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.push(block)
      } else if (block.type === 'text') {
        userParts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.source.type === 'base64') {
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
        })
      } else if (block.type === 'document' && block.source.type === 'base64') {
        if (
          dialect.supportsInlinePdfFile &&
          spec.capabilities.documents &&
          block.source.media_type === 'application/pdf'
        ) {
          userParts.push({
            type: 'file',
            file: {
              filename: 'document.pdf',
              file_data: `data:${block.source.media_type};base64,${block.source.data}`,
            },
          })
        } else {
          userParts.push({
            type: 'text',
            text: `[Attached document (${block.source.media_type}); binary documents are not supported inline by this endpoint]`,
          })
        }
      }
    }

    for (const result of toolResults) {
      out.push({
        role: 'tool',
        tool_call_id: result.tool_use_id,
        content: flattenToolResult(result.content),
      })
    }

    if (userParts.length > 0) {
      if (userParts.length === 1 && userParts[0]?.type === 'text') {
        out.push({ role: 'user', content: userParts[0].text })
      } else {
        out.push({ role: 'user', content: userParts })
      }
    }
  }

  return out
}

const serializeOpenAITools = (tools: readonly ClientTool[]): OpenAIToolDef[] =>
  tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }))

const serializeOpenAIToolChoice = (
  choice: ToolChoice | undefined
): 'auto' | 'required' | { type: 'function'; function: { name: string } } | undefined => {
  if (!choice) {
    return undefined
  }
  if (choice.type === 'auto') {
    return 'auto'
  }
  if (choice.type === 'any') {
    return 'required'
  }
  return { type: 'function', function: { name: choice.name } }
}

export const buildChatCompletionsBody = (
  dialect: ChatCompletionsDialect,
  spec: ModelSpec,
  body: CreateMessageRequest
): Record<string, unknown> => {
  const tools = serializeOpenAITools(body.tools)
  const toolChoice = tools.length > 0 ? serializeOpenAIToolChoice(body.tool_choice) : undefined
  const reasoningFields = resolveChatCompletionsReasoning(dialect, spec, body.thinking)

  return {
    model: body.model,
    messages: serializeChatCompletionsMessages(dialect, spec, body.system, body.messages),
    stream: true,
    ...(dialect.supportsStreamOptions ? { stream_options: { include_usage: true } } : {}),
    ...(body.max_tokens !== undefined ? { [dialect.tokenLimitField]: body.max_tokens } : {}),
    ...reasoningFields,
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  }
}
