import type { HttpFetch } from '@deepseek-chat/spine/ports'
import { readMessagesEventStream, request } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  ToolResultBlockParam,
} from './types.js'

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_TOKENS_CAP = 16_384

const flattenToolResultContent = (content: ToolResultBlockParam['content']): string => {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

const serializeAnthropicMessages = (
  messages: readonly MessageParam[],
  supportsDeferredTools: boolean
): MessageParam[] =>
  messages.map((message) => {
    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        content: message.content.filter(
          (block) => block.type !== 'thinking' || typeof block.signature === 'string'
        ),
      }
    }
    if (typeof message.content === 'string') {
      return message
    }
    return {
      role: 'user',
      content: message.content.map((block) => {
        if (
          block.type === 'tool_result' &&
          Array.isArray(block.content) &&
          !supportsDeferredTools
        ) {
          return {
            type: 'tool_result',
            tool_use_id: block.tool_use_id,
            content: flattenToolResultContent(block.content),
          }
        }
        return block
      }),
    }
  })

const serializeAnthropicTools = (
  tools: readonly ClientTool[],
  supportsDeferredTools: boolean
): ClientTool[] => {
  if (supportsDeferredTools) {
    return [...tools]
  }
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,
  }))
}

const normalizeBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/+$/, '')

export type AnthropicProviderDeps = {
  readonly id?: ProviderId
  readonly label?: string
  readonly baseUrl: string
  readonly fetch: HttpFetch
  readonly getApiKey: () => string | null
  readonly models: readonly ModelSpec[]
  readonly defaultModel?: ModelId
  readonly anthropicVersion?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
}

/**
 * Creates a `ModelProvider` backed by the Anthropic Messages API (`/v1/messages`).
 * Supports Anthropic directly as well as Anthropic-compatible third-party endpoints.
 */
export const createAnthropicProvider = (deps: AnthropicProviderDeps): ModelProvider => {
  const providerId = deps.id ?? 'anthropic'
  const label = deps.label ?? 'Anthropic'
  const baseUrl = normalizeBaseUrl(deps.baseUrl)
  const messagesUrl = baseUrl.endsWith('/messages')
    ? baseUrl
    : baseUrl.endsWith('/v1')
      ? `${baseUrl}/messages`
      : `${baseUrl}/v1/messages`
  const version = deps.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION

  const modelSpec = (modelId: string): ModelSpec =>
    resolveModelSpec(deps.models, providerId, modelId)

  return {
    id: providerId,
    label,
    defaultModel: deps.defaultModel ?? deps.models[0]?.id ?? '',
    models: deps.models,
    isConfigured: () => Boolean(deps.getApiKey()?.trim()),
    modelSpec,
    classifyError: classifyApiError,
    streamMessage: async function* (body: CreateMessageRequest, signal: AbortSignal) {
      const spec = modelSpec(body.model)
      const supportsDeferred = Boolean(spec.capabilities.deferredTools)
      const requestedBudget =
        body.thinking?.type === 'enabled' && spec.capabilities.thinking
          ? body.thinking.budget_tokens
          : undefined
      const baseMaxTokens =
        body.max_tokens ??
        Math.min(spec.maxOutputTokens || DEFAULT_MAX_TOKENS_CAP, DEFAULT_MAX_TOKENS_CAP)
      const maxTokens =
        requestedBudget !== undefined
          ? Math.min(
              spec.maxOutputTokens || Math.max(baseMaxTokens, requestedBudget + 4096),
              Math.max(baseMaxTokens, requestedBudget + 4096)
            )
          : baseMaxTokens

      const thinking =
        body.thinking?.type === 'enabled' && spec.capabilities.thinking
          ? {
              type: 'enabled' as const,
              budget_tokens: Math.min(
                requestedBudget ?? Math.max(1024, Math.floor(maxTokens / 2)),
                Math.max(1024, maxTokens - 1024)
              ),
            }
          : undefined

      const systemPayload =
        spec.capabilities.promptCaching && body.system
          ? [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }]
          : body.system

      const serializedTools = serializeAnthropicTools(body.tools, supportsDeferred)
      const wireBody: Record<string, unknown> = {
        model: body.model,
        max_tokens: maxTokens,
        ...(systemPayload ? { system: systemPayload } : {}),
        messages: serializeAnthropicMessages(body.messages, supportsDeferred),
        ...(serializedTools.length > 0 ? { tools: serializedTools } : {}),
        ...(body.tool_choice && serializedTools.length > 0
          ? { tool_choice: body.tool_choice }
          : {}),
        ...(thinking ? { thinking } : {}),
        ...(body.thinking?.type === 'enabled' && body.thinking.effort && spec.capabilities.thinking
          ? { output_config: { effort: body.thinking.effort } }
          : {}),
        stream: true,
      }

      const apiKey = deps.getApiKey()?.trim() ?? ''
      const response = await request(deps.fetch, messagesUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'x-api-key': apiKey,
          'anthropic-version': version,
          ...(deps.extraHeaders ?? {}),
        },
        body: JSON.stringify(wireBody),
        signal,
      })
      yield* readMessagesEventStream(response, signal)
    },
  }
}
