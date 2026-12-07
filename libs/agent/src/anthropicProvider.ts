import type { HttpFetch } from '@simple-syrup/spine/ports'
import { readMessagesEventStream, request } from './client.js'
import { classifyApiError } from './errors.js'
import { resolveModelSpec, type ModelId, type ModelSpec, type ProviderId } from './models.js'
import type { ModelProvider } from './provider.js'
import { isForeignReasoningSignature } from './reasoningEffort.js'
import type {
  ClientTool,
  CreateMessageRequest,
  MessageParam,
  ToolResultBlockParam,
} from './types.js'

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_TOKENS_FALLBACK = 16_384
const SAFE_COMPACT_OUTPUT_CAP = 64_000
const MAX_STREAMING_TOKENS_CAP = 128_000
const MIN_BUDGET_OUTPUT_HEADROOM = 16_384
const DEFAULT_FALLBACK_BUDGET_TOKENS = 8_192

type AnthropicThinkingWire =
  | { readonly type: 'adaptive'; readonly display?: 'summarized' }
  | { readonly type: 'enabled'; readonly budget_tokens?: number }

const defaultBudgetFromSpec = (spec: ModelSpec, maxTokens: number): number => {
  const budgetStops =
    spec.reasoningLevels
      ?.filter(
        (level): level is { readonly kind: 'budget'; readonly tokens: number } =>
          level.kind === 'budget'
      )
      .map((level) => level.tokens) ?? []
  if (budgetStops.length > 0) {
    return budgetStops[Math.floor(budgetStops.length / 2)] ?? DEFAULT_FALLBACK_BUDGET_TOKENS
  }
  return Math.min(DEFAULT_FALLBACK_BUDGET_TOKENS, Math.max(1024, Math.floor(maxTokens / 2)))
}

const resolveAnthropicThinkingAndTokens = (
  spec: ModelSpec,
  body: CreateMessageRequest,
  isAnthropicTarget: boolean
): {
  readonly maxTokens: number
  readonly thinking: AnthropicThinkingWire | undefined
  readonly outputConfig: { readonly effort: string } | undefined
} => {
  const specOutput = spec.maxOutputTokens > 0 ? spec.maxOutputTokens : DEFAULT_MAX_TOKENS_FALLBACK
  const cappedSpecOutput = Math.min(specOutput, MAX_STREAMING_TOKENS_CAP)
  const streamingCap =
    spec.contextWindow >= cappedSpecOutput * 2 ? MAX_STREAMING_TOKENS_CAP : SAFE_COMPACT_OUTPUT_CAP
  const effectiveCap = Math.min(cappedSpecOutput, streamingCap)
  const baseMaxTokens = body.max_tokens ?? effectiveCap

  if (!spec.capabilities.thinking || body.thinking?.type !== 'enabled') {
    return { maxTokens: baseMaxTokens, thinking: undefined, outputConfig: undefined }
  }

  const levels = spec.reasoningLevels
  const hasEffortLevels = levels?.some((level) => level.kind === 'effort') ?? false
  const hasBudgetLevels =
    !hasEffortLevels && (levels?.some((level) => level.kind === 'budget') ?? false)
  const hasToggleOnly =
    !hasEffortLevels && !hasBudgetLevels && (levels?.some((level) => level.kind === 'on') ?? false)

  // Effort / adaptive reasoning always wins over budget_tokens; never mix the two.
  if (hasEffortLevels || body.thinking.effort !== undefined) {
    return {
      maxTokens: baseMaxTokens,
      thinking: isAnthropicTarget
        ? { type: 'adaptive', display: 'summarized' }
        : { type: 'adaptive' },
      outputConfig: body.thinking.effort ? { effort: body.thinking.effort } : undefined,
    }
  }

  // Explicit toggle-only Messages models (e.g. MiniMax M3) do not want synthetic budget_tokens.
  if (hasToggleOnly && body.thinking.budget_tokens === undefined) {
    return {
      maxTokens: baseMaxTokens,
      thinking: { type: 'enabled' },
      outputConfig: undefined,
    }
  }

  // Budget-only models (e.g. Haiku 4.5) or unlisted legacy Claude models without effort levels.
  const requestedBudget =
    hasBudgetLevels || body.thinking.budget_tokens !== undefined
      ? (body.thinking.budget_tokens ?? defaultBudgetFromSpec(spec, baseMaxTokens))
      : defaultBudgetFromSpec(spec, baseMaxTokens)
  const maxTokens =
    body.max_tokens !== undefined
      ? body.max_tokens
      : Math.min(specOutput, Math.max(baseMaxTokens, requestedBudget + MIN_BUDGET_OUTPUT_HEADROOM))
  const budgetTokens = Math.min(requestedBudget, Math.max(1024, maxTokens - 1024))
  return {
    maxTokens,
    thinking: { type: 'enabled', budget_tokens: budgetTokens },
    outputConfig: undefined,
  }
}

const flattenToolResultContent = (content: ToolResultBlockParam['content']): string => {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

const isReplayableAnthropicSignature = (signature: string | undefined): boolean =>
  typeof signature === 'string' &&
  signature.trim().length > 0 &&
  !isForeignReasoningSignature(signature)

const serializeAnthropicMessages = (
  messages: readonly MessageParam[],
  supportsDeferredTools: boolean
): MessageParam[] => {
  const out: MessageParam[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      const content = message.content.filter(
        (block) => block.type !== 'thinking' || isReplayableAnthropicSignature(block.signature)
      )
      if (content.length === 0) {
        continue
      }
      out.push({ role: 'assistant', content })
      continue
    }
    if (typeof message.content === 'string') {
      out.push(message)
      continue
    }
    out.push({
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
    })
  }
  return out
}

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
  readonly allowEmptyKey?: boolean
  readonly anthropicVersion?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly billingUrl?: string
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
    isConfigured: () => Boolean(deps.allowEmptyKey || deps.getApiKey()?.trim()),
    modelSpec,
    classifyError: classifyApiError,
    ...(deps.billingUrl ? { billingUrl: deps.billingUrl } : {}),
    streamMessage: async function* (body: CreateMessageRequest, signal: AbortSignal) {
      const spec = modelSpec(body.model)
      const supportsDeferred = Boolean(spec.capabilities.deferredTools)
      const isAnthropicTarget =
        providerId === 'anthropic' ||
        baseUrl.includes('api.anthropic.com') ||
        /^claude[-_]/i.test(body.model)
      const { maxTokens, thinking, outputConfig } = resolveAnthropicThinkingAndTokens(
        spec,
        body,
        isAnthropicTarget
      )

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
        ...(outputConfig ? { output_config: outputConfig } : {}),
        stream: true,
      }

      const apiKey = deps.getApiKey()?.trim() ?? ''
      const response = await request(deps.fetch, messagesUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(apiKey ? { 'x-api-key': apiKey } : {}),
          'anthropic-version': version,
          // Requests leave the app with an Origin header (the webview's, or the one the desktop
          // HTTP plugin always adds), so Anthropic treats them as browser requests and answers
          // 401 unless this is set, even for a valid key.
          'anthropic-dangerous-direct-browser-access': 'true',
          ...(deps.extraHeaders ?? {}),
        },
        body: JSON.stringify(wireBody),
        signal,
      })
      yield* readMessagesEventStream(response, signal)
    },
  }
}
