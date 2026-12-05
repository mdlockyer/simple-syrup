# SPEC: `slices/python` (Python code execution)

## Purpose

Runs model-written Python in one persistent OS-sandboxed CPython kernel owned by the Rust desktop
host (reached through the injected `NativePythonHost`) and turns each run into a tool result the
conversation can hand back to the model. Interrupt (`SIGINT`) preserves variables.

## Public entrypoint

`createPythonSlice(deps)` returns:

| Member                                                  | Meaning                                                                                                                                                                                      |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capability`                                            | Open `ToolCapability` (`id: 'python'`, owns `simple-syrup:python` toggle, `presenter`, `buildCompactionLedger`, mounts `SessionFilesChanged` files and persists generated files to `blobs`). |
| `toolName`, `tool`, `instructions`                      | Model-visible tool definition and instructions for the local sandboxed Python 3 REPL.                                                                                                        |
| `run(code, { signal, sessionId?, uploads?, onPhase? })` | Run code; always resolves to a `PythonRunResult`, never rejects.                                                                                                                             |
| `runtime`                                               | Managed desktop Python installation: `status()` and `reset()`.                                                                                                                               |
| `RuntimeSetting`                                        | Settings row for runtime status and reset.                                                                                                                                                   |
| `dispose()`                                             | Unsubscribe from the Spine and clear listeners.                                                                                                                                              |

Also exports `createRuntimeSetting(managed)` for mounting the runtime status/reset row in the
native Settings window without instantiating a full kernel.

## Behavioural invariants

1. **One kernel, serialized.** Runs execute one at a time in call order. A run aborted while still
   queued resolves `aborted` without reaching the host.
2. **Abort before start.** A run whose signal is already aborted resolves `aborted` with
   `durationMs: 0` and never reaches the host.
3. **Session ownership.** The kernel belongs to the session of the last run. The native host scopes
   state by `sessionId`; switching forgets which uploads were staged and drops any pending restart
   notice.
4. **Restart notice, exactly once.** When the kernel restarts underneath a session (timeout, crash,
   RSS watchdog kill, or native `restarted`), the next result for that session starts with the
   `<python_kernel_reset>` notice. It is not repeated on later results.
5. **Uploads staged once & loud failures.** Each `(sessionId, uploadId)` is copied into the
   sandbox's read-only `uploads/` at most once per kernel lifetime. A kernel reset forgets staged
   uploads. If an upload's local blob is missing or `stageUpload` rejects, the run still proceeds,
   the failed upload is not marked synced (so a later run may retry), and a bounded
   `<python_uploads_warning>` listing each failed filename and reason is prepended to the tool
   output.
6. **Output to the model.** Text is stdout, then the trailing-expression repr, then the error, with
   `(no output)` when all are empty. Text longer than `outputLimit` is cut and ends with
   `[output truncated: N more characters]`. Image and presented-file notes follow the text.
7. **Presented files** arrive as bytes (`Uint8Array`) with name and MIME type.
8. **Lifecycle facts & reset serialization.** On `SessionDeleted` for the owning session, or on
   `SessionHistoryReplaced`, the kernel resets silently (no notice; the owner is gone). `reset()`
   invokes immediately to unblock any running cell, while subsequent `run()` calls wait for an
   in-flight reset before executing. If a background `reset()` rejects, the error is reported via
   `notify` (with no unhandled rejection) and a dirty-reset flag forces a retry before the next
   `run()` executes (failing loudly if the host still rejects).
9. **Runtime reset & interrupt reporting.** `runtime.reset()` awaits `native.resetRuntime()` and
   then awaits the silent kernel reset, propagating any failure to the caller. If
   `host.interrupt()` rejects during an abort, no unhandled rejection escapes, the error is reported
   via `notify`, and the aborted result text notes the signal failure.

## Facts

- **Consumes:** `SessionFilesChanged` (sticky), `SessionDeleted`, `SessionHistoryReplaced` (`spine/facts/session`).
- **Publishes:** none.

## Tunable parameters

| Parameter      | Default  | Meaning                                                     |
| :------------- | :------- | :---------------------------------------------------------- |
| `runTimeoutMs` | `120000` | Max time for one run once it is executing.                  |
| `outputLimit`  | `30000`  | Characters of text returned to the model before truncation. |

Image (6 per run) and presented-file (10 × 50 MB) caps are enforced by the Rust host and worker
(`src-tauri/src/python*.rs`, `src-tauri/src/python_worker.py`).
