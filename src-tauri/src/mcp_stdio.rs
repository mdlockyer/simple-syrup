//! Local `stdio` subprocess transport for desktop MCP servers (dual-era `2026-07-28` + `2025-*`).
//!
//! Security & reliability invariants:
//! - Spawns executables directly with `Command::new(cmd).args(args)` (never `sh -c`).
//! - Resolves the user's login-shell `PATH` once on macOS/Unix so Finder-launched `.app` bundles
//!   find `npx`, `uvx`, `node`, `python3`, etc.
//! - Isolates every child in its own Unix process group and tears down cleanly (`SIGTERM` -> `SIGKILL`).
//! - Bounds captured `stderr` to `MAX_MCP_STDERR_BYTES` for on-demand Settings diagnostics.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, oneshot};

use crate::mcp_types::{
    MAX_MCP_STDERR_BYTES, MCP_CLIENT_NAME, MCP_CLIENT_VERSION, MCP_LEGACY_PROTOCOL_VERSIONS,
    McpConnectResult, McpLegacyElicitationPayload, McpListChangedPayload, McpProgressPayload,
    McpProtocolEra, McpRoot, client_capabilities_value, modern_client_meta,
    parse_server_capabilities, parse_server_info,
};

const STDIO_RPC_TIMEOUT: Duration = Duration::from_secs(120);

pub type StdioEventEmitter = Arc<dyn Fn(StdioEvent) + Send + Sync>;

#[derive(Debug, Clone)]
pub enum StdioEvent {
    Progress(McpProgressPayload),
    ListChanged(McpListChangedPayload),
    LegacyElicitation(McpLegacyElicitationPayload),
}

type StdioRpcResult = Result<Value, (i64, String, Option<Value>)>;

struct PendingWaiter {
    tx: oneshot::Sender<StdioRpcResult>,
}

pub struct StdioServerHandle {
    pub era: McpProtocolEra,
    stdin: Arc<AsyncMutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, PendingWaiter>>>,
    next_id: AtomicU64,
    stderr_buf: Arc<Mutex<String>>,
    child_pid: Option<u32>,
    _child: Arc<AsyncMutex<Option<Child>>>,
}

#[derive(Debug, Clone)]
pub struct StdioConnectError {
    pub message: String,
    pub stderr: String,
}

#[cfg(unix)]
fn resolve_latest_nvm_bin(home: &str) -> Option<String> {
    let versions_dir = std::path::Path::new(home).join(".nvm/versions/node");
    let entries = std::fs::read_dir(&versions_dir).ok()?;
    let mut dirs: Vec<(Vec<u64>, std::path::PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let raw = name.to_string_lossy();
        let trimmed = raw.strip_prefix('v').unwrap_or(&raw);
        let parts: Vec<u64> = trimmed
            .split('.')
            .filter_map(|p| p.parse::<u64>().ok())
            .collect();
        let bin = path.join("bin");
        if bin.is_dir() {
            dirs.push((parts, bin));
        }
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    dirs.pop()
        .and_then(|(_, bin)| bin.to_str().map(ToString::to_string))
}

/// Resolves a usable `PATH` for GUI-launched macOS/Unix bundles where `PATH` defaults to `/usr/bin:/bin`.
pub fn resolve_user_path() -> &'static str {
    static RESOLVED_PATH: OnceLock<String> = OnceLock::new();
    RESOLVED_PATH
        .get_or_init(|| {
            let mut parts: Vec<String> = Vec::new();
            if let Ok(current) = std::env::var("PATH") {
                for entry in current.split(':').filter(|s| !s.is_empty()) {
                    parts.push(entry.to_string());
                }
            }
            #[cfg(unix)]
            {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
                if let Ok(output) = std::process::Command::new(&shell)
                    .args(["-lc", "printf %s \"$PATH\""])
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    && output.status.success()
                {
                    let shell_path = String::from_utf8_lossy(&output.stdout);
                    for entry in shell_path.split(':').filter(|s| !s.is_empty()) {
                        if !parts.iter().any(|existing| existing == entry) {
                            parts.push(entry.to_string());
                        }
                    }
                }
                let home = std::env::var("HOME").unwrap_or_default();
                let mut fallbacks = vec![
                    "/opt/homebrew/bin".to_string(),
                    "/opt/homebrew/sbin".to_string(),
                    "/usr/local/bin".to_string(),
                ];
                if !home.is_empty() {
                    if let Some(nvm_bin) = resolve_latest_nvm_bin(&home) {
                        fallbacks.push(nvm_bin);
                    }
                    fallbacks.extend([
                        format!("{home}/.fnm/current/bin"),
                        format!("{home}/.volta/bin"),
                        format!("{home}/.bun/bin"),
                        format!("{home}/Library/pnpm"),
                        format!("{home}/Library/pnpm/bin"),
                        format!("{home}/.pyenv/shims"),
                        format!("{home}/.asdf/shims"),
                        format!("{home}/.local/share/mise/shims"),
                        format!("{home}/.local/bin"),
                        format!("{home}/.cargo/bin"),
                    ]);
                }
                for entry in fallbacks {
                    if !entry.is_empty()
                        && std::path::Path::new(&entry).exists()
                        && !parts.iter().any(|existing| existing == &entry)
                    {
                        parts.push(entry);
                    }
                }
            }
            parts.join(":")
        })
        .as_str()
}

