# Clean-Slate Architecture (CSA) / Sealed Slice Reference

Simple Syrup is a TypeScript + React + Tauri desktop/web application structured under
**Clean-Slate Architecture (CSA)** with compiler-enforced package walls (`pnpm` workspaces +
`tsc -b` Project References), factory-scoped multi-instance slices, Depth-2 cell isolation, and
mechanical CI verification.

## Tier DAG

```mermaid
flowchart TD
  App["app/ (Thin Factory Composition Root + Shell)"]
  Slices["slices/* (12 Sealed Feature Slices — zero lateral imports)"]
  Contracts["libs/chat-archive-contract (Tier-1c Opt-In Contract: conversations + history-backup)"]
  Libs["libs/* (5 Domain-Free Libraries: agent, markdown, stage, tools, ui)"]
  Spine["spine/ (EventLog Runtime, Ports, Semantic Design Tokens, Instance-Scoped i18n, 7 Active Facts)"]

  App --> Slices
  App --> Libs
  App --> Spine
  Slices --> Contracts
  Slices --> Libs
  Slices --> Spine
  Contracts --> Libs
  Contracts --> Spine
  Libs --> Spine
```

## The 12 Sealed Slices

| Slice             | Package                                | Role                                                                                                | Optional? | Owns                                                                     |
| :---------------- | :------------------------------------- | :-------------------------------------------------------------------------------------------------- | :-------- | :----------------------------------------------------------------------- |
| `providers`       | `@simple-syrup/slice-providers`        | Depth-2 (`kernel/` + 4 cells: `runtime`, `first-run`, `settings`, `model-picker`): unified providers | Core      | `simple-syrup:byok-*`, `provider-keys/*`, FirstRun, ModelList, Settings UI  |
| `conversations`   | `@simple-syrup/slice-conversations`    | Depth-2 (`kernel/` + 5 cells: `storage`, `compaction`, `turn-loop`, `views`, `activity-inspector`)  | Core      | `simple-syrup:reasoning-effort`, `simple-syrup-sessions`, Activity drawer   |
| `preferences`     | `@simple-syrup/slice-preferences`      | Theme, locale, user location, custom instructions settings                                          | Yes       | `simple-syrup:theme-preference`, `simple-syrup:locale`, `simple-syrup:location`   |
| `web-research`    | `@simple-syrup/slice-web-research`     | Everyday Firecrawl `web_search` and local/Firecrawl `web_scrape`                                    | Yes       | `simple-syrup:search`, Firecrawl key                                        |
| `deep-research`   | `@simple-syrup/slice-deep-research`   | Always-available 5-step Deep Research workflow & quote-verified `'research'` profile               | Yes       | `simple-syrup:deep-research`                                                |
| `python`          | `@simple-syrup/slice-python`          | Native desktop sandboxed Python runner                                                             | Yes       | `simple-syrup:python`, uploads mounting                                     |
| `workspace-files` | `@simple-syrup/slice-workspace-files` | Depth-2 (`kernel/` + 3 cells: `tools`, `preview`, `activity`): file tools & Preview panel          | Yes       | Artifact versions, `HeaderToggle`, `PreviewPanel`                        |
| `browser`         | `@simple-syrup/slice-browser`         | Depth-2 (`kernel/` + 3 cells: `runtime`, `tools`, `panel`): desktop multi-tab browser & tools      | Yes       | `simple-syrup:browser`, `simple-syrup:browser-allow-localhost`, `HeaderToggle` |
| `ask-user`        | `@simple-syrup/slice-ask-user`        | `ask_user` clarifying question tool & composer dock                                                | Yes       | `ComposerDock`, Front Stage summary notes                                |
| `mcp`             | `@simple-syrup/slice-mcp`             | Depth-2 (`kernel/` + 4 cells: `client`, `tools`, `apps`, `views`): MCP `2026-07-28` + legacy host  | Yes       | `simple-syrup:mcp-*`, Settings MCP tab, `ComposerDock`, `AppPanel`          |
| `subagents`       | `@simple-syrup/slice-subagents`       | Depth-2 (`kernel/` + 3 cells: `runtime`, `activity`, `settings`): read-only `subagent` & board     | Yes       | `simple-syrup:subagents`, `SubagentsSetting`, `TurnLifecycleHooks`          |
| `history-backup`  | `@simple-syrup/slice-history-backup`  | Export/import lossless v4 snapshot ZIP archives & Settings Data tab                                | Yes       | Backward-compatible import of older dual-layer v4 ZIPs                   |

