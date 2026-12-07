# SPEC: `slices/workspace-files` (per-session `outputs/` workspace, preview panel, & visual inspection)

## Purpose

A per-chat workspace of files drafted, edited, read, listed, visually inspected, and presented by
the model (`write_file`, `edit_file`, `read_file`, `list_files`, `preview_screenshot`,
`present_file`), backed by a real per-session `outputs/` directory (`SessionWorkspaceHost`) plus
versioned snapshots in `BlobStore` for presented artifacts and `v4` backups. Tracks per-path version
history, preview panel state (with `PanelSlot` as sole open/closed owner), and rendered/source
preview views with relative multi-file asset loading over `syrup-preview://`.

## Public entrypoint

`createWorkspaceFilesSlice({ log, panel, host, workspace?, getHostDirs?, blobs?, loadFile?, saveFile, copyText, views, notify?, newId? })`
returns:

| Member                                                                                    | Meaning                                                                                                                                                                           |
| :---------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capability`                                                                              | Open `ToolCapability` (`id: 'workspace-files'`, `read_file`/`list_files`/`preview_screenshot` → `'read'`, `write_file` → `'session'`, `present_file`/`edit_file` → `'artifact'`). |
| `declareTools()`, `instructions`, `handles(name)`, `toolNames`                            | The six file tools (`write_file`, `present_file`, `edit_file`, `read_file`, `list_files`, `preview_screenshot`; never rename persisted ones) and audience-aware guidance.         |
| `run(name, input, { records, replyId, sessionId? })`                                      | Runs one file tool; always resolves to `{ status, text, images?, previewImages?, file?, fileAction, durationMs }`.                                                                |
| `reveal`, `openFile`, `openDeliveredFile`, `openUploadFile`                               | Reveals or opens a file/version in the preview panel (`ToolFileDelivered` triggers `reveal` reactively).                                                                          |
| `togglePanel`, `closePanel`, `getSession`, `useSession`, `useHasFiles`, `refreshSnapshot` | Per-chat preview state (`activeKey`, `uploadKeys`, version pins, view modes, viewports).                                                                                          |
| `HeaderToggle`, `PreviewPanel({ records?, topActions? })`, `dispose()`                    | Views and Spine listener teardown.                                                                                                                                                |

Ports: `PanelSlot` (`spine/ports`), `BlobStore`, `NoticePort`, `PreviewHost` (desktop HTML/PDF
webview + offscreen capture), `SessionWorkspaceHost` (per-session `outputs/` storage, defaults to an
instance-scoped in-memory workspace), `WorkspaceViews`.

## Behavioural invariants

1. **Paths.** Trimmed, `\` → `/`, empty/`.`/`..` segments dropped so paths never escape workspace;
   paths normalizing to empty are rejected by every tool.
2. **Artifacts and versions.** Presented files sharing a normalized path (or name) form one artifact
   in first-appearance order. **One version = what one reply left a file as**: a subsequent save in
   the same `replyId` replaces that reply's latest version in place (same number); a new reply adds
   the next version. Existing stored numbers are preserved; latest is last; title is latest given;
   Python-produced records carry source `'python'`, others `'model'`. Uploads are never artifacts.
3. **`write_file`.** Writes UTF-8 `content` (`<= 10 MB`) into the session's `outputs/` directory
   without presenting a file card or opening File Preview.
4. **`present_file`.** Requires `path`; `content` is optional. When `content` is provided (`<= 10 MB`),
   writes to `outputs/` and presents in one call. When `content` is omitted, reads bytes from
   `outputs/` (or active host directories via `getHostDirs` when Sandbox is off, mirroring into
   `outputs/`), validates `<= 50 MB`, resolves MIME from explicit specific `mime_type` else
   extension, allocates a fresh id, and assigns version per invariant 2 without mutating earlier
   versions.
5. **`edit_file`.** Requires non-empty `edits: { old_text, new_text }[]` and an existing text file
   in `outputs/` (falling back to a presented artifact in `BlobStore`; uploads are not editable).
   Applies edits in order; each `old_text` must be non-empty and match exactly once; result
   `<= 10 MB`. Editing an unpresented draft updates `outputs/` silently without delivering a file;
   editing an already-presented file updates `outputs/` and delivers the updated version.
6. **`read_file`, `list_files`, and `preview_screenshot` (read-only & agent-accessible).**
   `read_file` checks `outputs/` first, then presented files, then uploads (latest first); rejects
   non-text files as `"not a UTF-8 text file"` and cuts text past 40,000 chars with a length note.
   `list_files` returns presented artifacts, unpresented draft files in `outputs/`, and deduplicated
   user attachments. `preview_screenshot` renders HTML, SVG, Mermaid (via `views.renderMermaidSvg`),
   PDF, or raster images through `host.capture` offscreen and returns both `images` and
   `previewImages` (so visual checks feed back to the model and Activity detail without cluttering
   the user's front-stage chat reply), plus dimensions and HTML console/runtime errors. All three
   expose read-only agent-audience definitions and instructions.
7. **Failures.** Always resolve `status: 'error'` without storing a file.
8. **Reveal, open, & toggle.** `reveal` activates the key, clears its version pin, and opens the
   panel only when `openPanel` allows (default: active chat only; background chats never hijack the
   active panel). Opening an older version pins it; opening latest clears the pin; opened uploads
   stay remembered. Toggling closes when open, or opens preserving a still-valid active key else the
   last given key.
9. **Per-chat state & lifecycle facts.** State is strictly per chat. Sticky `SessionFilesChanged`
   feeds `capability.run` and `PreviewPanel`; `ToolFileDelivered` reveals new files; `SessionDeleted`
   drops that chat and deletes its `outputs/` workspace; `SessionHistoryReplaced` clears all chats
   and clears all session workspaces. Opening an HTML preview lazily hydrates any missing presented
   blobs into `outputs/` for imported/pre-existing chats.
10. **Surfaces & RFC 4180 tables.** HTML and PDF render in the isolated native `PreviewHost`
    webview (passing `sessionId` and `entryPath` so relative assets in `outputs/` load over
    `syrup-preview://`); Markdown, Mermaid, SVG, images, CSV/TSV, and code render in-page. CSV/TSV
    supports quoted delimiters, `""`, embedded newlines, CRLF, leading BOM, padded short rows, and
    row-limit truncation.

## Parameters

| Name                      | Default             |
| :------------------------ | :------------------ |
| Text file size limit      | `10 MB`             |
| Presented file size limit | `50 MB`             |
| `read_file` cut           | `40,000` characters |
| Table row limit           | `2,000` rows        |
