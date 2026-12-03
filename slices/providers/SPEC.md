# SPEC: `slices/providers` (opt-in BYOK multi-provider support)

## Purpose

Owns opt-in Bring-Your-Own-Key (BYOK) multi-provider configuration, `models.dev` catalog caching and
mapping, key-prefix auto-detection and zero-cost verification, custom/local endpoint probing,
Settings → API Keys BYOK drill-in views, and the composer `ModelPicker` pill.

Hidden behind `chat-demo:byok-enabled` (`false` by default) so the default DeepSeek path has zero
UI, state, or network changes.

## Public entrypoint

`createProvidersSlice(deps)` returns:

| Member                                                   | Meaning                                                                                                |
| :------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `getState()` / `subscribe` / `useState()`                | Snapshot: `enabled`, `ready`, `activeModel`, `providers`, `catalog`, `customEndpoints`.                |
| `hydrate()`                                              | Loads stored provider keys (from `secrets` on desktop or KV on web) and cached `models.dev` catalog.   |
| `setEnabled(on)`                                         | Toggles BYOK on/off without deleting saved provider keys; triggers 24h `models.dev` refresh when ON.   |
| `setActiveModel(qualifiedId)`                            | Selects the active model (`<providerId>/<modelId>`, or `null` for DeepSeek default).                   |
| `detectProviderFromKey(rawKey)`                          | Pure prefix detector returning a matched provider ID or candidate list for ambiguous `sk-` keys.       |
| `verifyAndConnectProvider(providerId, apiKey, options?)` | Verifies key at zero cost (`GET /models`), saves key only if valid, auto-enables top curated models.   |
| `removeProvider(providerId)`                             | Clears key and disables provider (falls back to DeepSeek if it was active).                            |
| `toggleModel(providerId, modelId, enabled)`              | Enables/disables one model in the composer picker.                                                     |
| `setProviderBaseUrl(providerId, baseUrl)`                | Optional base URL override for a built-in provider.                                                    |
| `probeCustomEndpoint(baseUrl, wire, apiKey?)`            | Probes `<baseUrl>/models` to auto-discover models for Ollama/LM Studio/proxies.                        |
| `saveCustomEndpoint(config, apiKey?)`                    | Adds or updates a custom Chat Completions, Responses, Anthropic, Gemini Interactions, or Gemini endpoint. |
| `removeCustomEndpoint(id)`                               | Deletes a custom endpoint and its key.                                                                 |
| `refreshCatalog(force?)`                                 | Refreshes `models.dev` via `ETag` (only when `enabled` or `force: true`).                              |
| `createRouter(primary)`                                  | Wraps the primary `DeepSeekProvider` in a `ModelProvider` router that delegates 100% when BYOK is OFF. |
| `ProvidersSettings`, `ModelPicker`                       | Settings → API Keys BYOK toggle + drill-in UI, and compact composer model picker pill.                 |
| `dispose()`                                              | Aborts in-flight catalog refreshes and clears listeners.                                               |

## Behavioural invariants

1. **Off by default, zero leakage.** When `chat-demo:byok-enabled` is absent or `'false'`,
   `createRouter(primary)` delegates directly to `primary`, `ModelPicker` renders `null`, and no
   network request to `models.dev` is issued.
2. **Verify before saving.** `verifyAndConnectProvider` never persists an unverified key.
3. **Zero secrets in `KeyValueStore` on desktop.** When a `ProviderSecretStore` is provided, keys
   live exclusively in `0600` files via the secret port, never in `chat-demo:byok-config`.
4. **Offline-first catalog.** Always boots from the bundled `models.dev` snapshot; background
   refresh failures are non-fatal and leave the bundled/cached catalog intact. When parsing
   `models.dev` `reasoning_options`, effort stops always take precedence over `budget_tokens` (never
   mixed), and `'off'` preserves `wire: 'none'` (when `'none'` is in `effort.values`) vs
   `wire: 'toggle'` (when `{ type: 'toggle' }` is declared) so Chat Completions and Responses
   dialects never send `effort: 'none'` to always-reasoning models. Built-in `openai` routes via
   `'openai-responses'` (`/v1/responses`) and built-in `google` routes via `'gemini-interactions'`
   (`/v1beta/interactions`), while custom endpoints choose `'openai'`, `'openai-responses'`,
   `'anthropic'`, `'gemini-interactions'`, or `'gemini'` (`:streamGenerateContent?alt=sse`).
5. **Non-destructive disable.** Turning BYOK off resets routing to DeepSeek without erasing saved
   provider keys or model toggles.
6. **Multi-instance isolation.** Every store, key cache, and abort controller is instance-scoped.