fn append_bounded_stderr(buf: &Arc<Mutex<String>>, chunk: &str) {
    if let Ok(mut guard) = buf.lock() {
        guard.push_str(chunk);
        if guard.len() > MAX_MCP_STDERR_BYTES {
            let excess = guard.len() - MAX_MCP_STDERR_BYTES;
            let mut cut = excess;
            while cut < guard.len() && !guard.is_char_boundary(cut) {
                cut += 1;
            }
            guard.drain(..cut);
        }
    }
}

#[cfg(unix)]
fn signal_child_group(pid: u32, sig: libc::c_int) {
    if let Ok(pgid) = i32::try_from(pid)
        && pgid > 0
    {
        // SAFETY: Sending POSIX signal to the dedicated child process group created via `process_group(0)`.
        let _ = unsafe { libc::kill(-pgid, sig) };
    }
}

pub(crate) fn resolve_stdio_cwd(cwd: Option<&str>) -> Result<Option<PathBuf>, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = match raw {
            "~" => home.ok_or_else(|| "HOME is not set".to_string())?,
            path if path.starts_with("~/") => {
                let base = home.ok_or_else(|| "HOME is not set".to_string())?;
                base.join(&path[2..])
            }
            path => PathBuf::from(path),
        };
        if !candidate.is_dir() {
            return Err(format!(
                "Local MCP working directory does not exist: {}",
                candidate.display()
            ));
        }
        return Ok(Some(candidate));
    }
    Ok(home.filter(|h| h.is_dir()))
}

