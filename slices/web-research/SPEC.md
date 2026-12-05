# SPEC: `slices/web-research` (live web search and page reading)

## Purpose

Provides everyday live web access: `web_search` (Firecrawl v2) and `web_scrape` (native local
desktop scraper). Supports keyless Firecrawl or a user-provided API key behind one shared rate
limiter, concurrency cap, per-reply credit budget, and per-reply scrape coalescing cache.

## Public entrypoint

`createWebResearchSlice({ fetch, store, secret, localScrape, params? })` returns:

| Member                                                                         | Meaning                                                                                                 |
| :----------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| `toolNames`                                                                    | `{ search: 'web_search', scrape: 'web_scrape' }`. Persisted in history; never rename.                   |
| `declareTools({ searchEnabled, questionText })`, `handles(name)`               | Tool declaration (invariant 1) and direct-call ownership (`web_search`, `web_scrape`).                  |
| `instructions`, `instructionsFor(audience)`                                    | Static prompt section worded for `reply` or `agent` callers, interpolating configured parameters.       |
| `capability`                                                                   | `ToolCapability` (`id: 'web-research'`, `simple-syrup:search`, `effectOf: 'read'`, presenter, archive). |
| `run(name, input, { signal, inputJson?, citedUrls?, caller?, replyKey? })`     | Runs one call through limiter / scrape gate; always resolves to `WebToolResult`.                        |
| `verifyKey`, `getApiKey`, `getKeyState`, `useKeyState`, `hydrate`, `setApiKey` | Keyless/keyed state, private secret hydration, credit-free verification.                                |
| `useKeyEditor()`, `KeySettings({ editor })`, `dispose()`                       | Settings UI (verifies before saving) and cache/listener teardown.                                       |

Also exports `createFirecrawlKeySettings({ fetch, secret, params? })` for mounting the Firecrawl
key editor in the native Settings window without instantiating a full slice.

## Behavioural invariants

1. **Declaration.** Search on → `web_search`, `web_scrape`. Search off + `http(s)://` URL in
   question → `web_scrape` only. Otherwise → none. Both tools have `effectOf === 'read'`.
2. **Auth.** Non-blank key sends `Authorization: Bearer <trimmed key>` (read live per call); blank
   sends no `Authorization` header.
3. **Run never throws.** Returns `{ status: 'ok' | 'error' | 'aborted', content, ... }`: blank
   query/url → `Invalid input:` quoting raw input; non-http(s) URL → `Invalid URL:` without network
   I/O; caller abort → `aborted` (`Aborted by user.`).
4. **Mode-aware HTTP errors.** 429 distinguishes keyless daily limit from keyed rate/credit limit;
   401 reports invalid key.
5. **Search normalization & citations.** Keeps only `http(s)` URLs deduplicated in API order (web
   then news), title falls back to URL, snippet falls back `description -> snippet -> highlights`,
   `siteName` strips `www.`. `limit` clamps to `1–10`; empty results return `ok` with no sources.
   Reply citations reuse existing URL numbers in `citedUrls` and assign new URLs from `size + 1`.
6. **Local scrape routing & truncation.** `web_scrape` always runs via `localScrape` under
   `maxLocalScrapeConcurrency` (0 Firecrawl credits, supporting `markdown-negotiated | http | pdf |
webview`). Empty readable markdown renders `[No readable text content extracted from this page.]`.
   Text over `maxToolTextChars` cuts with `[Truncated after N characters]`.
7. **Key verification & private storage.** Verification spends zero credits (`valid | invalid |
unreachable | failed`). State starts `loading` until `hydrate()` reads `secret` (never blocking
   boot if the slot cannot be read). Saving writes `secret` before updating state; Settings never
   saves an unverified key.
8. **Shared limiter, retries, credits, & scrape coalescing.** Firecrawl `web_search` calls (2
   credits/10 results) enforce sliding-window rate, `maxConcurrentRequests`, and
   `maxCreditsPerReply` before hitting the network. Keyed transient 429s (excluding permanent quota
   messages) retry up to `max429Retries` via `Retry-After` or exponential backoff while pausing
   queued siblings; keyless 429s fail immediately; failed/aborted calls refund credits. Within a
   `replyKey`, completed scrapes are cached and concurrent identical-URL scrapes coalesce onto one
   request.
9. **Audience-aware wording.** Agent instructions interpolate live parameters, omit `[ref:n]` UI
   footers, and avoid Settings prompts on 401/429.

## Facts

None consumed or published.

## Tunable parameters

| Parameter                                                      | Default                     | Meaning                                       |
| :------------------------------------------------------------- | :-------------------------- | :-------------------------------------------- |
| `searchTimeoutMs` / `scrapeTimeoutMs` / `verifyTimeoutMs`      | `30000` / `45000` / `15000` | Request timeouts (ms).                        |
| `maxToolTextChars` / `defaultSearchLimit`                      | `24000` / `8`               | Output char cap and default result count.     |
| `rateWindowMs` / `keylessRatePerMinute` / `keyedRatePerMinute` | `60000` / `10` / `20`       | Sliding window rate limits.                   |
| `maxConcurrentRequests` / `maxLocalScrapeConcurrency`          | `3` / `6`                   | In-flight Firecrawl / local scrape caps.      |
| `backoff429Ms` / `max429Retries` / `maxCreditsPerReply`        | `2000` / `3` / `120`        | Keyed 429 retry backoff and per-reply budget. |
