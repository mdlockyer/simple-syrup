# SPEC: `slices/providers` (model providers and first-run setup)

## Purpose

Owns Bring-Your-Own-Key (BYOK) multi-provider configuration, `models.dev` catalog caching and
mapping, key-prefix auto-detection and zero-cost verification, custom/local endpoint probing,
Settings → API Keys BYOK drill-in views, the model list on the composer run menu's model page, and
the first-run screen that connects a person's first model.

Routing to other providers sits behind `chat-demo:byok-enabled` (`false` by default), so a person
who sets up DeepSeek sees no other change. First run treats all providers as peers: DeepSeek keys go
to the account slice through the `deepSeek` port, and connecting any other provider turns BYOK on.

## Public entrypoint

`createProvidersSlice(deps)` returns:

| Member                                                   | Meaning                                                                                                   |
| :------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `getState()` / `subscribe` / `useState()`                | Snapshot: `enabled`, `ready`, `activeModel`, `providers`, `catalog`, `customEndpoints`.                   |
| `hydrate()`                                              | Loads stored provider keys from `secrets` and cached `models.dev` catalog.                                |
| `setEnabled(on)`                                         | Toggles BYOK on/off without deleting saved provider keys; triggers 24h `models.dev` refresh when ON.      |
| `setActiveModel(qualifiedId)`                            | Selects the active model (`<providerId>/<modelId>`, or `null` for DeepSeek default).                      |
| `detectProviderFromKey(rawKey)`                          | Pure prefix detector returning a matched provider ID or candidate list for ambiguous `sk-` keys.          |
| `verifyAndConnectProvider(providerId, apiKey, options?)` | Verifies key at zero cost (`GET /models`), saves key only if valid, auto-enables top curated models.      |
| `removeProvider(providerId)`                             | Clears key and disables provider (falls back to DeepSeek if it was active).                               |
| `toggleModel(providerId, modelId, enabled)`              | Enables/disables one model in the composer picker.                                                        |
| `setProviderBaseUrl(providerId, baseUrl)`                | Optional base URL override for a built-in provider.                                                       |
| `probeCustomEndpoint(params)`                            | Probes `<baseUrl>/models` (optionally using a stored key via `endpointId`) for Ollama/LM Studio/proxies.  |
| `saveCustomEndpoint(config, apiKey?)`                    | Adds or updates a custom Chat Completions, Responses, Anthropic, Gemini Interactions, or Gemini endpoint. |
| `probeAndSaveCustomEndpoint(params)`                     | Probes and saves/edits a custom endpoint, preserving stored keys and `allowEmptyKey` when left blank.     |
| `removeCustomEndpoint(id)`                               | Deletes a custom endpoint and its key.                                                                    |
| `refreshCatalog(force?)`                                 | Refreshes `models.dev` via `ETag` (only when `enabled` or `force: true`).                                 |
| `createRouter(primary)`                                  | Wraps the primary `DeepSeekProvider` in a `ModelProvider` router that delegates 100% when BYOK is OFF.    |
| `ProvidersSettings`                                      | Settings → API Keys BYOK toggle + drill-in UI.                                                            |
| `hasModelChoice()`, `ModelList({ onPicked })`            | Whether the composer can offer a model choice (BYOK on, `>= 2` models), and the list that makes it.       |
| `FirstRun({ needsModel, chatOpen, children })`           | The first-run screen in place of a new chat while no model is set up; the children otherwise.             |
| `dispose()`                                              | Aborts in-flight catalog refreshes and first-run work, clears listeners and timers.                       |

`deps` adds two optional ports to the controller's: `deepSeek` (`verifyKey`, `saveKey` from the
account slice) and `setupHost` (whichever the host can do: `signInWithOpenRouter`,
`listEnvKeyNames`, `readEnvKey`). Without `deepSeek`, a DeepSeek key fails with a plain message.

## Behavioural invariants

1. **Off by default, zero leakage.** When `chat-demo:byok-enabled` is absent or `'false'`,
   `createRouter(primary)` delegates directly to `primary`, `hasModelChoice()` is `false`, and no
   network request to `models.dev` is issued.
2. **Verify before saving.** `verifyAndConnectProvider` never persists an unverified key.
3. **Zero secrets in `KeyValueStore`.** Provider keys live exclusively in `0600` files via the
   required `ProviderSecretStore` port, never in `chat-demo:byok-config` or `KeyValueStore`.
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
6. **Custom endpoint key retention & active-model hygiene.** Editing an existing keyed custom
   endpoint with a blank key probes with its stored key (without exposing secrets to the UI), keeps
   `allowEmptyKey: false`, and retains the saved secret. Disabling the active model via `toggleModel`
   or removing it on custom endpoint edit clears `activeModel`, and `listEnabledModelOptions()` omits
   keyed custom endpoints whose key is missing.
7. **Multi-instance isolation & Responses capability retention.** Every store, key cache, abort
   controller, and discovered Responses `summaryUnsupported` flag is instance-scoped; `summaryUnsupported`
   survives unrelated state updates (`toggleModel`, `setActiveModel`, `refreshCatalog`) and resets
   when the provider's API key or base URL changes.
8. **First run connects before it hands over.** The first-run flow has one state owner
   (`firstRunFlow.ts`); views run motion only. A key is checked and saved before the screen says it
   connected: DeepSeek through `deepSeek.verifyKey` then `saveKey` (and the active BYOK model is
   cleared so DeepSeek routes); any other provider through `verifyAndConnectProvider`, then BYOK is
   turned on and its first enabled model becomes active. A provider with no enabled model is an
   error, never a silent connect. Local and custom servers are probed first and saved only with at
   least one model; an existing endpoint with the same base URL is updated, not duplicated.
9. **One piece of first-run work at a time.** Checking a key, the OpenRouter sign-in and a server
   probe share one abort controller; cancelling, or leaving the screen for an open chat, aborts it
   and drops its result. Keys from the OpenRouter sign-in or the environment go through the same
   field and check as a pasted key.
10. **Unclear keys ask once.** A key whose prefix names one provider connects to it; any other key
    opens the provider grid on submit, and the grid's answer starts the check without asking again.
    A key from the environment or the OpenRouter sign-in has already been answered: its variable
    (or the sign-in) names the provider used when the prefix is unclear, so it never opens the grid.
    "Other ways to connect" opens the same grid listing the other ways instead: keys found in the
    environment (one per provider), servers found running on this machine, the OpenRouter sign-in,
    and the "Get an API key" and "Local or custom server" pages. Pages opened from it go back to it.
    An edit badge on the presented provider ("Change provider") opens the provider grid; the
    grid's answer overrules the prefix, and backing out restores the prefix's provider.
11. **OpenRouter keys are checked against `GET /key`**, because its model list needs no key.

## Tunable parameters

| Parameter           | Default | Meaning                                                               |
| :------------------ | :------ | :-------------------------------------------------------------------- |
| `HANDOFF_HOLD_MS`   | `650`   | How long the connected state stays on screen before the screen fades. |
| `HANDOFF_FADE_MS`   | `170`   | Fade-out of the first-run screen before the chat takes over.          |
| `DETECT_TIMEOUT_MS` | `1500`  | Limit on probing `localhost` for Ollama and LM Studio.                |