impl StdioServerHandle {
    fn spawn_process(
        server_id: String,
        command: &str,
        args: &[String],
        env: &HashMap<String, String>,
        cwd: Option<&str>,
        roots: Arc<Mutex<Vec<McpRoot>>>,
        emitter: StdioEventEmitter,
    ) -> Result<Self, String> {
        let trimmed_cmd = command.trim();
        if trimmed_cmd.is_empty() {
            return Err("Local MCP server command cannot be empty".to_string());
        }
        let resolved_cwd = resolve_stdio_cwd(cwd)?;
        let mut cmd = Command::new(trimmed_cmd);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let user_path = resolve_user_path();
        if !user_path.is_empty() {
            cmd.env("PATH", user_path);
        }
        for (k, v) in env {
            cmd.env(k, v);
        }
        if let Some(dir) = resolved_cwd {
            cmd.current_dir(dir);
        }
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start local MCP command \"{trimmed_cmd}\": {e}"))?;
        let child_pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "MCP child missing stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "MCP child missing stdout".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "MCP child missing stderr".to_string())?;

        let pending: Arc<Mutex<HashMap<u64, PendingWaiter>>> = Arc::new(Mutex::new(HashMap::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let stdin_arc = Arc::new(AsyncMutex::new(stdin));

        // Background stderr reader (bounded ring buffer).
        let stderr_clone = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut reader = stderr;
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        append_bounded_stderr(&stderr_clone, &String::from_utf8_lossy(&chunk[..n]));
                    }
                }
            }
        });

        // Background stdout JSON-RPC line router.
        let pending_clone = Arc::clone(&pending);
        let sid_clone = server_id;
        let emitter_clone = emitter;
        let stdin_for_reader = Arc::clone(&stdin_arc);
        let roots_for_reader = Arc::clone(&roots);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                // Server notification or server-initiated legacy request.
                if let Some(method) = msg.get("method").and_then(Value::as_str) {
                    if let Some(rpc_id) = msg.get("id").cloned() {
                        if method == "roots/list" {
                            let snapshot = roots_for_reader
                                .lock()
                                .map(|guard| guard.clone())
                                .unwrap_or_default();
                            let reply = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": {
                                    "roots": snapshot
                                }
                            });
                            if let Ok(mut encoded) = serde_json::to_string(&reply) {
                                encoded.push('\n');
                                let mut guard = stdin_for_reader.lock().await;
                                let _ = guard.write_all(encoded.as_bytes()).await;
                                let _ = guard.flush().await;
                            }
                        } else if method == "elicitation/create" {
                            let params = msg.get("params").unwrap_or(&Value::Null);
                            let mode = params
                                .get("mode")
                                .and_then(Value::as_str)
                                .unwrap_or("form")
                                .to_string();
                            let message = params
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Server requested input")
                                .to_string();
                            emitter_clone(StdioEvent::LegacyElicitation(
                                McpLegacyElicitationPayload {
                                    server_id: sid_clone.clone(),
                                    rpc_id,
                                    mode,
                                    message,
                                    requested_schema: params.get("requestedSchema").cloned(),
                                    url: params
                                        .get("url")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                    elicitation_id: params
                                        .get("elicitationId")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                },
                            ));
                        }
                        continue;
                    }
                    match method {
                        "notifications/progress" => {
                            if let Some(params) = msg.get("params") {
                                emitter_clone(StdioEvent::Progress(McpProgressPayload {
                                    server_id: sid_clone.clone(),
                                    request_id: None,
                                    progress_token: params.get("progressToken").cloned(),
                                    progress: params.get("progress").and_then(Value::as_f64),
                                    total: params.get("total").and_then(Value::as_f64),
                                    message: params
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                }));
                            }
                        }
                        "notifications/tools/list_changed" => {
                            emitter_clone(StdioEvent::ListChanged(McpListChangedPayload {
                                server_id: sid_clone.clone(),
                                kind: "tools".to_string(),
                            }));
                        }
                        "notifications/resources/list_changed" => {
                            emitter_clone(StdioEvent::ListChanged(McpListChangedPayload {
                                server_id: sid_clone.clone(),
                                kind: "resources".to_string(),
                            }));
                        }
                        "notifications/prompts/list_changed" => {
                            emitter_clone(StdioEvent::ListChanged(McpListChangedPayload {
                                server_id: sid_clone.clone(),
                                kind: "prompts".to_string(),
                            }));
                        }
                        _ => {}
                    }
                    continue;
                }

                // Response to a client request.
                if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                    let waiter = pending_clone
                        .lock()
                        .ok()
                        .and_then(|mut map| map.remove(&id));
                    if let Some(waiter) = waiter {
                        if let Some(err) = msg.get("error") {
                            let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                            let message = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("JSON-RPC error")
                                .to_string();
                            let _ = waiter
                                .tx
                                .send(Err((code, message, err.get("data").cloned())));
                        } else {
                            let _ = waiter
                                .tx
                                .send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                }
            }
            // Drain any remaining pending waiters if the child exits unexpectedly.
            if let Ok(mut map) = pending_clone.lock() {
                for (_, waiter) in map.drain() {
                    let _ = waiter.tx.send(Err((
                        -32000,
                        "Local MCP server process exited unexpectedly".to_string(),
                        None,
                    )));
                }
            }
        });

        Ok(Self {
            era: McpProtocolEra::V20260728,
            stdin: stdin_arc,
            pending,
            next_id: AtomicU64::new(1),
            stderr_buf,
            child_pid,
            _child: Arc::new(AsyncMutex::new(Some(child))),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_and_connect(
        server_id: String,
        command: &str,
        args: &[String],
        env: &HashMap<String, String>,
        cwd: Option<&str>,
        roots: Arc<Mutex<Vec<McpRoot>>>,
        emitter: StdioEventEmitter,
    ) -> Result<(Arc<Self>, McpConnectResult), StdioConnectError> {
        let mut handle = Self::spawn_process(
            server_id.clone(),
            command,
            args,
            env,
            cwd,
            Arc::clone(&roots),
            Arc::clone(&emitter),
        )
        .map_err(|message| StdioConnectError {
            message,
            stderr: String::new(),
        })?;

        // Dual-era discovery: probe `server/discover` (`2026-07-28`), fall back automatically to
        // legacy `initialize` (`2025-*`) on any JSON-RPC rejection (including `-32002` "not
        // initialized", `-32602` pre-init error, `-32601`, `-32600`, `-32022`) or child exit.
        let connect_result = match handle
            .raw_request(
                "server/discover",
                Value::Object(Map::new()),
                McpProtocolEra::V20260728,
                None,
            )
            .await
        {
            Ok(result) => {
                handle.era = McpProtocolEra::V20260728;
                let caps = result.get("capabilities").unwrap_or(&Value::Null);
                McpConnectResult::Ready {
                    era: McpProtocolEra::V20260728,
                    server_info: parse_server_info(&result),
                    capabilities: parse_server_capabilities(caps),
                    instructions: result
                        .get("instructions")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    ttl_ms: result.get("ttlMs").and_then(Value::as_u64),
                }
            }
            Err((code, discover_msg, data)) => {
                let mut candidates: Vec<McpProtocolEra> = Vec::new();
                if code == -32022
                    && let Some(supported) = data
                        .as_ref()
                        .and_then(|d| d.get("supported"))
                        .and_then(Value::as_array)
                {
                    for era in supported
                        .iter()
                        .filter_map(Value::as_str)
                        .filter_map(McpProtocolEra::from_version)
                        .filter(|e| !e.is_modern())
                    {
                        if !candidates.contains(&era) {
                            candidates.push(era);
                        }
                    }
                }
                for ver in MCP_LEGACY_PROTOCOL_VERSIONS {
                    if let Some(era) = McpProtocolEra::from_version(ver)
                        && !candidates.contains(&era)
                    {
                        candidates.push(era);
                    }
                }

                // Some strict `2025-*` stdio servers close stdout/exit if the very first message
                // isn't `initialize`; respawn cleanly once and open directly with `initialize`.
                if code == -32000 {
                    let prior_stderr = handle.stderr_snapshot();
                    handle.shutdown().await;
                    handle =
                        Self::spawn_process(server_id, command, args, env, cwd, roots, emitter)
                            .map_err(|message| StdioConnectError {
                                message,
                                stderr: prior_stderr,
                            })?;
                }

                let mut last_err: Option<(i64, String)> = None;
                let mut initialized: Option<(McpProtocolEra, Value)> = None;
                for &candidate in &candidates {
                    let init_params = serde_json::json!({
                        "protocolVersion": candidate.as_str(),
                        "capabilities": client_capabilities_value(),
                        "clientInfo": {
                            "name": MCP_CLIENT_NAME,
                            "version": MCP_CLIENT_VERSION,
                        },
                    });
                    match handle
                        .raw_request("initialize", init_params, candidate, None)
                        .await
                    {
                        Ok(init_res) => {
                            let negotiated = init_res
                                .get("protocolVersion")
                                .and_then(Value::as_str)
                                .and_then(McpProtocolEra::from_version)
                                .filter(|e| {
                                    MCP_LEGACY_PROTOCOL_VERSIONS.contains(&e.as_str())
                                        || e.is_modern()
                                })
                                .unwrap_or(candidate);
                            initialized = Some((negotiated, init_res));
                            break;
                        }
                        Err((err_code, msg, _)) => {
                            let retryable_version = err_code == -32022
                                || msg.to_ascii_lowercase().contains("protocol")
                                || msg.to_ascii_lowercase().contains("version");
                            last_err = Some((err_code, msg));
                            if !retryable_version {
                                break;
                            }
                        }
                    }
                }

                let Some((negotiated, init_res)) = initialized else {
                    let stderr = handle.stderr_snapshot();
                    handle.shutdown().await;
                    let reason = last_err.map(|(_, msg)| msg).unwrap_or_else(|| discover_msg);
                    let message = if stderr.trim().is_empty() {
                        format!("MCP initialize failed: {reason}")
                    } else {
                        format!("MCP initialize failed: {reason}\n{}", stderr.trim())
                    };
                    return Err(StdioConnectError { message, stderr });
                };

                handle.era = negotiated;
                let _ = handle
                    .send_notification("notifications/initialized", None)
                    .await;
                let caps = init_res.get("capabilities").unwrap_or(&Value::Null);
                McpConnectResult::Ready {
                    era: negotiated,
                    server_info: parse_server_info(&init_res),
                    capabilities: parse_server_capabilities(caps),
                    instructions: init_res
                        .get("instructions")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    ttl_ms: None,
                }
            }
        };

        Ok((Arc::new(handle), connect_result))
    }

    pub async fn request_with_id(
        &self,
        method: &str,
        params: Value,
        progress_token: Option<&str>,
    ) -> Result<(u64, oneshot::Receiver<StdioRpcResult>), String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| "MCP pending lock poisoned".to_string())?;
            map.insert(id, PendingWaiter { tx });
        }
        let mut obj = params.as_object().cloned().unwrap_or_default();
        let mut meta = obj
            .get("_meta")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if self.era.is_modern() {
            for (k, v) in modern_client_meta(progress_token) {
                meta.entry(k).or_insert(v);
            }
        } else if let Some(tok) = progress_token {
            meta.insert("progressToken".to_string(), Value::String(tok.to_string()));
        }
        if !meta.is_empty() {
            obj.insert("_meta".to_string(), Value::Object(meta));
        }
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": Value::Object(obj),
        });
        if let Err(err) = self.write_line(&payload).await {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            return Err(err);
        }
        Ok((id, rx))
    }

    async fn raw_request(
        &self,
        method: &str,
        params: Value,
        era: McpProtocolEra,
        progress_token: Option<&str>,
    ) -> Result<Value, (i64, String, Option<Value>)> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| (-32603, "MCP pending lock poisoned".to_string(), None))?;
            map.insert(id, PendingWaiter { tx });
        }
        let mut obj = params.as_object().cloned().unwrap_or_default();
        let mut meta = obj
            .get("_meta")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if era.is_modern() {
            for (k, v) in modern_client_meta(progress_token) {
                meta.entry(k).or_insert(v);
            }
        } else if let Some(tok) = progress_token {
            meta.insert("progressToken".to_string(), Value::String(tok.to_string()));
        }
        if !meta.is_empty() {
            obj.insert("_meta".to_string(), Value::Object(meta));
        }
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": Value::Object(obj),
        });
        if let Err(err) = self.write_line(&payload).await {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            return Err((-32000, err, None));
        }
        match tokio::time::timeout(STDIO_RPC_TIMEOUT, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err((
                -32000,
                "Local MCP server closed before replying".to_string(),
                None,
            )),
            Err(_) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                let _ = self.cancel_rpc(id).await;
                Err((-32001, format!("MCP {method} timed out"), None))
            }
        }
    }

    pub async fn cancel_rpc(&self, rpc_id: u64) -> Result<(), String> {
        self.send_notification(
            "notifications/cancelled",
            Some(serde_json::json!({
                "requestId": rpc_id,
                "reason": "Cancelled by user",
            })),
        )
        .await
    }

    pub async fn notify_roots_list_changed(&self) -> Result<(), String> {
        self.send_notification("notifications/roots/list_changed", None)
            .await
    }

    pub async fn send_notification(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> Result<(), String> {
        let payload = match params {
            Some(p) => serde_json::json!({ "jsonrpc": "2.0", "method": method, "params": p }),
            None => serde_json::json!({ "jsonrpc": "2.0", "method": method }),
        };
        self.write_line(&payload).await
    }

    pub async fn send_response(&self, rpc_id: Value, result: Value) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": result,
        });
        self.write_line(&payload).await
    }

    async fn write_line(&self, value: &Value) -> Result<(), String> {
        let mut line =
            serde_json::to_string(value).map_err(|e| format!("Serialize JSON-RPC: {e}"))?;
        line.push('\n');
        let mut guard = self.stdin.lock().await;
        guard
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("Write to MCP stdin failed: {e}"))?;
        guard
            .flush()
            .await
            .map_err(|e| format!("Flush MCP stdin failed: {e}"))?;
        Ok(())
    }

    pub fn stderr_snapshot(&self) -> String {
        self.stderr_buf
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub async fn shutdown(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.child_pid {
            signal_child_group(pid, libc::SIGTERM);
        }
        let mut child_guard = self._child.lock().await;
        if let Some(mut child) = child_guard.take() {
            let exited = tokio::time::timeout(Duration::from_millis(350), child.wait()).await;
            if exited.is_err() {
                #[cfg(unix)]
                if let Some(pid) = self.child_pid {
                    signal_child_group(pid, libc::SIGKILL);
                }
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
        }
    }
}
