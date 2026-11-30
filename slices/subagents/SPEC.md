# SPEC: `slices/subagents` (general-purpose parallel read-only subagents & shared board)

## Purpose

Provides a domain-blind, depth-1 read-only parallel subagent system for `deepseek-chat`. Exposes
one unified `subagent` spawn tool (supporting the built-in general-purpose profile plus any
specialized `AgentProfileSpec` registered for the turn via `declareAgentProfiles`), alongside
`wait`, `post`, and `stop_subagent`. Owns the child agent loop (`finishMode: 'text' | 'tool'`),
shared message board, per-child straggler cancellation, automatic orphan-prevention hook, reply-wide
child citation renumbering, compaction ledger, `chat-demo:subagents` Settings switch, Activity
Inspector rendering (including legacy `research` history compatibility), and v3 archive
serialization.

## Public entrypoint

`createSubagentsSlice(deps)` returns:

| Member                                     | Meaning                                                                                                                                                                                             |
| :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capability`                               | `ToolCapability` declaring `subagent`, `wait`, `post`, and `stop_subagent` when enabled, running spawn/wait/post/stop, providing `turnHooks`, `buildCompactionLedger`, `presenter`, and archive IO. |
| `SubagentsSetting`                         | Slice-owned Settings > General toggle (`chat-demo:subagents`, default enabled).                                                                                                                     |
| `isEnabled()`, `setEnabled()`, `subscribe` | Instance-scoped read/write accessors for the `chat-demo:subagents` preference.                                                                                                                      |
| `dispose()`                                | Aborts every live child across all active replies and clears runtime state and listeners.                                                                                                           |

## Behavioural invariants

1. **Read-only, depth 1, & privilege attenuation.** Children receive only `read` tools that are
   agent-describable, never another `spawn` tool, and when `ctx.declaredToolNames` is present,
   strictly intersected with the parent turn's declared tools so disabled capabilities never leak to
   children. `deps.toolHost` is injected eagerly as a non-subagent host so recursive spawning is
   structurally impossible. Calls to any disallowed tool resolve as an error without invoking the
   dispatcher, and explicitly requesting a non-empty `tools` array whose entries are all ineligible
   or undeclared rejects `spawn` with an error rather than silently downgrading to pure reasoning.
   Deferred read-only tools are omitted from `subagent`'s eager schema description so adding or
   removing deferred servers does not mutate the parent's prompt prefix: an explicit `tools: [...]`
   allow-list loads named read-only tools eagerly on the child, whereas omitting `tools` on a
   deferred-capable model passes read-only deferred tools with `defer_loading: true`, a strictly
   child-scoped `tool_search` (exempt from `maxToolCalls` up to 4 searches), and an attenuated
   `<available_deferred_tools>` manifest.
2. **Unified `subagent` tool & profiles.** The built-in `'general'` profile supports `title`,
   `task`, `boundaries`, `context: 'clean' | 'fork'`, `tools: [] | string[]` (omit for all eligible
   read tools), and `effort: 'quick' | 'standard' | 'thorough'`. Specialized profiles declared for
   the turn (such as `'research'`) appear in `subagent`'s `profile` enum; inactive or unknown
   profiles return an error. Pure-reasoning runs (`finishMode: 'text'` with `tools: []`) run with
   zero tools and finish in a single round. Legacy direct profile spawn tools and persisted
   `research` history remain supported.
3. **Caps & concurrency.** Enforces `maxRunningChildren`, `maxChildrenPerReply`, and per-child
   `maxParallelReadCalls`.
4. **Shared board, `wait`, & straggler cancellation.** Children with board access post `finding`
   (with optional `source`/`url`) or `question` (with fallback `assumption`) up to
   `maxPostsPerChild` and `maxPostChars`; the lead posts `direction` to `'all'` or one running
   `runId`. `wait` wakes on a finished child, a child `question`, or timeout (`until: 'all'` waits
   until none remain). `stop_subagent` (for the lead) and per-agent Stop (in Activity) cancel a
   single running child (`reason: 'lead' | 'user'`), unblocking `wait` without killing sibling
   children or the turn; if a child settles concurrently before cancellation takes effect,
   `stop_subagent` preserves its completed outcome in the `wait` queue.
5. **Provider-neutral transport, `finishMode`, evidence, & resilience.** Child loops run through
   the injected `ModelProvider` (defaulting to `profile.model ?? provider.defaultModel`), prepend
   `ctx.environmentContext` to clean-context first `user` messages, pass every untrimmed
   `AgentToolResultEvidence` to `profile.complete`, finish directly on final text when
   `finishMode === 'text'` (wrapping up with `tools: []` on budget limits), and run one forced
   finish nudge when `finishMode === 'tool'` (named `tool_choice` only when thinking is off).
   Pre-content network errors retry with exponential backoff.
6. **No orphans & compaction ledger.** `turnHooks.onTurnEndWithoutToolCalls` injects an automatic
   `wait` (`until: 'all'`) whenever children remain running; `onTurnSettled` aborts children
   cleanly; `onReplyHydrated` settles persisted `'running'` children to `'stopped' ('interrupted')`.
   `buildCompactionLedger` summarizes completed/stopped/failed runs by title and outcome.
7. **Multi-instance isolation.** All live runtimes, preferences, and listeners live inside the
   factory closure; zero module-level globals.

## Facts

Consumes `SessionDeleted` and `SessionHistoryReplaced` (aborts live children for deleted/replaced
sessions). Publishes none.
