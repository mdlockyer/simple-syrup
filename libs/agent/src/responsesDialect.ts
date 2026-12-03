import type { ModelSpec, ProviderId } from './models.js'
import { clampEffort, decodeResponsesReasoningSignature } from './reasoningEffort.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  ToolChoice,
  ToolResultBlockParam,
} from './types.js'

export type ResponsesDialectId = 'openai' | 'azure' | 'xai' | 'openrouter' | 'generic'

export type ResponsesDialect = {
  readonly id: ResponsesDialectId
  readonly supportsEncryptedReasoning: boolean
  readonly supportsReasoningSummary: boolean
  readonly supportsInlinePdfFile: boolean
}

const DIALECTS: Readonly<Record<ResponsesDialectId, ResponsesDialect>> = {
  openai: {
    id: 'openai',
    supportsEncryptedReasoning: true,
    supportsReasoningSummary: true,
    supportsInlinePdfFile: true,
  },
  azure: {
    id: 'azure',
    supportsEncryptedReasoning: true,
    supportsReasoningSummary: true,
    supportsInlinePdfFile: true,
  },
  xai: {
    id: 'xai',
    supportsEncryptedReasoning: true,
    supportsReasoningSummary: false,
    supportsInlinePdfFile: false,
  },
  openrouter: {
    id: 'openrouter',
    supportsEncryptedReasoning: false,
    supportsReasoningSummary: true,
    supportsInlinePdfFile: true,
  },
  generic: {
    id: 'generic',
    supportsEncryptedReasoning: false,
    supportsReasoningSummary: false,
    supportsInlinePdfFile: false,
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
 * Resolves the Responses API wire dialect from the configured provider id and base URL.
 */
export const resolveResponsesDialect = (
  providerId: ProviderId,
  baseUrl: string
): ResponsesDialect => {
  switch (providerId) {
    case 'openai':
      return DIALECTS.openai
    case 'azure':
      return DIALECTS.azure
    case 'xai':
      return DIALECTS.xai
    case 'openrouter':
      return DIALECTS.openrouter
    default:
      break
  }

  const host = hostnameOf(baseUrl)
  if (host === 'api.openai.com') {
    return DIALECTS.openai
  }
  if (host.endsWith('.openai.azure.com') || host.endsWith('.cognitiveservices.azure.com')) {
    return DIALECTS.azure
  }
  if (host === 'api.x.ai') {
    return DIALECTS.xai
  }
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
    return DIALECTS.openrouter
  }
  return DIALECTS.generic
}

export type ResponsesReasoningOptions = {
  readonly disableSummary?: boolean
}

export type ResolvedResponsesReasoning = {
  readonly reasoning?: { readonly effort: string; readonly summary?: 'auto' }
  readonly includeEncrypted: boolean
}

/**
 * Resolves Responses API `reasoning` and `include` fields.
 * Effort levels always win over `budget_tokens`; `budget_tokens` is never sent on `/v1/responses`.
 */
export const resolveResponsesReasoning = (
  dialect: ResponsesDialect,
  spec: ModelSpec,
  thinking: CreateMessageRequest['thinking'],
  options: ResponsesReasoningOptions = {}
): ResolvedResponsesReasoning => {
  if (!spec.capabilities.thinking || !thinking) {
    return { includeEncrypted: false }
  }

  const levels = spec.reasoningLevels ?? []
  const offLevel = levels.find((level) => level.kind === 'off')
  const supportsNoneEffort = offLevel?.kind === 'off' && offLevel.wire === 'none'
  const effortValues: string[] = []
  for (const level of levels) {
    if (level.kind === 'effort') {
      effortValues.push(level.value)
    }
  }

  if (thinking.type === 'disabled') {
    if (supportsNoneEffort) {
      return {
        reasoning: { effort: 'none' },
        includeEncrypted: false,
      }
    }
    return { includeEncrypted: false }
  }

  const requested =
    thinking.effort ??
    (effortValues.includes('medium') ? 'medium' : effortValues[Math.floor(effortValues.length / 2)])
  const effort = requested ? clampEffort(requested, effortValues) : undefined
  const wantSummary =
    dialect.supportsReasoningSummary &&
    !options.disableSummary &&
    effort !== 'none' &&
    !/^o1(?:$|-)/i.test(spec.id)

  if (!effort) {
    return {
      ...(wantSummary ? { reasoning: { effort: 'medium', summary: 'auto' } } : {}),
      includeEncrypted: dialect.supportsEncryptedReasoning,
    }
  }

  return {
    reasoning: {
      effort,
      ...(wantSummary ? { summary: 'auto' as const } : {}),
    },
    includeEncrypted: dialect.supportsEncryptedReasoning && effort !== 'none',
  }
}

type ResponsesUserContentPart =
  | { readonly type: 'input_text'; readonly text: string }
  | { readonly type: 'input_image'; readonly image_url: string }
  | { readonly type: 'input_file'; readonly filename: string; readonly file_data: string }

type ResponsesAssistantContentPart = {
  readonly type: 'output_text'
  readonly text: string
}

type ResponsesInputItem =
  | {
      readonly type: 'message'
      readonly role: 'user'
      readonly content: ResponsesUserContentPart[]
    }
  | {
      readonly type: 'message'
      readonly role: 'assistant'
      readonly content: ResponsesAssistantContentPart[]
    }
  | {
      readonly type: 'reasoning'
      readonly summary: { readonly type: 'summary_text'; readonly text: string }[]
      readonly encrypted_content: string
    }
  | {
      readonly type: 'function_call'
      readonly call_id: string
      readonly name: string
      readonly arguments: string
    }
  | {
      readonly type: 'function_call_output'
      readonly call_id: string
      readonly output: string
    }

type ResponsesToolDef = {
  readonly type: 'function'
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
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

export const serializeResponsesInput = (
  dialect: ResponsesDialect,
  spec: ModelSpec,
  messages: readonly MessageParam[]
): ResponsesInputItem[] => {
  const out: ResponsesInputItem[] = []

  for (const message of messages) {
    if (message.role === 'assistant') {
      let pendingText: string[] = []
      const flushAssistantText = () => {
        if (pendingText.length === 0) {
          return
        }
        out.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: pendingText.join('') }],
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
          const encrypted = decodeResponsesReasoningSignature(block.signature)
          if (encrypted) {
            out.push({
              type: 'reasoning',
              summary: block.thinking.trim()
                ? [{ type: 'summary_text', text: block.thinking }]
                : [],
              encrypted_content: encrypted,
            })
          }
        } else if (block.type === 'tool_use') {
          out.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments:
              typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
          })
        }
      }
      flushAssistantText()
      continue
    }

    if (typeof message.content === 'string') {
      out.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: message.content }],
      })
      continue
    }

    const toolResults: ToolResultBlockParam[] = []
    const userParts: ResponsesUserContentPart[] = []
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.push(block)
      } else if (block.type === 'text') {
        userParts.push({ type: 'input_text', text: block.text })
      } else if (block.type === 'image' && block.source.type === 'base64') {
        userParts.push({
          type: 'input_image',
          image_url: `data:${block.source.media_type};base64,${block.source.data}`,
        })
      } else if (block.type === 'document' && block.source.type === 'base64') {
        if (
          dialect.supportsInlinePdfFile &&
          spec.capabilities.documents &&
          block.source.media_type === 'application/pdf'
        ) {
          userParts.push({
            type: 'input_file',
            filename: 'document.pdf',
            file_data: `data:${block.source.media_type};base64,${block.source.data}`,
          })
        } else {
          userParts.push({
            type: 'input_text',
            text: `[Attached document (${block.source.media_type}); binary documents are not supported inline by this endpoint]`,
          })
        }
      }
    }

    for (const result of toolResults) {
      out.push({
        type: 'function_call_output',
        call_id: result.tool_use_id,
        output: flattenToolResult(result.content),
      })
    }

    if (userParts.length > 0) {
      out.push({
        type: 'message',
        role: 'user',
        content: userParts,
      })
    }
  }

  return out
}

