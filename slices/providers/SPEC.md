# SPEC: `slices/providers` (unified model providers and first-run setup)

## Purpose

Single state owner for all model providers (Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter,
xAI, Groq, Mistral, Together AI, Fireworks AI, and local/custom endpoints): `models.dev` catalog
caching and mapping, key-prefix auto-detection and zero-cost verification, custom/local endpoint
probing, model routing, Settings → API Keys views, the composer model picker, and the first-run
setup screen.

Every built-in provider — including DeepSeek — is an equal peer stored under `provider-keys/<id>`
with zero privileged fallback, zero BYOK on/off switch, and zero cross-slice account callbacks.

## Architecture (CSA Depth-2)

- `kernel/` — 100% pure TypeScript (zero React, zero `lib-ui`, zero CSS, zero I/O): domain types,
  `KNOWN_PROVIDERS`, `catalog.ts`, `catalogSnapshot.ts`, pure key detection, pure provider state
  reconciliation (`state.ts`), pure first-run state (`firstRunState.ts`), and slice message catalogs.
- `cells/runtime/` — HTTP verification (`verify.ts`) and instance-scoped controller + `ModelProvider`
  adapter cache & router (`controller.ts`).
- `cells/first-run/` — First-run async flow controller, logo rail animation, and onboarding views.
- `cells/settings/` — Settings → API Keys drill-in view (`ProvidersSettings.tsx`).
- `cells/model-picker/` — Composer model chooser (`ModelList.tsx` + `hasModelChoice`).
- `src/index.ts` — Thin facade wiring the cells into `createProvidersSlice` and
  `createProvidersSettingsView`.

## Public entrypoint

`createProvidersSlice(deps)` returns:

| Member                                                   | Meaning                                                                                                                              |
| :------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `getState()` / `subscribe` / `useState()`                | Snapshot: `ready`, `activeModel`, `connectedProviderIds`, `keyHints`, `providers`, `customEndpoints`, `catalog`, `catalogUpdatedAt`. |
| `hydrate()`                                              | Loads stored provider keys from `secrets`, reconciles newly migrated keys, and triggers 24h `models.dev` refresh.                    |
| `setActiveModel(qualifiedId)`                            | Selects the active model (`<providerId>/<modelId>`, or `null` when clearing).                                                        |
| `detectProviderFromKey(rawKey)`                          | Pure prefix detector returning a matched provider ID or candidate list for ambiguous `sk-` keys.                                     |
| `verifyAndConnectProvider(providerId, apiKey, options?)` | Verifies key at zero cost (`GET /models` or OpenRouter `GET /key`), saves key only if valid, auto-enables top models.                |
| `verifyProvider(providerId, options?)`                   | Verifies a connected provider's stored key against its effective base URL without exposing the raw secret to callers.                |
| `removeProvider(providerId)`                             | Clears key and provider config, failing `activeModel` over to the next enabled model (or `null` if none remain).                     |
| `toggleModel(providerId, modelId, enabled)`              | Enables/disables one model in the composer picker and reconciles `activeModel` if the active model was disabled.                     |
| `setProviderBaseUrl(providerId, baseUrl)`                | Optional base URL override for any built-in provider (including DeepSeek).                                                           |
| `probeCustomEndpoint(params)`                            | Probes `<baseUrl>/models` (optionally using a stored key via `endpointId`) for Ollama/LM Studio/proxies.                             |
| `saveCustomEndpoint(config, apiKey?)`                    | Adds or updates a custom Chat Completions, Responses, Anthropic, Gemini Interactions, Gemini, or DeepSeek endpoint.                  |
| `probeAndSaveCustomEndpoint(params)`                     | Probes and saves/edits a custom endpoint, preserving stored keys and `allowEmptyKey` when left blank.                                |
| `removeCustomEndpoint(id)`                               | Deletes a custom endpoint and its key, reconciling `activeModel`.                                                                    |
| `refreshCatalog(force?)`                                 | Refreshes `models.dev` via `ETag` (respecting 24h TTL unless `force: true`).                                                         |
| `listEnabledModelOptions()`                              | All enabled models across connected built-in providers and configured custom endpoints, in featured order.                           |
| `createRouter()`                                         | Returns a `ModelProvider` router over all configured peers (explicit unconfigured state when none are configured).                   |
| `ProvidersSettings`                                      | Settings → API Keys unified providers view (always active, no BYOK toggle).                                                          |
| `hasModelChoice()`, `ModelList({ onPicked })`            | Whether the composer can offer a model choice (`>= 2` enabled models), and the grouped model picker list.                            |
| `FirstRun({ needsModel, chatOpen, children })`           | The first-run screen in place of a new chat while no model is set up; the children otherwise.                                        |
| `dispose()`                                              | Aborts in-flight catalog refreshes and first-run work, clears listeners and timers.                                                  |

