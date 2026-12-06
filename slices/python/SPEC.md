# SPEC: `slices/python` (Python code execution)

## Purpose

Runs model-written Python in persistent CPython kernels owned by the Rust desktop host (reached
through the injected `NativePythonHost`), supporting both OS-sandboxed execution (default) and
unsandboxed host execution when the global Sandbox preference is off, plus isolated per-run workers
for parallel subagents. Interrupt (`SIGINT`) preserves variables.

## Public entrypoint

`createPythonSlice(deps)` returns:

| Member                                                                                      | Meaning                                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capability`                                                                                | Open `ToolCapability` (`id: 'python'`, owns `simple-syrup:python` toggle in Settings -> Tools and `simple-syrup:python-host-cwd`, `canAgentCall: true`, `presenter`, `buildCompactionLedger` with live REPL variables). |
| `toolName`, `tool`, `instructions`                                                          | Model-visible tool definition and mode/audience-aware instructions (`reply`/`agent`, sandboxed vs. host).                                                                                                               |
| `run(code, { signal, sessionId?, workerId?, sandboxed?, workingDir?, uploads?, onPhase? })` | Run code; always resolves to a `PythonRunResult`, never rejects.                                                                                                                                                        |
| `runtime`                                                                                   | Managed desktop Python installation: `status()` and `reset()`.                                                                                                                                                          |
| `RuntimeSetting`, `ToolSetting`                                                             | Settings rows for runtime status/reset and the unified Tools tab (master switch + progressive disclosure of host working folder and runtime).                                                                           |
| `dispose()`                                                                                 | Unsubscribe from the Spine and clear listeners.                                                                                                                                                                         |

Also exports `createRuntimeSetting(managed)` for mounting the runtime status/reset row in the
native Settings window without instantiating a full kernel.

## Behavioural invariants

1. **Per-worker serialization, parallel subagents.** Runs for the same lead session or the same
   `workerId` execute one at a time in call order; distinct `agent:<runId>` subagent workers execute
   concurrently. A run aborted while still queued resolves `aborted` without reaching the host.
2. **Abort before start.** A run whose signal is already aborted resolves `aborted` with
   `durationMs: 0` and never reaches the host.
3. **Sandbox & host routing.** Defaults to sandboxed execution (`sandboxed = true`). When the
   injected `sandbox` port is `false`, lead replies and general subagents run unsandboxed in the
   configured host working folder (`simple-syrup:python-host-cwd`, defaulting to `$HOME`), while any
   subagent caller with `caller.sandboxed === true` (such as `research`) is always forced sandboxed.
4. **Restart notice, exactly once.** When the lead kernel restarts underneath a session (timeout,
   crash, RSS watchdog kill, or native `restarted`), the next result for that session starts with
   the `<python_kernel_reset>` notice. It is not repeated on later results.
5. **Uploads staged once with logical paths & loud failures.** Each `(sessionId, uploadId)` is
   copied into the session's read-only uploads directory (passing `logicalPath` so updated workspace
   artifacts overwrite in place) at most once per kernel lifetime. A kernel reset forgets staged
   uploads. Missing blobs or `stageUpload` failures do not mark the upload synced and prepend a
   bounded `<python_uploads_warning>` listing each failed filename and reason.
6. **Error-preserving output & live REPL state.** Text is stdout, then trailing-expression repr,
   then error, with `(no output)` when all are empty. When output exceeds `outputLimit` and an
   `error` is present, the error/traceback is preserved intact at the bottom while stdout/repr above
   it is truncated with `… [stdout truncated: N more characters]`; otherwise text is cut at
   `outputLimit` with `… [output truncated: N more characters]`. Live top-level variable summaries
   (`globals`) returned by the worker are surfaced in `buildCompactionLedger`.
7. **Presented files** arrive as bytes (`Uint8Array`) with name and MIME type via a dedicated temp
   staging directory (never deleting host `working_dir` on worker teardown).
8. **Lifecycle facts & reset serialization.** On `SessionDeleted` for an active session, or on
   `SessionHistoryReplaced`, the affected kernel resets silently; untouched sessions do not trigger
   a reset. On `ReplyLifecycleChanged` (`phase: 'settled'`), ephemeral `agent:*` workers started for
   that session are reset and evicted. `reset()` serializes against subsequent runs and sets a dirty
   retry flag on failure.
9. **Runtime reset & interrupt reporting.** `runtime.reset()` awaits `native.resetRuntime()` and
   then awaits the silent kernel reset, propagating any failure to the caller. If
   `host.interrupt()` rejects during an abort, no unhandled rejection escapes, the error is reported
   via `notify`, and the aborted result text notes the signal failure.

## Facts

- **Consumes:** `SessionFilesChanged` (sticky), `SessionDeleted`, `SessionHistoryReplaced`, `ReplyLifecycleChanged` (`spine/facts/session`).
- **Publishes:** none.

## Tunable parameters

| Parameter      | Default  | Meaning                                                     |
| :------------- | :------- | :---------------------------------------------------------- |
| `runTimeoutMs` | `120000` | Max time for one run once it is executing.                  |
| `outputLimit`  | `30000`  | Characters of text returned to the model before truncation. |

Image (6 per run) and presented-file (10 × 50 MB) caps are enforced by the Rust host and worker
(`src-tauri/src/python*.rs`, `src-tauri/src/python_worker.py`).