const serializeResponsesTools = (tools: readonly ClientTool[]): ResponsesToolDef[] =>
  tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.input_schema,
  }))

const serializeResponsesToolChoice = (
  choice: ToolChoice | undefined
): 'auto' | 'required' | { readonly type: 'function'; readonly name: string } | undefined => {
  if (!choice) {
    return undefined
  }
  if (choice.type === 'auto') {
    return 'auto'
  }
  if (choice.type === 'any') {
    return 'required'
  }
  return { type: 'function', name: choice.name }
}

const MIN_RESPONSES_MAX_OUTPUT_TOKENS = 16

export const buildResponsesBody = (
  dialect: ResponsesDialect,
  spec: ModelSpec,
  body: CreateMessageRequest,
  options: ResponsesReasoningOptions = {}
): Record<string, unknown> => {
  const tools = serializeResponsesTools(body.tools)
  const toolChoice = tools.length > 0 ? serializeResponsesToolChoice(body.tool_choice) : undefined
  const { reasoning, includeEncrypted } = resolveResponsesReasoning(
    dialect,
    spec,
    body.thinking,
    options
  )

  return {
    model: body.model,
    ...(body.system ? { instructions: body.system } : {}),
    input: serializeResponsesInput(dialect, spec, body.messages),
    stream: true,
    store: false,
    ...(includeEncrypted ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(body.max_tokens !== undefined
      ? { max_output_tokens: Math.max(MIN_RESPONSES_MAX_OUTPUT_TOKENS, body.max_tokens) }
      : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  }
}