`deps` accepts optional `setupHost` (`signInWithOpenRouter`, `listEnvKeyNames`, `readEnvKey`).

## Behavioural invariants

1. **Equal peers, explicit unconfigured state.** Every built-in provider (including DeepSeek) uses
   the same `secrets`, `providers` map, qualified `<providerId>/<modelId>` routing, and UI flows.
   When no model is configured, `createRouter()` reports `isConfigured() === false` and rejects
   streams with a 401 `ApiError` rather than falling back to a hardcoded provider.
2. **Verify before saving.** `verifyAndConnectProvider` never persists an unverified key.
3. **Zero secrets in `KeyValueStore` or UI state.** Provider keys live exclusively in `0600` files via
   the required `ProviderSecretStore` port, never in `simple-syrup:byok-config` or `KeyValueStore`.
   `keyHints` exposes only redacted non-secret display masks (prefix + bullets + last 4 chars for
   sufficiently long keys, or all bullets for short keys).
4. **Silent migration & active-model reconciliation.** On `hydrate()`, any connected built-in
   provider key in `secrets` without a matching `providers[id]` record (such as a migrated legacy
   `api-key` → `provider-keys/deepseek`) auto-enables its curated default models. Whenever
   `activeModel` is `null` or points to a removed/disabled model, state reconciles to the first
   available enabled model (or `null` if zero remain). Historic bare `deepseek-flash` model IDs in
   existing transcripts still resolve to connected `deepseek`.
5. **Offline-first catalog.** Always boots from the bundled `models.dev` snapshot merged with
   built-in DeepSeek model metadata; background refresh failures are non-fatal and leave the
   bundled/cached catalog intact. When parsing `models.dev` `reasoning_options`, effort stops always
   take precedence over `budget_tokens`, and `'off'` preserves `wire: 'none'` vs `wire: 'toggle'`.
   Built-in `openai` routes via `'openai-responses'`, `google` via `'gemini-interactions'`, and
   `deepseek` via `'deepseek'` (`/anthropic/v1/messages` + `/anthropic/v1/files`).
6. **Custom endpoint key retention & active-model hygiene.** Editing an existing keyed custom
   endpoint with a blank key probes with its stored key (without exposing secrets to the UI), keeps
   `allowEmptyKey: false`, and retains the saved secret. `listEnabledModelOptions()` omits keyed
   custom endpoints whose key is missing.
7. **Multi-instance isolation & Responses capability retention.** Every store, key cache, abort
   controller, and discovered Responses `summaryUnsupported` flag is instance-scoped;
   `summaryUnsupported` survives unrelated state updates and resets when the provider's API key or
   base URL changes.
8. **First run connects before it hands over.** Every provider (including DeepSeek) connects through
   `verifyAndConnectProvider`; a provider with no enabled model is an error, never a silent connect.
   Local and custom servers are probed first and saved only with at least one model; an existing
   endpoint with the same base URL is updated, not duplicated.
9. **One piece of first-run work at a time.** Checking a key, OpenRouter sign-in, and server probing
   share one abort controller; cancelling or leaving the screen aborts work and drops its result.
10. **Unclear keys ask once.** A key whose prefix names one provider connects to it; any other key
    opens the provider grid on submit, and the grid's answer starts the check without asking again.
11. **OpenRouter keys are checked against `GET /key`**, because its model list needs no key.

## Tunable parameters

| Parameter           | Default | Meaning                                                               |
| :------------------ | :------ | :-------------------------------------------------------------------- |
| `HANDOFF_HOLD_MS`   | `650`   | How long the connected state stays on screen before the screen fades. |
| `HANDOFF_FADE_MS`   | `170`   | Fade-out of the first-run screen before the chat takes over.          |
| `DETECT_TIMEOUT_MS` | `1500`  | Limit on probing `localhost` for Ollama and LM Studio.                |