## Collaboration Without Coupling

Slices never import each other. They collaborate through four narrow, mechanically verified
mechanisms:

1. **Open Capability Registry (`@simple-syrup/lib-tools`):**
   Every tool-bearing slice exports a single `capability: ToolCapability` object describing its
   composer `toggle`, `declareTools`, `instructions`, `handles`, `effectOf`, optional `agentProfile`,
   `run`, `presenter` (`summarize` + `renderActivity`), and optional
   `turnHooks`. [`app/runtime.ts`](../app/runtime.ts) first builds `childToolHost` from all
   non-subagent capabilities (making recursive subagent spawning structurally impossible), wires
   `subagents` eagerly, and composes the final `ToolRegistry` without forward-reference mutations.
2. **Spine `EventLog` Facts (`@simple-syrup/spine/facts/*` — 7 Active Cross-Slice Facts):**
   - Sticky facts (replayed to late subscribers, tombstoned on delete): `ActiveSessionChanged`
     (key `'unit'`), `SessionFilesChanged` (key `sessionId`).
   - Discrete facts: `ReplyLifecycleChanged`, `ToolFileDelivered`, `SessionDeleted`,
     `SessionHistoryReplaced`, `BrowserControlTakenOver`.
3. **Opt-In Tier-`1c` Contract (`@simple-syrup/lib-chat-archive-contract`):**
   Pure persisted chat session/message schema and `ChatArchiveSessionsPort`, mechanically allowlisted
   strictly to `slices/conversations` and `slices/history-backup` so both wire in `app/runtime.ts`
   with zero casts and zero duplicated DTOs.
4. **Domain-Blind Ports (`@simple-syrup/spine/ports`):**
   `KeyValueStore`, `BlobStore` (`simple-syrup-blobs` in production, `memoryBlobStore()` in tests),
   `PanelSlot`, `NoticePort`, `OverlayPort`, `HttpFetch`, `SecretSlot`.

## Adding or Removing a Capability Slice in 1 Line

Because every slice is sealed and `conversations` (including its `cells/activity-inspector/` cell)
and `history-backup` are domain-blind:

- **Remove any optional slice:** pass `enabledSlices: { python: false }` (or omit it in
  `app/runtime.ts`). Its composer toggle, header toggle, settings rows, tools, prompt instructions,
  and right-hand panel disappear cleanly with zero edits to any other slice.
- **Add a brand-new slice:** implement `createMySlice(deps)` exporting `capability: ToolCapability`
  and `dispose()`, then pass it in `extraCapabilities` (or append it to `baseCapabilities` in
  `app/runtime.ts`). Composer toggle, tool execution, `summary` schema prepending, Work Strip tally,
  Activity Inspector lane, subagent profile discovery, and v4 ZIP snapshot export/import work
  immediately without modifying any existing slice.

## Depth-2 Graduation Discipline

CSA graduates a slice to Depth-2 (`kernel/` + `cells/*` + thin `src/`) only when its size and state
complexity justify shrinking the per-task Working Set Radius:

- **`slices/browser`** (`kernel/` + `cells/{runtime,tools,panel}`): pure URL/tab/control-sum-type
  reducer and native IPC sync planner in `kernel/`; `PanelSlot` is sole owner of `panelOpen` (no
  shadow copy); IPC failures invalidate the sync cache instead of poisoning it.
- **`slices/conversations`** (`kernel/` + `cells/{storage,compaction,turn-loop,views,activity-inspector}`):
  pure session lifecycle, `HistoryPhase` / `SessionActivity` sum types, LRU eviction pinning, and
  `historyEpoch` in `kernel/`; non-serializable `AbortController` handles stay strictly out of
  Zustand; `TurnSessionGateway` decouples `turn-loop` from `compaction`.
