# SPEC: `slices/history-backup` (lossless v4 & v3 ZIP archive import/export & Data settings)

## Purpose

Owns lossless `export_format_version: 4` dual-layer ZIP archive export, backward-compatible
`v3` + `v4` ZIP import, the serialized backup queue (import, export, clear), and the Settings
dialog's **Data** tab (import/export/delete rows and confirmation modals). Has zero imports from
`slices/conversations` or any tool slice: reads/writes sessions through `ChatArchiveSessionsPort`
(via Tier-`1c` `@deepseek-chat/lib-chat-archive-contract`), reads/writes all attachment and
delivered artifact blobs through Spine `BlobStore`, and delegates portable v3 tool-block
serialization through `serializeToolBlock`.

## Public entrypoint

`createHistoryBackupSlice(deps)` returns:

| Member                         | Meaning                                                                                         |
| :----------------------------- | :---------------------------------------------------------------------------------------------- |
| `exportHistory()`              | Exports all chats + local attachments/artifacts to `{ name, blob }` (`simple_syrup_data-…zip`). |
| `importHistory(file)`          | Validates manifest (`v3` or `v4`), parses ZIP, and replaces all chats + blobs.                  |
| `clearHistory()`               | Replaces all local chats and blobs with an empty history.                                       |
| `historyErrorText(error)`      | Localized failure reason for `BackupError`, or `null`.                                          |
| `useDataSettings()`            | Controller hook for import/delete busy state and confirmation dialogs.                          |
| `DataSettings({ controller })` | The three Data settings rows (Import, Export, Delete all chats).                                |
| `DataModals({ controller })`   | Confirmation modals for destructive import overwrite and delete-all.                            |
| `dispose()`                    | Marks the slice disposed (no global state or dangling subscriptions).                           |

## Behavioural invariants

1. **Serialized queue.** Import, export, and clear execute sequentially on an instance-scoped queue
   so a concurrent clear never corrupts an in-flight export or import.
2. **Pre-flight manifest check.** `importHistory` validates ZIP magic and `manifest.json` version
   (`3` or `4`; `> 4` fails with `backupNewerVersion`, anything else with `backupInvalidVersion`)
   before calling `sessions.replaceHistory`, so an invalid file never aborts active replies.
3. **Lossless `v4` dual-layer export & round-trip fidelity.** Exporting produces a single ZIP with
   `export_format_version: 4` containing both:
   - the portable `v3` layer (`chat_sessions/{id}.json` via `serializeToolBlock`,
     `chat_session_index.json`, and `chat_sessions/{id}_files/...` for user image originals), and
   - the lossless `snapshot/` layer (`snapshot/sessions/{id}.json`, `snapshot/index.json`, and
     `snapshot/blobs/...` for non-image user uploads and tool-delivered files, referencing existing
     user image paths in `chat_sessions/{id}_files/...` with zero duplicate image bytes).
     Re-importing a `v4` archive restores every chat's `title`, `titleLocked`, `pinned`, `archived`,
     `archivedAt`, message tree
     and branch selections, `checkpoints`, structured `tool_use` / `tool_result` blocks (including
     delivered file versions, inline images/previewImages, `sources`, `frontStageNote`, `payload`,
     `capabilityState`, `usage`, `model`, `provider`, and `[ref:N]` citations), optional
     `customInstructions` (`{ text, enabled }`, stored in `snapshot/index.json` via the optional
     `preferences` port; legacy `v3` and `v4` archives without `customInstructions` leave existing
     preferences untouched, and `clearHistory()` never clears preferences), and all local image,
     non-image upload, and delivered artifact blobs. Remote account-scoped file IDs (`serverId`,
     `serverProvider`, `imageFileIds`) and transient `progress` are scrubbed and never exported.
4. **Backward-compatible `v3` import & open tool serialization.** Importing a `v3` archive (such as
   official `chat.deepseek.com` exports or `deepseek-chat <= 0.4.0` archives) preserves full v3
   parsing: `TOOL_SEARCH` and `TOOL_OPEN` reconstruct as client `web_search` / `web_scrape` tool
   blocks with `sources` intact, legacy `TOOL_FIND` and `READ_LINK` are ignored gracefully, and
   images restore with byte-sniffed MIME types. Portable v3 entries in `v4` exports delegate to
   `serializeToolBlock` (falling back to fenced Markdown for unrecognized tools).
5. **Strict integrity & error surfacing.** Hostile paths, ZIP64, symlinks, oversized entries/JSON,
   corrupt `snapshot/index.json`, cyclic or dangling branch links, and missing declared blobs fail
   with `BackupError` without mutating existing chats. `DataSettings` displays the specific
   localized `BackupError` reason on import failure.
6. **Multi-instance isolation.** Zero module-level queues or stores; two instances operate
   independently.

## Facts

Consumes none; publishes none (`conversations` publishes `SessionHistoryReplaced` upon commit).
