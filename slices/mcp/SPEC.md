# SPEC: `slices/mcp` (Model Context Protocol `2026-07-28` client, tools, resources, prompts, tasks, and sandboxed apps)

## Purpose

Connects external local (`stdio`) and remote (`Streamable HTTP`) MCP servers into chat without
coupling to sibling slices through the desktop `McpHost` port. Targets MCP `2026-07-28` (stateless
core, `server/discover`, MRTR `input_required`, OAuth 2.1 with PKCE + RFC 9207 + CIMD/DCR, Tasks,
and MCP Apps `ui://`) with automatic dual-era fallback to `2025-11-25` / `2025-06-18` / `2025-03-26`.

Depth-2 layout: pure `kernel/` (types, deterministic wire naming, forgiving config/JSON parser,
approval policy, CSP sanitizer, output framing, i18n messages) ← four isolated cells
(`cells/client/`, `cells/tools/`, `cells/apps/`, `cells/views/`) ← thin `src/index.ts`.

## Public entrypoint

`createMcpSlice({ log, host, store, blobs, panel, openExternal, sendFollowUp?, notify?, newId? })`
returns:

| Member                              | Meaning                                                                                                                                                                                                                                                       |
| :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capability`                        | Open `ToolCapability` (`id: 'mcp'`, composer toggle hidden at 0 servers, `declareTools`, static KV-cache-safe `instructions`, `effectOf`, `run`, `presenter` with inline `renderMessageEmbed`, `buildCompactionLedger`).                                      |
| `Settings`                          | **Settings → MCP** One-Window Drilldown management view (flat server list, Server Detail with radio approval policy, per-tool toggles, OAuth sign-in/out, diagnostics, and inline smart URL/command/JSON Add & Edit views with removable stored secret keys). |
| `ComposerDock`, `useHasPendingDock` | Interactive composer dock for tool approvals and Form/URL Elicitation.                                                                                                                                                                                        |
| `composerActions`, `slashCommands`  | Domain-blind `+` menu items (Attach MCP resource, Use MCP prompt) and `/` prompt picker.                                                                                                                                                                      |
| `HeaderToggle`, `AppPanel`          | Right-hand side-panel toggle and full-height sandboxed MCP App host (`PanelSlot`).                                                                                                                                                                            |
| `hydrate()`, `dispose()`            | Startup hydration / auto-connect for enabled servers and complete subscription/process teardown.                                                                                                                                                              |

Owns storage keys: `simple-syrup:mcp-servers`, `simple-syrup:mcp-enabled`, `simple-syrup:mcp-cimd-url`.

## Behavioural invariants

1. **Dual-era protocol fidelity & MCP Roots.** Probes `2026-07-28` `server/discover` first; falls
   back cleanly to `initialize` + `notifications/initialized` for `2025-11-25` / `2025-06-18` /
   `2025-03-26` servers. Honors `ttlMs` cache hints on `tools/list`, `resources/list`, and
   `prompts/list`. Advertises `roots: { listChanged: true }`, syncs active workspace roots through
   optional `roots?: McpRootsPort` (`[]` when Sandbox is on), answers `roots/list` directly in the
   native host, and emits `notifications/roots/list_changed` when roots change. Local `stdio`
   servers default blank `cwd` to `$HOME` and expand `~`.
2. **Deterministic 64-char wire names, deferred schemas, & native `summary` safety.** Maps every
   enabled server tool to a unique `^[a-zA-Z0-9_-]{1,64}$` name (`mcp__<serverSlug>__<toolSlug>`
   with deterministic FNV-1a suffix on overflow or collision), sorted by `(serverId, originalToolName)`
   for KV-cache stability, and declares `defer_loading: true` plus `deferredMeta` (server group,
   short name, keywords, and em-dash-sanitized server `instructions` delivered lazily on first
   `tool_search` load from that server so Layer 2 `system` stays static). Falls back to eager tool
   schemas and inline server notes on models without deferred tool loading. Strips synthetic
   `summary` before calling MCP servers unless the tool's own schema declared `summary`, in which
   case it forwards `summary` intact.
3. **Approval policy & subagent safety.** Default policy is `'ask-changes'`: tools with
   `readOnlyHint === true` run automatically (classified `'read'`, parallel-safe, and eligible for
   read-only subagents); all other tools pause calmly in `ComposerDock` (`'interactive'`) with
   right-aligned _Deny_, _Allow for this chat_, and _Allow once_ controls and unescaped argument
   previews. Under `'ask-always'`, every call pauses with _Deny_ and _Allow once_ only and never
   honors or caches per-chat grants. Per-chat grants clear on `SessionDeleted` and
   `SessionHistoryReplaced`.
4. **MRTR & Legacy Elicitation.** Handles `resultType: "input_required"` loops (echoing verbatim
   `requestState` with `inputResponses`, capped at `MAX_MRTR_ROUNDS`) and legacy `elicitation/create`
   requests in both Form mode (flat primitive schema validation on submit, secret-field warning) and
   URL mode (explicit origin display, external browser launch).
5. **Tasks extension (`io.modelcontextprotocol/tasks`).** Polls `tasks/get` within clamped
   `pollInterval` bounds, forwards status to `onProgress`, routes mid-flight `input_required` via
   `ComposerDock` + `tasks/update`, and sends `tasks/cancel` on `AbortSignal`.
6. **Sandboxed MCP Apps (`io.modelcontextprotocol/ui`).** Renders `ui://` HTML inside an opaque-origin
   `<iframe sandbox="allow-scripts allow-forms">` (no `allow-same-origin`) with stripped server
   `<meta>`/`<base>` tags and an authoritative deny-by-default CSP from validated `_meta.ui.csp`
   origins. Guest `tools/call` and `resources/read` are scoped strictly to the owning server and pass
   through the approval policy; `ui/open-link` allows only `http:`/`https:`.
7. **Secrets & untrusted content.** Secret env vars, secret headers, and OAuth tokens are never
   persisted in `KeyValueStore`; they route to Rust `0600` files via `McpHost`. All external text
   outputs are wrapped in `<mcp_tool_output>` with truncation strictly inside the closing tag.
8. **Multi-instance isolation.** All Zustand stores and subscriptions are factory-scoped and
   cleared on `dispose()`.

## Facts

- **Consumes:** `ActiveSessionChanged`, `SessionDeleted`, `SessionHistoryReplaced`, `ReplyLifecycleChanged`.
- **Publishes:** none (file outputs flow through `ToolRunResult.files`).

## Tunable parameters

- `MAX_MCP_TOOL_OUTPUT_BYTES`: `524,288` (`512 KB`, synced with Rust via `check:ipc`)
- `MAX_MCP_STDERR_BYTES`: `65,536` (`64 KB`, synced with Rust via `check:ipc`)
- `MAX_MCP_UI_HTML_BYTES`: `2,097,152` (`2 MB`, synced with Rust via `check:ipc`)
- `MAX_MRTR_ROUNDS`: `5`
- `MIN_TASK_POLL_MS` / `MAX_TASK_POLL_MS`: `500 ms` / `15,000 ms`
- Inline MCP App height clamp: `140 px` – `560 px`