- **`slices/mcp`** (`kernel/` + `cells/{client,tools,apps,views}`): pure 64-char wire naming,
  approval & MRTR form validation, deny-by-default MCP Apps CSP builder, and forgiving `mcpServers`
  JSON/argv config parsers in `kernel/`; zero secret values in `KeyValueStore`; `PanelSlot` owns
  MCP Apps side-panel visibility.
- **`slices/providers`** (`kernel/` + `cells/{runtime,first-run,settings,model-picker}`): pure
  catalog snapshot, key detection, provider marks, and unified first-run/settings state in
  `kernel/`; DeepSeek runs as an equal peer with zero mandatory primary fallback.
- **`slices/subagents`** (`kernel/` + `cells/{runtime,activity,settings}`): pure shared-board,
  citation verification, and tool-name types in `kernel/`; standalone `SubagentsSetting` cell
  keeps the Settings window free of dummy runtime instantiation.
- **`slices/workspace-files`** (`kernel/` + `cells/{tools,preview,activity}`): pure artifact
  versioning, file-kind classification, and formatting in `kernel/`; `PanelSlot` is sole owner of
  preview panel visibility with zero shadow state.

## Mechanical Verification (CI Gates)

Run `pnpm type`, `pnpm check:dag`, `pnpm check:ipc`, and `pnpm check:design` to verify all
boundaries mechanically:

| Rule                              | Enforced In                 | What It Guarantees                                                                                            |
| :-------------------------------- | :-------------------------- | :------------------------------------------------------------------------------------------------------------ |
| **Compiler Walls (`tsc -b`)**     | `tsconfig.prod.json` + refs | Workspace-enforced package boundaries and dev-only `@simple-syrup/test-support` ban in production            |
| **DAG, Tier-`1c`, & `TSCONFIG`**  | `scripts/check-dag.mjs`     | Strict tier DAG, `[CONTRACT-SCOPE]` allowlists, single `.` export, synced `tsconfig` refs, Depth-2 `include`  |
| **Entrypoint Hygiene**            | `scripts/check-dag.mjs`     | `[ENTRY-HYGIENE]`: bans wildcard `export *` and foreign `@simple-syrup/*` re-exports in slice entrypoints    |
| **Depth-2 `KERNEL-PURITY`**       | `scripts/check-dag.mjs`     | `kernel/` bans `.tsx`, `.css`, React/Zustand/IDB/`lib-ui`/`lib-markdown`, `src/`, `cells/`; single `index.js` |
| **Strict `CELL-ISOLATION`**       | `scripts/check-dag.mjs`     | Cells never cross-import siblings or import `src/`; external code imports only `cells/<name>/index.js`        |
| **Zero Orphan Spine Facts**       | `scripts/check-dag.mjs`     | Every fact in `spine/facts/` is referenced by >= 2 distinct production packages (`[ORPHAN-FACT]`)             |
| **S1–S5 Lifecycle & Ownership**   | `scripts/check-dag.mjs`     | Factory-scoped stores/IDB (S1), `dispose()` (S2), no `lateBindings` (S3), domain-blind conversations (S4), S5 |
| **Rust ↔ TS IPC & Policy Parity** | `scripts/check-ipc.mjs`     | 1-to-1 parity across 60 Tauri commands, 12 events, centralized bridge, and 7 cross-language policy invariants |
| **Design Tokens & AA Contrast**   | `scripts/check-design.mjs`  | `@layer` isolation, 156 semantic `--ui-*` tokens, 54 WCAG 2.2 AA contrast pairs (light & dark)                |

## Proving CSA / SSA Live

- **Automated Proof Suite:**

  ```bash
  node --import ./scripts/test-loader.mjs --test app/tests/ssa_proof.test.ts
  ```

  Proves (1) multi-instance isolation in one process, (2) bare 2-slice boot and the full N-1
  optional slice omission matrix (10 optional slices), (3) zero-touch drop-in synthetic `calculator`
  slice across all surfaces, and (4) Spine `EventLog` sticky replay, causal envelopes, and tombstone
  eviction.
