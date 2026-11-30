# SPEC: `libs/tools` (domain-free client-tool capability contract)

## Purpose

Defines the domain-blind contract that lets feature slices contribute client tools, composer
toggles, subagent profiles, activity-inspector presenters, archive serializers, and turn-lifecycle
hooks to the application without coupling slices to one another or requiring a switchboard in
`app/`.

## Guarantees

1. **Domain-blindness.** Contains zero product or slice nouns (no references to Python, Firecrawl,
   browsers, workspace files, or chat storage).
2. **Deterministic `summary` injection.** `withSummaryParam(tool)` prepends a required `summary`
   string parameter as the first key in `input_schema.properties` without mutating the input schema
   and preserves an existing `summary` field unchanged.
3. **Composable `createToolRegistry`.** Aggregates any list of `ToolCapability` objects in
   registration order, expands optional `impliedCapabilities` transitively without mutating slice
   toggles, collects turn-scoped `declareAgentProfiles`, routes calls by `handles(name)` (with
   `agentProfile` fallback for spawned profiles), resolves `effectOf`, `presenterFor`,
   `serializeForArchive`, `buildCompactionLedger`, `turnHooks`, and appends static
   `CompositionPromptNote` entries only when all required capability IDs are active in the current
   turn (whether via declared tools or active workflow instructions).
4. **Domain-blind deferred tool discovery (`tool_search`).** Capabilities may mark declared
   `ToolDefinition`s with `defer_loading: true` and supply optional `deferredMeta(name)` grouping,
   keyword, and lazy `groupNote` metadata (kept off the wire tool object). When
   `declare({ deferredSupported: true })` sees at least one deferred tool, the registry retains
   `defer_loading: true` and declares eager `tool_search` (`effectOf === 'read'`); when
   `deferredSupported` is false/omitted, it strips `defer_loading` and omits `tool_search`.
   `formatDeferredManifest` emits a deterministic `<available_deferred_tools>` summary grouped
   alphabetically (capping previews once total deferred tools exceed 150). `runToolSearch` matches
   exact `names` (wire name, short name, group name, or trailing `*` prefix) and weighted keyword
   `query` (with `+required` terms), returns `loadedTools` for `tool_reference` wire replay,
   delivers each group's `groupNote` once per context window, and presents a quiet single-line
   Activity step with no tally or front-stage transcript note.
5. **Graceful unknown handling.** Calling `run` for an unknown tool always resolves with
   `status: 'error'` and never throws; `effectOf` defaults to `'session'`.
6. **Domain-blind presentation & deep-linking.** `ToolStepSummary` may attach optional `icon`,
   `meta`, `visuals`, and `hasDetail` metadata so transcript and Activity views render consistent
   step rows, badges, and visual storyboards without knowing any sibling slice's tools.
   `ToolStepPresenter` prefers `renderStepDetail` (rendering only the expanded body inside shared
   row chrome), falls back to optional `renderActivity` for custom multi-entry presenters, and may
   contribute an optional `renderMessageEmbed` rendered inline beneath assistant reply prose.
   `ComposerToggleDescriptor` supports optional `visible`, `subItems`, and `footerAction` so
   multi-source capabilities collapse to one chip in the composer pill while expanding cleanly.
   `ActivityStepRenderProps` carries optional `focusedCallId` and `focusNonce` for deep-linking.
