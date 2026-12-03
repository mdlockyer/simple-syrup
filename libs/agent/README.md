# `@deepseek-chat/lib-agent`

Domain-free, provider-neutral protocol primitives for streaming Messages and Chat Completions APIs:
canonical wire types, `ModelProvider` + `ModelSpec` capability contracts, the DeepSeek, Anthropic
Messages, and OpenAI Chat Completions provider adapters, SSE decoding, event parsing, error
classification, stateless HTTP helpers, and the pure stream-event reducer. It holds no agent loop,
concurrency control, timers beyond per-request HTTP timeouts, storage, or UI — each slice builds its
own runtime loop on top of these parts.

## API

| Export                                                              | Meaning                                                                                                                                      |
| :------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelProvider`, `ProviderAttachmentPort`                           | Provider-neutral streaming message transport + optional remote file upload capability.                                                       |
| `ModelSpec`, `ModelCapabilities`, `ModelId`, `ProviderId`           | Explicit model metadata (context window, max output tokens, reasoning levels, capabilities) and widened string model/provider identifiers.   |
| `createDeepSeekProvider(config)`                                    | DeepSeek adapter implementing `ModelProvider` over `/anthropic/v1/messages` + `/anthropic/v1/files` (isolating DeepSeek quirks).             |
| `createAnthropicProvider(deps)`                                     | Anthropic Messages adapter (`/v1/messages`) with adaptive/effort vs budget reasoning, prompt caching, and output-token safety.               |
| `createOpenAICompatProvider(deps)`                                  | Chat Completions adapter (`/v1/chat/completions`) with provider dialects (OpenAI, OpenRouter, Google, Mistral, xAI, Groq, Together, custom). |
| `createProviderRouter(deps)`                                        | Routes requests between the primary provider and an active BYOK provider, rewriting public/wire model IDs cleanly.                           |
| `DEEPSEEK_MODELS`, `DEFAULT_DEEPSEEK_MODEL`, `resolveModelSpec`     | Built-in DeepSeek model spec (`deepseek-flash`: 1M context, 384K max output) and safe fallback lookup for custom model IDs.                  |
| `request(fetch, url, init, timeoutMs?)`                             | Low-level HTTP helper with optional timeout and external abort pass-through.                                                                 |
| `readMessagesEventStream(res, signal?)`                             | Validates `text/event-stream` response and yields parsed `MessageStreamEvent`s.                                                              |
| `ApiError`, `ApiErrorKind`, `ApiErrorCondition`                     | Structured failure (`http`, `stream`, `network`, `interrupted`, `protocol`) and normalized error conditions incl. `contextOverflow`.         |
| `classifyStatus`, `classifyApiError`, `isRetryableApiError`         | Provider-neutral classifiers (`unauthorized`, `insufficientBalance`, `contextOverflow`, `payloadTooLarge`, `rateLimited`, `serverBusy`).     |
| `ServerSentEventDecoder`, `readServerSentEvents`                    | WHATWG-compliant SSE byte-stream decoder.                                                                                                    |
| `readMessageEvent`                                                  | Validates and normalizes parsed SSE JSON payloads into canonical `MessageStreamEvent \| null` (handling partial usage deltas).               |
| `Transcript`, `Block`, `emptyTranscript()`, `applyEvent(t, e, now)` | Pure stream-event reducer that folds `MessageStreamEvent`s into a `Transcript` (merging partial `message_delta.usage`).                      |

## Guarantees

1. **Chunk-boundary invariance.** Splitting the same SSE byte stream (Messages or Chat Completions)
   at any byte boundaries yields the exact same sequence of events and the exact same reduced
   `Transcript`.
2. **Dialect-isolated wire contracts.** Canonical requests emit only standard `user` / `assistant`
   roles, `text` / `thinking` / `image` / `document` / `tool_use` / `tool_result` blocks, and zero
   proprietary extensions. Provider wire quirks (DeepSeek Files API, Anthropic adaptive thinking,
   OpenAI `max_completion_tokens` / `developer` role / inline PDF `file` parts, OpenRouter
   `reasoning` object + `reasoning_details`, Google `extra_body.google.thinking_config` + index-less
   parallel tool calls, Mistral omitting `stream_options`, compat `reasoning_content` tool-loop
   replay) live strictly inside provider adapters. Effort reasoning levels always win over
   `budget_tokens` and the two are never mixed.
3. **Buffered tool calls & typed protocol errors.** Chat Completions tool calls buffer until
   `function.name` arrives and isolate parallel calls by `id` even when `index` is missing or
   reused. Non-2xx responses become `ApiError('http', …)`; non-`text/event-stream` responses become
   `ApiError('protocol', …)`; SSE error frames become `ApiError('stream', …)`; streams ending
   without `message_stop` (Messages) or without `finish_reason` / `[DONE]` (Chat Completions) become
   `ApiError('interrupted', '')`; timeouts become `ApiError('network', …)` with `timedOut: true`,
   while caller aborts propagate unchanged.
4. **Pure reduction.** `applyEvent` never mutates its input `Transcript`, blocks, or index map.
   Malformed `tool_use` JSON is preserved in `inputJson` rather than throwing.
5. **No runtime loop.** This library never executes tools, schedules retries, or manages agent
   lifecycles.
