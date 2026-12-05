# SPEC: `slices/history-backup` (lossless v4 ZIP archive import/export & Data settings)

## Purpose

Owns lossless `export_format_version: 4` ZIP archive export and import, the serialized backup queue
(import, export, clear), and the Settings window's **Data** tab (import/export/delete rows and
confirmation modals). Has zero imports from `slices/conversations` or any tool slice: reads/writes
sessions through `ChatArchiveSessionsPort` (via Tier-`1c` `@simple-syrup/lib-chat-archive-contract`)
and reads/writes all attachment and delivered artifact blobs through Spine `BlobStore`.

## Public entrypoint

`createHistoryBackupSlice(deps)` returns:

| Member                         | Meaning                                                                                         |
| :----------------------------- | :---------------------------------------------------------------------------------------------- |
| `exportHistory()`              | Exports all chats + local attachments/artifacts to `{ name, blob }` (`simple_syrup_data-…zip`). |
| `importHistory(file)`          | Validates manifest (`v4`), parses ZIP, and replaces all chats + blobs.                          |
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
   (`4`; `> 4` fails with `backupNewerVersion`, anything else including legacy `v3` fails with
   `backupInvalidVersion`) before calling `sessions.replaceHistory`, so an invalid file never
   aborts active replies.
3. **Lossless `v4` single-layer export & round-trip fidelity.** Exporting produces a single ZIP
   with `export_format_version: 4` containing `manifest.json`, `snapshot/sessions/{id}.json`,
   `snapshot/index.json`, and `snapshot/blobs/{id}_{name}` for every local image, non-image upload,
   and tool-delivered file (with zero duplicate entries). Re-importing restores every chat's
   `title`, `titleLocked`, `pinned`, `archived`, `archivedAt`, message tree and branch selections,
   `checkpoints`, structured `tool_use` / `tool_result` blocks (including delivered file versions,
   inline images/previewImages, `sources`, `frontStageNote`, `payload`, `capabilityState`, `usage`,
   `model`, `provider`, and `[ref:N]` citations), optional `customInstructions` (`{ text, enabled }`
   via the optional `preferences` port; archives without it leave existing preferences untouched,
   and `clearHistory()` never clears preferences), and all local blobs. Remote account-scoped file
   IDs (`serverId`, `serverProvider`, `imageFileIds`) and transient `progress` are scrubbed and
   never exported.
4. **Backward-compatible import of earlier dual-layer `v4` archives.** Older Simple Syrup `v4`
   exports that included legacy `chat_sessions/{id}.json`, `chat_session_index.json`, or
   `chat_sessions/{id}_files/...` image paths alongside `snapshot/` still import cleanly without
   data loss.
5. **Strict integrity & error surfacing.** Hostile paths, ZIP64, symlinks, oversized entries/JSON,
   corrupt `snapshot/index.json`, cyclic or dangling branch links, and missing declared blobs fail
   with `BackupError` without mutating existing chats. `DataSettings` displays the specific
   localized `BackupError` reason on import failure.
6. **Multi-instance isolation.** Zero module-level queues or stores; two instances operate
   independently.

## Facts

Consumes none; publishes none (`conversations` publishes `SessionHistoryReplaced` upon commit).
