# SPEC: `slices/conversations` (chats with DeepSeek)

## Purpose

Core chat domain: sessions and branching message trees, streaming replies, the domain-blind
client-tool loop, attachments and drafts, the composer's run menu (model, reasoning effort, tools), factory-scoped session
persistence, chat views, and the built-in Activity & Sources inspector.

Depth-2 layout: pure `kernel/` (types, session lifecycle & LRU eviction reducer, branch tree, reply
wire assembly, compaction policy, attachments/drafts rules, environment context, auto-title,
reading contracts, messages) ← five isolated cells (`cells/storage/`, `cells/compaction/`,
`cells/turn-loop/`, `cells/views/`, `cells/activity-inspector/`) ← thin `src/runtime.ts` and
`src/index.ts`. Sibling capabilities plug in through `@simple-syrup/lib-tools`, Spine `EventLog`
facts, Tier-`1c` `@simple-syrup/lib-chat-archive-contract`, and optional view ports.

## Public entrypoint

`createConversationsSlice(deps)` creates an isolated multi-instance slice and returns:

| Member                                                                                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stopReply(sessionId)`                                                                          | Stops that chat's in-flight reply or manual compaction.                                                                                                                                                                                                                                                                                                                                                                                      |
| `commands`                                                                                      | Headless commands: `init`, `newChat`, `selectSession`, `renameSession`, `pinSession`, `archiveSession`, `archiveAllActive`, `unarchiveAllArchived`, `exportSessionMarkdown`, `openSearch`, `closeSearch`, `loadSearchIndex`, `search`, `selectSearchHit`, `openFind`, `closeFind`, `findNext`, `findPrevious`, `removeSession`, `setDraft`, `attach`, `send`, `regenerate`, `continueReply`, `edit`, `selectVersion`, `compact`, `whenIdle`. |
| `getState()`, `subscribe(listener)`                                                             | Session summaries (newest first), `activeId`, `ready`, `replying` session IDs, and change subscription.                                                                                                                                                                                                                                                                                                                                      |
| `getReasoningEffort()`, `setReasoningEffort(level)`                                             | Instance-scoped numeric reasoning effort preset (`simple-syrup:reasoning-effort`, default `2`), set from the composer's run menu.                                                                                                                                                                                                                                                                                                            |
| `getChatMessages(id)`, `getChatCheckpoints(id)`, `useChatMessages(id)`                          | Loaded chat's visible branch and stored compaction checkpoints (empty while unloaded).                                                                                                                                                                                                                                                                                                                                                       |
| `getTurnSnapshot(sid, mid)`                                                                     | Referentially stable read-only live turn snapshot for a loaded assistant reply.                                                                                                                                                                                                                                                                                                                                                              |
| `activity`, `ActivityPanel({ topActions? })`                                                    | Built-in Activity & Sources inspector cell (non-null when `activityPanel` is provided): `togglePanel`, `inspectTurn`, `selectTurn`, `useActiveTarget`, `getSelection`, `getTarget`, `close`, reading position hooks, and right-hand drawer.                                                                                                                                                                                                  |
| `snapshotForExport()`, `replaceSessions(fn)`                                                    | Atomic storage ports consumed by `slices/history-backup` via Tier-`1c` contract.                                                                                                                                                                                                                                                                                                                                                             |
| `useHistoryState()`, `describeReplyNotice(msg)`                                                 | History replacement/empty state and localized reply error/template text.                                                                                                                                                                                                                                                                                                                                                                     |
| `useChatLifecycle()`, `useActiveSessionId()`                                                    | Lifecycle hooks for upload notices, persistence flush, mobile drawer, and init.                                                                                                                                                                                                                                                                                                                                                              |
| `Sider`, `MobileSider`, `SiderToolbar`                                                          | Session-list views. `SiderToolbar` is one element traveling with the desktop sidebar (`collapsed` \| `expanded`, showing `+` only while collapsed); the mobile drawer keeps its own toggle.                                                                                                                                                                                                                                                  |
| `ChatMain({ siderMode })`, `ChatSaveBanner`, `ChatSearchDialog`                                 | Main chat/welcome view (`siderMode`: `'absent' \| 'collapsed' \| 'expanded'`), top-right Settings trigger, save-failure banner, and shell-level chat search dialog (available even while `<FirstRun>` is shown).                                                                                                                                                                                                                             |
| `getArchivedChatsState()`, `useArchivedChatsState()`                                            | Live archived-chat snapshot (`replacing`, `activeCount`, `archived` sorted newest archived first) for Settings Data views and desktop Settings bridge.                                                                                                                                                                                                                                                                                       |
| `useArchivedChatsSettings`, `ArchivedChatsSettings`, `ArchivedChatsView`, `ArchivedChatsModals` | Settings → Data rows (`Archived chats` + `Archive all chats`), inline drill-in management subview, and confirmation modals bound to this slice instance.                                                                                                                                                                                                                                                                                     |
| `dispose()`                                                                                     | Aborts active streams, cancels timers, unsubscribes from `EventLog`, closes owned DB handle.                                                                                                                                                                                                                                                                                                                                                 |

Also exported for `app/main.tsx` and `app/settings/SettingsWindow.tsx` wiring: `createIndexedDbSessionStore`, `createArchivedChatsViews`.

## Ports (`ConversationsDeps`)

`log` (`EventLog`), `provider` (`ModelProvider`), `store` (`KeyValueStore` for
`simple-syrup:thinking`), `blobs` (`BlobStore`), optional `sessions` (`SessionStore`, defaults to
IndexedDB `simple-syrup-sessions`), optional `tools` (`ToolRegistry`), optional `activityPanel`
(`PanelSlot`), `getLocationLabel`, optional
`getCustomInstructions`, optional `onStreamTrace`, `autoTitle` (default `true`), optional `notify`
(`NoticePort`), and optional `ui` view slots.

## Spine facts

- **Publishes (sticky):** `ActiveSessionChanged` (key `'unit'`), `SessionFilesChanged` (key `sessionId`, tombstoned on delete/replace).
- **Publishes (discrete):** `SessionCreated`, `ReplyLifecycleChanged`, `ToolFileDelivered`, `SessionDeleted`, `SessionHistoryReplaced`.
- **Subscribes:** `BrowserControlTakenOver` (aborts active reply for that session).

## Behavioural invariants

1. **Multi-instance isolation.** Every store, draft map, upload queue, auto-title controller, and DB
   handle is scoped to the slice instance; `dispose()` aborts streams and detaches all listeners.
2. **Storage & lifecycle facts.** Deleting a session removes it from storage, tombstones its
   `SessionFilesChanged`, and publishes `SessionDeleted` once. Replacing history tombstones all
   `SessionFilesChanged` entries and publishes `SessionHistoryReplaced` once. Failed deletes or
   replacements publish nothing and leave state intact.
3. **Domain-blind tool loop.** Tool calls run once via `tools.run` in call order, scheduled by
   `tools.effectOf(name)`: consecutive `read` calls run concurrently up to `maxParallelReadCalls`,
   `spawn` returns immediately, and `session`/`artifact`/`interactive` run serially. Running blocks
   carry `status: 'running'` and optional `progress`; concurrent `read` batches reconcile citations
   in call order via `formatContentWithCitations`. Each call receives `declaredToolNames` and
   `enabledCapabilities` for the turn, and `forkMessages()` snapshots only completed rounds prior to
   the current tool batch (preserving Round-0 `continueReply` context when present) with
   `includeInProgressThinking: false` so parallel forks never carry dangling `tool_use` blocks or
   lead thinking signatures. Abort cancels queued calls cleanly.
4. **Turn lifecycle hooks.** `onTurnEndWithoutToolCalls` may inject a synthetic tool call;
   `onTurnSettled` runs once per turn on `done`/`user`/`interrupted` with the turn's
   `enabledCapabilities`; `onReplyHydrated` normalizes persisted `capabilityState[id]`.
5. **Static prompt.** `system` is assembled via `buildReplySystemPrompt` (core assistant identity +
   `tools.instructions(names, 'reply', enabledCapabilities)` + optional static `User preferences`
   tail from `getCustomInstructions()`, frozen once at turn start across all tool rounds), free of
   em dashes and byte-identical across reply turns, auto-titling, and manual/automatic compaction
   with the same declared tools and instructions. When `getCustomInstructions()` is
   empty/whitespace, `system` omits the tail entirely.
6. **Composer & run menu.** The composer holds only draft/attachments/send-stop; `+` (upload &
   compaction) and the run menu's pill open as corner-anchored `MorphMenu`s with no context meter.
   The run menu shows the model that answers next (`provider.modelSpec(provider.defaultModel)` and
   `provider.label`), the reasoning effort slider, and the tool switches (`tools.toggles` plus
   optional domain-blind `ui.composerSwitches`). The model is a row that drills into a model page
   only when the optional `ui.composerModelChooser` slot reports a choice (`isAvailable()`); the
   page renders the slot's `List`, and a pick returns to the first page. Reasoning effort is shown
   only as numbers (no level names anywhere): the slider has one detent per
   `reasoningLevelsOf(spec)` entry (`0..N` when the first is off, else `1..N`), with no numeric
   value readout in the section header, and is omitted along with its section for a model that does not reason. The stored preset (`simple-syrup:reasoning-effort`, legacy
   `simple-syrup:thinking: 'false'` reads as `0`) changes only when the user moves the slider;
   switching models clamps it for display only. The pill shows the model's name and nothing
   else (no reasoning glyph, no tool icons); its accessible name starts with that name. File drags
   target the composer itself (glowing on drag enter, pre-warming macOS Quick Look thumbnails via
   optional `ui.fileDrop`, and inserting tiles on drop rather than showing a full-screen overlay),
   and draft and sent attachments share unified 64px square/wide tiles with delayed (300ms) upload
   spinners. A draft image, PDF, or Markdown (`.md`, `.markdown`, up to the Markdown preview
   size) tile opens the attachment preview on click, Enter or Space, including while it uploads; a
   failed tile keeps click-to-retry and every other draft tile stays closed. The preview has no
   text and no controls of its own: a modal `<dialog>` named by the file, the scrim, and the file
   grown out of its tile, fitted inside the window margin (images never past their natural size;
   PDFs in a `blob:` frame and Markdown rendered with links as plain text, both on a sheet up to
   the sheet width). Escape, Space, or a click outside a PDF or Markdown sheet shrinks it back
   into its tile, or fades it in place when the tile has scrolled out of the tray; Left and Right
   step through the draft's previewable attachments in order.
7. **Branches.** Messages form a tree: send appends to the visible leaf; edit/regenerate create
   sibling branches; switching versions updates `selectedChildId` and re-publishes
   `SessionFilesChanged`.
8. **Requests, attachments, deferred tools, & retries.** All requests use standard
   `user`/`assistant` roles with change-only `<environment_context>` and (when the model supports
   deferred tools) change-only `<available_deferred_tools>` manifests (frozen per turn, re-emitted
   after compaction checkpoints, and emitting an empty-transition notice when deferred tools are
   removed). Persisted `loadedTools` on `tool_result` blocks replay as `tool_reference` blocks
   strictly filtered against active `declaredToolNames` (on both history and `inProgress`) so
   removed or disconnected tools never cause 400 errors; unloaded `defer_loading: true` schemas are
   excluded from upfront context estimates until referenced. Historical `thinking` is stripped
   across completed turns, and stopped/`max_tokens` prose continues via hidden `user`
   `CONTINUE_PROMPT`. Attachments and tool screenshots upload remotely when `provider.attachments`
   exists (re-uploading invalidated IDs up to `fileReuploadLimit`) or travel inline as base64
   otherwise. Pre-content network failures retry with exponential backoff up to `networkRetryLimit`;
   post-content failures keep partial text. Localized network errors (such as `requestTimedOut`)
   surface via `describeReplyNotice`.
9. **Front Stage & inline trace.** Delivered files deduplicate by `path ?? name` at latest version
   in first-seen order once streaming ends. Tool `images` promote to Front Stage only when no
   `previewImages` exist. `buildTurnWorkStrip` produces middot-free summaries from
   `ToolStepPresenter.summarize` and `frontStageNote` without escalating recovered mid-turn errors,
   preserving creation order for `liveTracks`, keeping unknown tool calls out of the live headline,
   and clearing completed-tool subtitles once the turn returns to thinking.
   Post-tool streaming text is held briefly (`holdsNarration`) so mid-turn narration does not flash as
   the final answer. Bounded inline traces retain running steps chronologically and open the
   Activity inspector focused on the clicked `callId`.
10. **Living session titles.** After each completed reply on an unlocked title, a detached
    cache-riding fork reuses `(model, system, tools, messages)` without mutating messages or
    `updatedAt`; any user mutation aborts an in-flight fork.
11. **Stream traces.** `onStreamTrace` reports sizes and timings without prompt or reply text.
12. **Branch-anchored compaction.** Five triggers (`turnStart`, `betweenRounds`, `manual`, `fit`,
    `overflow`) share one pipeline governed by a monotonic `ModelSpec` window policy. Normal
    compactions ride the active KV-cache prefix with thinking off; oversized spans chunk-fold while
    preserving prior checkpoints. Summaries must validate (`Goal` + `Next Steps`, no tool calls, no
    truncation/refusal); failed/aborted runs leave context intact. Checkpoints anchor to
    `(anchorMessageId, afterBlockIndex?)` on `Session.checkpoints`, isolating branches and pulling
    factual ledgers via `ToolRegistry.buildCompactionLedger`. Reactive `overflow` retries at most
    once per turn.
13. **Transcript minimap & reading position.** Desktop chats with `>= 2` turns and `>= 640 px` width
    show a 64 px `Minimap` gutter (reserving the column so content never shifts, hiding the native
    scrollbar while visible, collapsing on narrow/mobile layouts) with one section per turn, blue
    prompt markers, and checkpoint dividers. `readingLineY` eases top → middle → bottom across
    scroll progress so every turn becomes current somewhere; `getReadingPosition` publishes after
    scroll settles and immediately on navigation. Minimap/keyboard (`⌥↑`/`⌥↓`)/reveal jumps glide to
    24 px below top, pulse the prompt, and offer `⌥←` return on reader jumps longer than 1.2
    viewports (`cause: 'reveal'` never offers a return).
14. **Activity & Sources inspector (`cells/activity-inspector/`).** `PanelSlot` is the sole owner of
    open/closed state (zero shadow `panelOpen`). Header toggle opens in `follow_reading` mode;
    explicit inspection pins `(sessionId, messageId, tab)` until a reader scroll changes turn
    (`'reveal'` never releases a pin). Untargeted clicks on the displayed turn/tab toggle closed;
    `callId`-targeted clicks stay open, bump `focusNonce`, and expand/select the step. Displacement
    makes `getTarget()` report `null` while hidden and resumes without stale `focusedCallId` on
    re-open. `buildActivityTimeline` coalesces lanes, links multi-round thinking, promotes outputs
    to an `Outputs (N)` strip + lightbox, keeps failed steps quiet, keeps tabs mounted via `hidden`,
    and orders cited sources ahead of uncited ones.
15. **Pinning, archiving, Markdown export, local search, & in-chat find.**
    - `pinSession(id, pinned)` updates `pinned` without mutating `updatedAt`; pinned sessions appear
      in a dedicated `Pinned` group above date groups (ordered by `updatedAt` desc). Archived chats
      cannot be pinned.
    - `archiveSession(id, archived)` hides chats from the active sidebar without deleting them or
      mutating `updatedAt`: archiving clears `pinned`, stops any in-flight reply/compaction, clears
      `activeId` when archiving the active chat, preserves an optional explicit `archivedAt` (used
      by Undo-from-unarchive), and emits an `Undo` notice that restores prior `pinned` and
      `activeId` state. `archiveAllActive()` atomically archives all active chats, and
      `unarchiveAllArchived()` atomically restores all archived chats. Viewing an archived chat is
      read-only (blocking `send`, `edit`, `regenerate`, `continueReply`, `compact`, and
      `pinSession(id, true)` while keeping copy, branch switching, `⌘F`, Markdown export, and
      Activity/File inspection working) with an `Archived` header badge and a bottom `Unarchive`
      bar replacing the composer.
    - `exportSessionMarkdown(id)` exports only the active visible branch via `ui.saveFile` as
      readable `.md`, converting `[citation:N]` / `[ref:N]` markers into Markdown links, listing
      attachments/delivered files and Sources, and falling back to `describeReply` for notice-only
      replies.
    - IndexedDB v2 maintains a compact `searchIndex` object store atomically alongside `sessions`
      and `sessionSummaries` (with one-time lazy backfill for pre-v2 chats) so `Cmd+K` search works
      across titles, visible turns, and file names without hydrating the 5-session LRU cache; empty
      queries show active `Pinned`/`Recent` chats (falling back to `Archived` only when zero active
      chats exist), while non-empty queries search both active and archived chats (grouping archived
      hits under `Archived` below `Results`); selecting a message hit selects the chat and reveals
      the matched turn via `reading.revealTurn`.
    - `Cmd+F` opens a floating in-chat find bar backed by instance-scoped CSS Custom Highlights
      (`ui-find-match` / `ui-find-current`, never calling `CSS.highlights.clear()`), falling back to
      a turn-bubble landing pulse where unsupported; closing, switching chats, or unmounting clears
      highlights cleanly.

## Parameters

| Name                                                   | Default                                           |
| :----------------------------------------------------- | :------------------------------------------------ |
| Loaded chat details in memory (LRU)                    | `5` (plus active, streaming, and unsaved)         |
| Concurrent `read` calls (`maxParallelReadCalls`)       | `6`                                               |
| Network retries per turn / file re-uploads per request | `2` / `2` (`retryBaseDelayMs`: 1 s × 2ⁿ)          |
| Attachments per message / size / concurrency           | `50` / `64 MB` / `3`                              |
| Compaction line / verbatim retention                   | `70%` / `20K` (`<=200K`) → `50%` / `40K` (`>=1M`) |
| Narration hold / stall "Working…" delay                | `280 chars` or `1.2 s` / `1.5 s`                  |
| Inline trace preview cap                               | `6` steps                                         |
| Attachment preview window margin / sheet width         | `48 px` / `720 px`                                |
| Markdown preview size                                  | `1 MB` (1,048,576 bytes)                          |
| Reading settle / jump offset / return span             | `100 ms` / `24 px` / `1.2` viewports              |
| Activity scroll window / live bottom lock              | `250 ms` / `48 px`                                |
