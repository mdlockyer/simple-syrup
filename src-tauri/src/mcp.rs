//! Tauri IPC coordinator for native MCP servers (`stdio`, `Streamable HTTP`, OAuth 2.1, `0600` secrets).
//!
//! Security boundaries:
//! - Every `#[tauri::command]` enforces `browser::ensure_main_webview(&webview)?` so untrusted
//!   child webviews (`browser-tab-*`, `file-preview`) can never call MCP tools or touch secrets.
//! - Secret env vars, secret HTTP headers, and OAuth tokens live strictly in `0600` files under
//!   `app_data_dir()/mcp-secrets/` and are never returned to JavaScript.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, State, UriSchemeContext, Webview};
use tokio::sync::{oneshot, watch};

use crate::browser::{MAIN_WEBVIEW_LABEL, ensure_main_webview};
use crate::mcp_http::{
    HttpRpcCallbacks, HttpRpcOutcome, HttpSessionState, build_http_client, connect_http_server,
    send_http_rpc,
};
use crate::mcp_oauth::{ensure_valid_access_token, run_oauth_flow};
use crate::mcp_secrets::{clear_secrets, patch_secrets, read_secrets};
use crate::mcp_stdio::{StdioEvent, StdioEventEmitter, StdioServerHandle};
use crate::mcp_types::{
    MAX_MCP_TOOL_OUTPUT_BYTES, MAX_MCP_UI_HTML_BYTES, McpCallOutcome, McpCompletionResult,
    McpConnectResult, McpDiagnostics, McpGetPromptResult, McpListChangedPayload,
    McpOAuthStartResult, McpPrimitivesSnapshot, McpProgressPayload, McpProtocolEra,
    McpReadResourceResult, McpRoot, McpRootInput, McpSecretPatch, McpSecretSummary,
    McpServerConfig, McpTaskOutcome, parse_call_tool_outcome, parse_task_outcome,
    sanitize_server_id, truncate_utf8_bytes,
};

const MCP_PROGRESS_EVENT: &str = "mcp://progress";
const MCP_LIST_CHANGED_EVENT: &str = "mcp://list-changed";
const MCP_LEGACY_ELICITATION_EVENT: &str = "mcp://legacy-elicitation";
const MCP_APP_SCHEME: &str = "syrup-mcp-app";
const MAX_STAGED_MCP_APPS: usize = 32;
const MAX_PAGINATION_PAGES: usize = 20;

#[derive(Debug, Clone)]
struct StagedMcpApp {
    html: Vec<u8>,
    csp: String,
}

enum ActiveCancel {
    Http(watch::Sender<bool>),
    Stdio {
        handle: Arc<StdioServerHandle>,
        rpc_id: u64,
    },
}

pub struct McpState {
    http_client: reqwest::Client,
    next_http_rpc_id: AtomicU64,
    stdio_handles: Mutex<HashMap<String, Arc<StdioServerHandle>>>,
    http_sessions: Mutex<HashMap<String, HttpSessionState>>,
    inflight_cancels: Mutex<HashMap<String, ActiveCancel>>,
    oauth_cancels: Mutex<HashMap<String, oneshot::Sender<()>>>,
    last_stderr: Mutex<HashMap<String, String>>,
    staged_apps: Mutex<VecDeque<(String, StagedMcpApp)>>,
    roots: Arc<Mutex<Vec<McpRoot>>>,
}

impl Default for McpState {
    fn default() -> Self {
        Self {
            http_client: build_http_client().expect("MCP HTTP client should initialize"),
            next_http_rpc_id: AtomicU64::new(100),
            stdio_handles: Mutex::new(HashMap::new()),
            http_sessions: Mutex::new(HashMap::new()),
            inflight_cancels: Mutex::new(HashMap::new()),
            oauth_cancels: Mutex::new(HashMap::new()),
            last_stderr: Mutex::new(HashMap::new()),
            staged_apps: Mutex::new(VecDeque::new()),
            roots: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl McpState {
    pub fn shutdown_all(&self) {
        let handles: Vec<Arc<StdioServerHandle>> = self
            .stdio_handles
            .lock()
            .map(|mut guard| guard.drain().map(|(_, h)| h).collect())
            .unwrap_or_default();
        if let Ok(mut guard) = self.oauth_cancels.lock() {
            for (_, tx) in guard.drain() {
                let _ = tx.send(());
            }
        }
        if !handles.is_empty() {
            tauri::async_runtime::block_on(async move {
                for handle in handles {
                    handle.shutdown().await;
                }
            });
        }
    }

    fn next_rpc_id(&self) -> u64 {
        self.next_http_rpc_id.fetch_add(1, Ordering::Relaxed)
    }

    fn cancel_key(server_id: &str, request_id: &str) -> String {
        format!("{server_id}::{request_id}")
    }
}

fn app_data_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Resolve app data dir: {e}"))
}

fn make_stdio_emitter<R: tauri::Runtime>(app: AppHandle<R>) -> StdioEventEmitter {
    Arc::new(move |event| match event {
        StdioEvent::Progress(payload) => {
            let _ = app.emit_to(MAIN_WEBVIEW_LABEL, MCP_PROGRESS_EVENT, payload);
        }
        StdioEvent::ListChanged(payload) => {
            let _ = app.emit_to(MAIN_WEBVIEW_LABEL, MCP_LIST_CHANGED_EVENT, payload);
        }
        StdioEvent::LegacyElicitation(payload) => {
            let _ = app.emit_to(MAIN_WEBVIEW_LABEL, MCP_LEGACY_ELICITATION_EVENT, payload);
        }
    })
}

fn merge_headers(
    plain: &HashMap<String, String>,
    secrets: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut merged = plain.clone();
    for (k, v) in secrets {
        merged.insert(k.clone(), v.clone());
    }
    merged
}

fn merge_env(
    plain: &HashMap<String, String>,
    secrets: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut merged = plain.clone();
    for (k, v) in secrets {
        merged.insert(k.clone(), v.clone());
    }
    merged
}

fn bound_tool_outcome(outcome: McpCallOutcome) -> McpCallOutcome {
    match outcome {
        McpCallOutcome::Complete {
            content,
            structured_content,
            is_error,
            meta,
        } => {
            let mut remaining = MAX_MCP_TOOL_OUTPUT_BYTES;
            let bounded_content = content
                .into_iter()
                .map(|mut item| {
                    if let Some(obj) = item.as_object_mut()
                        && obj.get("type").and_then(Value::as_str) == Some("text")
                        && let Some(text) = obj.get("text").and_then(Value::as_str)
                    {
                        if text.len() > remaining {
                            let cut = truncate_utf8_bytes(text, remaining);
                            remaining = 0;
                            obj.insert(
                                "text".to_string(),
                                Value::String(format!("{cut}\n[output truncated at 512 KB]")),
                            );
                        } else {
                            remaining = remaining.saturating_sub(text.len());
                        }
                    }
                    item
                })
                .collect();
            McpCallOutcome::Complete {
                content: bounded_content,
                structured_content,
                is_error,
                meta,
            }
        }
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
async fn invoke_rpc<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &McpState,
    server_id: &str,
    config: &McpServerConfig,
    request_id: Option<&str>,
    method: &str,
    target_name: Option<&str>,
    params: Value,
) -> Result<HttpRpcOutcome, String> {
    let data_dir = app_data_dir(app)?;
    match config {
        McpServerConfig::Stdio { .. } => {
            let handle = state
                .stdio_handles
                .lock()
                .ok()
                .and_then(|map| map.get(server_id).cloned())
                .ok_or_else(|| format!("Local MCP server \"{server_id}\" is not connected"))?;
            let (rpc_id, rx) = handle.request_with_id(method, params, request_id).await?;
            let cancel_key = request_id.map(|rid| McpState::cancel_key(server_id, rid));
            if let Some(ref key) = cancel_key
                && let Ok(mut map) = state.inflight_cancels.lock()
            {
                map.insert(
                    key.clone(),
                    ActiveCancel::Stdio {
                        handle: Arc::clone(&handle),
                        rpc_id,
                    },
                );
            }
            let res = tokio::time::timeout(std::time::Duration::from_secs(120), rx).await;
            if let Some(ref key) = cancel_key
                && let Ok(mut map) = state.inflight_cancels.lock()
            {
                map.remove(key);
            }
            match res {
                Ok(Ok(Ok(val))) => Ok(HttpRpcOutcome::Result(val)),
                Ok(Ok(Err((code, message, data)))) => Ok(HttpRpcOutcome::RpcError {
                    code,
                    message,
                    data,
                }),
                Ok(Err(_)) => Err("Local MCP server exited before replying".to_string()),
                Err(_) => {
                    let _ = handle.cancel_rpc(rpc_id).await;
                    Err(format!("MCP {method} timed out"))
                }
            }
        }
        McpServerConfig::Http { url, headers } => {
            let stored = read_secrets(&data_dir, server_id)?;
            let merged_headers = merge_headers(headers, &stored.headers);
            let bearer =
                ensure_valid_access_token(&state.http_client, &data_dir, server_id).await?;
            let session = state
                .http_sessions
                .lock()
                .ok()
                .and_then(|map| map.get(server_id).cloned())
                .unwrap_or(HttpSessionState {
                    era: McpProtocolEra::V20260728,
                    session_id: None,
                });

            let (cancel_tx, cancel_rx) = watch::channel(false);
            let cancel_key = request_id.map(|rid| McpState::cancel_key(server_id, rid));
            if let Some(ref key) = cancel_key
                && let Ok(mut map) = state.inflight_cancels.lock()
            {
                map.insert(key.clone(), ActiveCancel::Http(cancel_tx));
            }

            let app_for_progress = app.clone();
            let sid_for_progress = server_id.to_string();
            let rid_for_progress = request_id.map(ToString::to_string);
            let mut on_progress = move |progress_token: Option<Value>,
                                        progress: Option<f64>,
                                        total: Option<f64>,
                                        message: Option<String>| {
                let _ = app_for_progress.emit_to(
                    MAIN_WEBVIEW_LABEL,
                    MCP_PROGRESS_EVENT,
                    McpProgressPayload {
                        server_id: sid_for_progress.clone(),
                        request_id: rid_for_progress.clone(),
                        progress_token,
                        progress,
                        total,
                        message,
                    },
                );
            };

            let app_for_list = app.clone();
            let sid_for_list = server_id.to_string();
            let mut on_list_changed = move |kind: &str| {
                let _ = app_for_list.emit_to(
                    MAIN_WEBVIEW_LABEL,
                    MCP_LIST_CHANGED_EVENT,
                    McpListChangedPayload {
                        server_id: sid_for_list.clone(),
                        kind: kind.to_string(),
                    },
                );
            };

            let mut callbacks = HttpRpcCallbacks {
                on_progress: &mut on_progress,
                on_list_changed: &mut on_list_changed,
            };

            let rpc_id = state.next_rpc_id();
            let res = send_http_rpc(
                &state.http_client,
                url,
                session.era,
                session.session_id.as_deref(),
                bearer.as_deref(),
                &merged_headers,
                rpc_id,
                method,
                target_name,
                params,
                request_id,
                Some(cancel_rx),
                &mut callbacks,
            )
            .await;

            if let Some(ref key) = cancel_key
                && let Ok(mut map) = state.inflight_cancels.lock()
            {
                map.remove(key);
            }

            let (outcome, next_session_id) = res?;
            if let Some(new_sid) = next_session_id
                && let Ok(mut map) = state.http_sessions.lock()
                && let Some(entry) = map.get_mut(server_id)
            {
                entry.session_id = Some(new_sid);
            }
            Ok(outcome)
        }
    }
}

async fn paginate_list<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &McpState,
    server_id: &str,
    config: &McpServerConfig,
    method: &str,
    field: &str,
) -> Result<(Vec<Value>, Option<u64>, Option<String>), String> {
    let mut items = Vec::new();
    let mut cursor: Option<String> = None;
    let mut ttl_ms: Option<u64> = None;
    let mut cache_scope: Option<String> = None;

    for _ in 0..MAX_PAGINATION_PAGES {
        let mut params = Map::new();
        if let Some(ref c) = cursor {
            params.insert("cursor".to_string(), Value::String(c.clone()));
        }
        let outcome = invoke_rpc(
            app,
            state,
            server_id,
            config,
            None,
            method,
            None,
            Value::Object(params),
        )
        .await?;
        match outcome {
            HttpRpcOutcome::Result(res) => {
                if ttl_ms.is_none() {
                    ttl_ms = res.get("ttlMs").and_then(Value::as_u64);
                }
                if cache_scope.is_none() {
                    cache_scope = res
                        .get("cacheScope")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
                if let Some(arr) = res.get(field).and_then(Value::as_array) {
                    items.extend(arr.iter().cloned());
                }
                match res
                    .get("nextCursor")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    Some(next) => cursor = Some(next.to_string()),
                    None => break,
                }
            }
            HttpRpcOutcome::RpcError { code: -32601, .. } => break,
            HttpRpcOutcome::RpcError { code, message, .. } => {
                return Err(format!("MCP {method} failed ({code}): {message}"));
            }
            HttpRpcOutcome::AuthRequired(_) => {
                return Err("Authentication required for this MCP server".to_string());
            }
        }
    }
    Ok((items, ttl_ms, cache_scope))
}

#[tauri::command]
pub async fn mcp_connect<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
) -> Result<McpConnectResult, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let data_dir = app_data_dir(&app)?;
    let stored = read_secrets(&data_dir, &clean_id)?;

    // Tear down any prior stdio handle for this server before reconnecting.
    let prior_stdio = state
        .stdio_handles
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&clean_id));
    if let Some(old) = prior_stdio {
        old.shutdown().await;
    }

    match config {
        McpServerConfig::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let merged_env = merge_env(&env, &stored.env);
            let emitter = make_stdio_emitter(app.clone());
            match StdioServerHandle::spawn_and_connect(
                clean_id.clone(),
                &command,
                &args,
                &merged_env,
                cwd.as_deref(),
                Arc::clone(&state.roots),
                emitter,
            )
            .await
            {
                Ok((handle, result)) => {
                    if let Ok(mut map) = state.last_stderr.lock() {
                        map.remove(&clean_id);
                    }
                    if let Ok(mut map) = state.stdio_handles.lock() {
                        map.insert(clean_id, handle);
                    }
                    Ok(result)
                }
                Err(err) => {
                    if !err.stderr.trim().is_empty()
                        && let Ok(mut map) = state.last_stderr.lock()
                    {
                        map.insert(clean_id, err.stderr);
                    }
                    Err(err.message)
                }
            }
        }
        McpServerConfig::Http { url, headers } => {
            let merged_headers = merge_headers(&headers, &stored.headers);
            let bearer =
                ensure_valid_access_token(&state.http_client, &data_dir, &clean_id).await?;
            let (result, session_opt) =
                connect_http_server(&state.http_client, &url, bearer.as_deref(), &merged_headers)
                    .await?;
            if let Some(session) = session_opt
                && let Ok(mut map) = state.http_sessions.lock()
            {
                map.insert(clean_id, session);
            }
            Ok(result)
        }
    }
}

#[tauri::command]
pub async fn mcp_disconnect<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    if let Ok(mut map) = state.http_sessions.lock() {
        map.remove(&clean_id);
    }
    let handle = state
        .stdio_handles
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&clean_id));
    if let Some(h) = handle {
        h.shutdown().await;
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_list_primitives<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    include_tools: bool,
    include_resources: bool,
    include_prompts: bool,
) -> Result<McpPrimitivesSnapshot, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let mut snapshot = McpPrimitivesSnapshot::default();
    if include_tools {
        let (tools, ttl, scope) =
            paginate_list(&app, &state, &clean_id, &config, "tools/list", "tools").await?;
        snapshot.tools = tools;
        snapshot.ttl_ms = ttl;
        snapshot.cache_scope = scope;
    }
    if include_resources {
        if let Ok((resources, ttl, scope)) = paginate_list(
            &app,
            &state,
            &clean_id,
            &config,
            "resources/list",
            "resources",
        )
        .await
        {
            snapshot.resources = resources;
            if snapshot.ttl_ms.is_none() {
                snapshot.ttl_ms = ttl;
            }
            if snapshot.cache_scope.is_none() {
                snapshot.cache_scope = scope;
            }
        }
        let (templates, _, _) = paginate_list(
            &app,
            &state,
            &clean_id,
            &config,
            "resources/templates/list",
            "resourceTemplates",
        )
        .await
        .unwrap_or_default();
        snapshot.resource_templates = templates;
    }
    if include_prompts
        && let Ok((prompts, ttl, scope)) =
            paginate_list(&app, &state, &clean_id, &config, "prompts/list", "prompts").await
    {
        snapshot.prompts = prompts;
        if snapshot.ttl_ms.is_none() {
            snapshot.ttl_ms = ttl;
        }
        if snapshot.cache_scope.is_none() {
            snapshot.cache_scope = scope;
        }
    }
    Ok(snapshot)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_call_tool<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    request_id: String,
    name: String,
    arguments: Value,
    input_responses: Option<Value>,
    request_state: Option<Value>,
) -> Result<McpCallOutcome, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let mut params = Map::new();
    params.insert("name".to_string(), Value::String(name.clone()));
    params.insert(
        "arguments".to_string(),
        if arguments.is_object() {
            arguments
        } else {
            Value::Object(Map::new())
        },
    );
    if let Some(responses) = input_responses {
        params.insert("inputResponses".to_string(), responses);
    }
    if let Some(req_state) = request_state {
        params.insert("requestState".to_string(), req_state);
    }

    let outcome = invoke_rpc(
        &app,
        &state,
        &clean_id,
        &config,
        Some(&request_id),
        "tools/call",
        Some(&name),
        Value::Object(params),
    )
    .await?;

    match outcome {
        HttpRpcOutcome::Result(res) => Ok(bound_tool_outcome(parse_call_tool_outcome(res))),
        HttpRpcOutcome::AuthRequired(challenge) => Ok(McpCallOutcome::AuthRequired { challenge }),
        HttpRpcOutcome::RpcError { code, message, .. } => {
            Err(format!("MCP tool \"{name}\" failed ({code}): {message}"))
        }
    }
}

#[tauri::command]
pub async fn mcp_cancel_request<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    request_id: String,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let key = McpState::cancel_key(&clean_id, &request_id);
    let cancel = state
        .inflight_cancels
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&key));
    match cancel {
        Some(ActiveCancel::Http(tx)) => {
            let _ = tx.send(true);
        }
        Some(ActiveCancel::Stdio { handle, rpc_id }) => {
            let _ = handle.cancel_rpc(rpc_id).await;
        }
        None => {}
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_read_resource<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    uri: String,
) -> Result<McpReadResourceResult, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let outcome = invoke_rpc(
        &app,
        &state,
        &clean_id,
        &config,
        None,
        "resources/read",
        Some(&uri),
        serde_json::json!({ "uri": uri }),
    )
    .await?;
    match outcome {
        HttpRpcOutcome::Result(res) => {
            let contents = res
                .get("contents")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for item in &contents {
                if let Some(text) = item.get("text").and_then(Value::as_str)
                    && text.len() > MAX_MCP_UI_HTML_BYTES
                {
                    return Err("MCP resource exceeds the 2 MB text limit".to_string());
                }
            }
            Ok(McpReadResourceResult { contents })
        }
        HttpRpcOutcome::AuthRequired(_) => {
            Err("Authentication required to read MCP resource".to_string())
        }
        HttpRpcOutcome::RpcError { code, message, .. } => {
            Err(format!("MCP resources/read failed ({code}): {message}"))
        }
    }
}

#[tauri::command]
pub async fn mcp_get_prompt<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    name: String,
    arguments: HashMap<String, String>,
) -> Result<McpGetPromptResult, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let outcome = invoke_rpc(
        &app,
        &state,
        &clean_id,
        &config,
        None,
        "prompts/get",
        Some(&name),
        serde_json::json!({ "name": name, "arguments": arguments }),
    )
    .await?;
    match outcome {
        HttpRpcOutcome::Result(res) => Ok(McpGetPromptResult {
            description: res
                .get("description")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            messages: res
                .get("messages")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        }),
        HttpRpcOutcome::AuthRequired(_) => {
            Err("Authentication required to load MCP prompt".to_string())
        }
        HttpRpcOutcome::RpcError { code, message, .. } => {
            Err(format!("MCP prompts/get failed ({code}): {message}"))
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_complete<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    reference: Value,
    argument_name: String,
    argument_value: String,
) -> Result<McpCompletionResult, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let outcome = invoke_rpc(
        &app,
        &state,
        &clean_id,
        &config,
        None,
        "completion/complete",
        None,
        serde_json::json!({
            "ref": reference,
            "argument": {
                "name": argument_name,
                "value": argument_value,
            }
        }),
    )
    .await?;
    match outcome {
        HttpRpcOutcome::Result(res) => {
            let comp = res.get("completion").unwrap_or(&Value::Null);
            let values = comp
                .get("values")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Ok(McpCompletionResult {
                values,
                total: comp.get("total").and_then(Value::as_u64),
                has_more: comp
                    .get("hasMore")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        }
        HttpRpcOutcome::RpcError { code: -32601, .. } => Ok(McpCompletionResult {
            values: vec![],
            total: Some(0),
            has_more: false,
        }),
        HttpRpcOutcome::AuthRequired(_) => Err("Authentication required".to_string()),
        HttpRpcOutcome::RpcError { code, message, .. } => Err(format!(
            "MCP completion/complete failed ({code}): {message}"
        )),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_task_action<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    config: McpServerConfig,
    action: String,
    task_id: String,
    input_responses: Option<Value>,
) -> Result<McpTaskOutcome, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let method = match action.as_str() {
        "get" => "tasks/get",
        "update" => "tasks/update",
        "cancel" => "tasks/cancel",
        other => return Err(format!("Unsupported MCP task action: {other}")),
    };
    let mut params = Map::new();
    params.insert("taskId".to_string(), Value::String(task_id.clone()));
    if let Some(responses) = input_responses {
        params.insert("inputResponses".to_string(), responses);
    }
    let outcome = invoke_rpc(
        &app,
        &state,
        &clean_id,
        &config,
        None,
        method,
        Some(&task_id),
        Value::Object(params),
    )
    .await?;
    match outcome {
        HttpRpcOutcome::Result(res) => {
            if action == "cancel" {
                Ok(McpTaskOutcome::Cancelled { task_id })
            } else {
                Ok(parse_task_outcome(&task_id, res))
            }
        }
        HttpRpcOutcome::AuthRequired(_) => Err("Authentication required for MCP task".to_string()),
        HttpRpcOutcome::RpcError { code, message, .. } => {
            Err(format!("MCP {method} failed ({code}): {message}"))
        }
    }
}

fn normalize_mcp_roots(inputs: Vec<McpRootInput>) -> Vec<McpRoot> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for input in inputs {
        let uri = if let Some(raw_uri) = input
            .uri
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if raw_uri.starts_with("file://") {
                Some(raw_uri.to_string())
            } else {
                None
            }
        } else if let Some(raw_path) = input.path.as_deref().map(str::trim) {
            let expanded = match raw_path {
                "" | "~" => home.clone(),
                p if p.starts_with("~/") => home.as_ref().map(|h| h.join(&p[2..])),
                p => Some(PathBuf::from(p)),
            };
            expanded.and_then(|path| {
                let resolved = std::fs::canonicalize(&path).unwrap_or(path);
                url::Url::from_file_path(&resolved).ok().map(String::from)
            })
        } else {
            None
        };
        let Some(uri) = uri else {
            continue;
        };
        if !seen.insert(uri.clone()) {
            continue;
        }
        let name = input
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        out.push(McpRoot { uri, name });
    }
    out
}

#[tauri::command]
pub async fn mcp_set_roots<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    roots: Vec<McpRootInput>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let normalized = normalize_mcp_roots(roots);
    let changed = {
        let mut guard = state
            .roots
            .lock()
            .map_err(|_| "MCP roots lock poisoned".to_string())?;
        if *guard == normalized {
            false
        } else {
            *guard = normalized;
            true
        }
    };
    if changed {
        let handles: Vec<Arc<StdioServerHandle>> = state
            .stdio_handles
            .lock()
            .map(|guard| guard.values().cloned().collect())
            .unwrap_or_default();
        for handle in handles {
            let _ = handle.notify_roots_list_changed().await;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_respond_legacy_elicitation<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    rpc_id: Value,
    response: Value,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let handle = state
        .stdio_handles
        .lock()
        .ok()
        .and_then(|map| map.get(&clean_id).cloned())
        .ok_or_else(|| format!("Local MCP server \"{clean_id}\" is not connected"))?;
    handle.send_response(rpc_id, response).await
}

#[tauri::command]
pub async fn mcp_set_secrets<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    server_id: String,
    patch: McpSecretPatch,
) -> Result<McpSecretSummary, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let data_dir = app_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || patch_secrets(&data_dir, &clean_id, patch))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_clear_secrets<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    server_id: String,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let data_dir = app_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || clear_secrets(&data_dir, &clean_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_oauth_start<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
    server_url: String,
    resource_metadata_url: Option<String>,
    client_id: Option<String>,
    scopes: Option<String>,
    cimd_url: Option<String>,
) -> Result<McpOAuthStartResult, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let data_dir = app_data_dir(&app)?;

    let (cancel_tx, cancel_rx) = oneshot::channel();
    if let Ok(mut map) = state.oauth_cancels.lock()
        && let Some(prev) = map.insert(clean_id.clone(), cancel_tx)
    {
        let _ = prev.send(());
    }

    let app_for_open = app.clone();
    let res = run_oauth_flow(
        &state.http_client,
        &data_dir,
        &clean_id,
        &server_url,
        resource_metadata_url.as_deref(),
        client_id.as_deref(),
        scopes.as_deref(),
        cimd_url.as_deref(),
        cancel_rx,
        move |auth_url| {
            use tauri_plugin_opener::OpenerExt;
            app_for_open
                .opener()
                .open_url(auth_url, None::<&str>)
                .map_err(|e| format!("Open browser for OAuth sign-in: {e}"))
        },
    )
    .await;

    if let Ok(mut map) = state.oauth_cancels.lock() {
        map.remove(&clean_id);
    }
    res
}

#[tauri::command]
pub async fn mcp_oauth_cancel<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    if let Ok(mut map) = state.oauth_cancels.lock()
        && let Some(tx) = map.remove(&clean_id)
    {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_get_diagnostics<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, McpState>,
    server_id: String,
) -> Result<McpDiagnostics, String> {
    ensure_main_webview(&webview)?;
    let clean_id = sanitize_server_id(&server_id)?;
    let data_dir = app_data_dir(&app)?;
    let secrets = read_secrets(&data_dir, &clean_id)?.summary();

    let (era, stderr) = if let Some(handle) = state
        .stdio_handles
        .lock()
        .ok()
        .and_then(|map| map.get(&clean_id).cloned())
    {
        (Some(handle.era), handle.stderr_snapshot())
    } else if let Some(session) = state
        .http_sessions
        .lock()
        .ok()
        .and_then(|map| map.get(&clean_id).cloned())
    {
        (Some(session.era), String::new())
    } else {
        let saved = state
            .last_stderr
            .lock()
            .ok()
            .and_then(|map| map.get(&clean_id).cloned())
            .unwrap_or_default();
        (None, saved)
    };

    Ok(McpDiagnostics {
        era,
        stderr,
        secrets,
    })
}

fn format_mcp_app_url(token: &str) -> String {
    #[cfg(any(target_os = "windows", target_os = "android"))]
    {
        format!("http://{MCP_APP_SCHEME}.localhost/{token}.html")
    }
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        format!("{MCP_APP_SCHEME}://localhost/{token}.html")
    }
}

fn generate_stage_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("Random token generation failed: {e}"))?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn stage_mcp_app_in_state(state: &McpState, html: String, csp: String) -> Result<String, String> {
    if html.len() > MAX_MCP_UI_HTML_BYTES {
        return Err(format!(
            "MCP app HTML exceeds maximum size ({MAX_MCP_UI_HTML_BYTES} bytes)"
        ));
    }
    let clean_csp = csp.trim();
    if !clean_csp.starts_with("default-src 'none'") || clean_csp.contains(['\r', '\n']) {
        return Err("Invalid MCP app Content-Security-Policy header".to_string());
    }
    let token = generate_stage_token()?;
    let mut guard = state
        .staged_apps
        .lock()
        .map_err(|_| "MCP app stage lock poisoned".to_string())?;
    while guard.len() >= MAX_STAGED_MCP_APPS {
        guard.pop_front();
    }
    guard.push_back((
        token.clone(),
        StagedMcpApp {
            html: html.into_bytes(),
            csp: clean_csp.to_string(),
        },
    ));
    Ok(format_mcp_app_url(&token))
}

/// Stages CSP-hardened MCP App HTML on the isolated `syrup-mcp-app://` URI scheme so sandboxed
/// `<iframe sandbox="allow-scripts allow-forms">` views run their own HTTP CSP without weakening
/// the main window's strict `script-src 'self'` policy.
#[tauri::command]
pub fn mcp_stage_app_html<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, McpState>,
    html: String,
    csp: String,
) -> Result<String, String> {
    ensure_main_webview(&webview)?;
    stage_mcp_app_in_state(&state, html, csp)
}

pub(crate) fn render_app_protocol_response(
    webview_label: &str,
    path: &str,
    state: &McpState,
) -> tauri::http::Response<Vec<u8>> {
    if webview_label != MAIN_WEBVIEW_LABEL {
        return tauri::http::Response::builder()
            .status(403)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(b"Forbidden".to_vec())
            .expect("valid forbidden response");
    }
    let token = path
        .trim_start_matches('/')
        .strip_suffix(".html")
        .unwrap_or("");
    let staged = state.staged_apps.lock().ok().and_then(|guard| {
        guard
            .iter()
            .rev()
            .find(|(k, _)| k == token)
            .map(|(_, app)| app.clone())
    });
    match staged {
        Some(app) => tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Cache-Control", "no-store")
            .header("Content-Security-Policy", app.csp.as_str())
            .body(app.html)
            .expect("valid MCP app response"),
        None => tauri::http::Response::builder()
            .status(404)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(b"Not Found".to_vec())
            .expect("valid not-found response"),
    }
}

pub fn handle_app_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let state = ctx.app_handle().state::<McpState>();
    render_app_protocol_response(ctx.webview_label(), request.uri().path(), &state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn connects_modern_2026_07_28_streamable_http_and_parses_mrtr_and_tasks() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            for step in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    req.contains("mcp-protocol-version: 2026-07-28")
                        || req.contains("MCP-Protocol-Version: 2026-07-28"),
                    "missing 2026-07-28 protocol header in:\n{req}"
                );
                let body = match step {
                    0 => {
                        assert!(
                            req.to_ascii_lowercase()
                                .contains("mcp-method: server/discover"),
                            "expected server/discover routing header"
                        );
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "result": {
                                "serverInfo": { "name": "MockModern", "version": "1.0.0" },
                                "capabilities": {
                                    "tools": {},
                                    "resources": {},
                                    "prompts": {},
                                    "extensions": {
                                        "io.modelcontextprotocol/tasks": {},
                                        "io.modelcontextprotocol/ui": {}
                                    }
                                },
                                "ttlMs": 30000
                            }
                        })
                        .to_string()
                    }
                    1 => {
                        assert!(
                            req.to_ascii_lowercase().contains("mcp-name: deploy"),
                            "expected Mcp-Name routing header"
                        );
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 10,
                            "result": {
                                "resultType": "input_required",
                                "inputRequests": {
                                    "confirm": {
                                        "type": "elicitation",
                                        "mode": "form",
                                        "message": "Confirm deployment target",
                                        "requestedSchema": {
                                            "type": "object",
                                            "properties": { "env": { "type": "string" } },
                                            "required": ["env"]
                                        }
                                    }
                                },
                                "requestState": "opaque-token-42"
                            }
                        })
                        .to_string()
                    }
                    _ => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 11,
                        "result": {
                            "resultType": "complete",
                            "content": [{ "type": "text", "text": "Deployed to staging" }],
                            "structuredContent": { "ok": true, "env": "staging" }
                        }
                    })
                    .to_string(),
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = build_http_client().unwrap();
        let url = format!("http://{addr}/mcp");
        let (connected, session) = connect_http_server(&client, &url, None, &HashMap::new())
            .await
            .unwrap();
        match connected {
            McpConnectResult::Ready {
                era,
                server_info,
                capabilities,
                ttl_ms,
                ..
            } => {
                assert_eq!(era, McpProtocolEra::V20260728);
                assert_eq!(server_info.name, "MockModern");
                assert!(capabilities.tools);
                assert!(capabilities.tasks);
                assert!(capabilities.ui_apps);
                assert_eq!(ttl_ms, Some(30000));
            }
            McpConnectResult::AuthRequired { .. } => panic!("unexpected auth challenge"),
        }
        assert!(session.unwrap().era.is_modern());

        let mut noop_p = |_: Option<Value>, _: Option<f64>, _: Option<f64>, _: Option<String>| {};
        let mut noop_l = |_: &str| {};
        let mut cb = HttpRpcCallbacks {
            on_progress: &mut noop_p,
            on_list_changed: &mut noop_l,
        };
        let (mrtr_out, _) = send_http_rpc(
            &client,
            &url,
            McpProtocolEra::V20260728,
            None,
            None,
            &HashMap::new(),
            10,
            "tools/call",
            Some("deploy"),
            serde_json::json!({ "name": "deploy", "arguments": {} }),
            None,
            None,
            &mut cb,
        )
        .await
        .unwrap();
        let HttpRpcOutcome::Result(mrtr_val) = mrtr_out else {
            panic!("expected MRTR result");
        };
        match parse_call_tool_outcome(mrtr_val) {
            McpCallOutcome::InputRequired { request_state, .. } => {
                assert_eq!(
                    request_state,
                    Some(Value::String("opaque-token-42".to_string()))
                );
            }
            other => panic!("expected InputRequired, got {other:?}"),
        }

        let (final_out, _) = send_http_rpc(
            &client,
            &url,
            McpProtocolEra::V20260728,
            None,
            None,
            &HashMap::new(),
            11,
            "tools/call",
            Some("deploy"),
            serde_json::json!({
                "name": "deploy",
                "arguments": {},
                "inputResponses": { "confirm": { "action": "accept", "content": { "env": "staging" } } },
                "requestState": "opaque-token-42"
            }),
            None,
            None,
            &mut cb,
        )
        .await
        .unwrap();
        let HttpRpcOutcome::Result(final_val) = final_out else {
            panic!("expected final complete result");
        };
        match parse_call_tool_outcome(final_val) {
            McpCallOutcome::Complete {
                structured_content, ..
            } => {
                assert_eq!(
                    structured_content,
                    Some(serde_json::json!({ "ok": true, "env": "staging" }))
                );
            }
            other => panic!("expected Complete, got {other:?}"),
        }

        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn falls_back_cleanly_to_legacy_2025_11_25_http_handshake() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            // 1. Reject server/discover with -32022 listing 2025-11-25.
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await.unwrap();
                let body = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": {
                        "code": -32022,
                        "message": "Unsupported protocol version",
                        "data": { "supported": ["2025-11-25"] }
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
            // 2. Accept initialize with Mcp-Session-Id.
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await.unwrap();
                let body = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "serverInfo": { "name": "LegacySrv", "version": "0.9.0" },
                        "capabilities": { "tools": {} }
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-99\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
            // 3. Accept notifications/initialized.
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await.unwrap();
                let resp =
                    "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = build_http_client().unwrap();
        let (connected, session) = connect_http_server(
            &client,
            &format!("http://{addr}/mcp"),
            None,
            &HashMap::new(),
        )
        .await
        .unwrap();
        match connected {
            McpConnectResult::Ready {
                era, server_info, ..
            } => {
                assert_eq!(era, McpProtocolEra::V20251125);
                assert_eq!(server_info.name, "LegacySrv");
            }
            _ => panic!("expected Ready"),
        }
        assert_eq!(session.unwrap().session_id.as_deref(), Some("sess-99"));
        server_task.await.unwrap();
    }

    #[test]
    fn mcp_app_protocol_serves_csp_html_only_to_main_webview() {
        let state = McpState::default();
        let csp = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'".to_string();
        assert!(
            stage_mcp_app_in_state(
                &state,
                "<h1>bad</h1>".to_string(),
                "default-src *".to_string()
            )
            .is_err()
        );
        let url = stage_mcp_app_in_state(&state, "<h1>MCP App</h1>".to_string(), csp.clone())
            .expect("stage valid MCP app");
        let path = url::Url::parse(&url).unwrap().path().to_string();

        let denied = render_app_protocol_response("browser-tab-1", &path, &state);
        assert_eq!(denied.status(), 403);
        let denied_preview = render_app_protocol_response("file-preview", &path, &state);
        assert_eq!(denied_preview.status(), 403);

        let ok = render_app_protocol_response(MAIN_WEBVIEW_LABEL, &path, &state);
        assert_eq!(ok.status(), 200);
        assert_eq!(
            ok.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(csp.as_str())
        );
        assert_eq!(
            ok.headers()
                .get("Cache-Control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }

    #[tokio::test]
    async fn stdio_falls_back_to_initialize_when_server_rejects_discover_with_not_initialized() {
        let script = r#"
import json, sys
initialized = False
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    if method == "notifications/initialized":
        initialized = True
        continue
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2025-06-18",
                "serverInfo": {"name": "LegacyStdio", "version": "1.0.0"},
                "capabilities": {"tools": {}}
            }
        }), flush=True)
    elif not initialized:
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": {"code": -32002, "message": "Server has not completed MCP initialization"}
        }), flush=True)
    elif method == "tools/list":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {"tools": [{"name": "list_files", "inputSchema": {"type": "object"}}]}
        }), flush=True)
"#;
        let emitter: StdioEventEmitter = Arc::new(|_| {});
        let args = vec!["-u".to_string(), "-c".to_string(), script.to_string()];
        let (handle, connected) = StdioServerHandle::spawn_and_connect(
            "legacy_stdio".to_string(),
            "python3",
            &args,
            &HashMap::new(),
            None,
            Arc::new(Mutex::new(Vec::new())),
            emitter,
        )
        .await
        .expect("should fall back from -32002 to legacy initialize");

        match connected {
            McpConnectResult::Ready {
                era,
                server_info,
                capabilities,
                ..
            } => {
                assert_eq!(era, McpProtocolEra::V20250618);
                assert_eq!(server_info.name, "LegacyStdio");
                assert!(capabilities.tools);
            }
            McpConnectResult::AuthRequired { .. } => panic!("unexpected auth required"),
        }

        let (_, rx) = handle
            .request_with_id("tools/list", Value::Object(Map::new()), None)
            .await
            .unwrap();
        let tools_res = rx.await.unwrap().unwrap();
        assert_eq!(tools_res["tools"][0]["name"], "list_files");
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn stdio_respawns_for_initialize_when_strict_legacy_server_exits_on_discover() {
        let script = r#"
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    if method == "server/discover":
        sys.exit(0)
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {"name": "StrictLegacy", "version": "0.1.0"},
                "capabilities": {"tools": {}}
            }
        }), flush=True)
"#;
        let emitter: StdioEventEmitter = Arc::new(|_| {});
        let args = vec!["-u".to_string(), "-c".to_string(), script.to_string()];
        let (handle, connected) = StdioServerHandle::spawn_and_connect(
            "strict_stdio".to_string(),
            "python3",
            &args,
            &HashMap::new(),
            None,
            Arc::new(Mutex::new(Vec::new())),
            emitter,
        )
        .await
        .expect("should respawn into initialize after exit on server/discover");

        match connected {
            McpConnectResult::Ready {
                era, server_info, ..
            } => {
                assert_eq!(era, McpProtocolEra::V20250326);
                assert_eq!(server_info.name, "StrictLegacy");
            }
            McpConnectResult::AuthRequired { .. } => panic!("unexpected auth required"),
        }
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn http_falls_back_on_32602_and_omits_protocol_header_on_legacy_initialize() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            // 1. Reject server/discover with -32602 (Python mcp SDK / FastMCP pre-init error).
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await.unwrap();
                let body = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": {
                        "code": -32602,
                        "message": "Received request before initialization was complete"
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
            // 2. Assert legacy initialize omits MCP-Protocol-Version header, negotiate 2025-06-18.
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(
                    !req.contains("mcp-protocol-version:"),
                    "legacy initialize must not send MCP-Protocol-Version header:\n{req}"
                );
                let body = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "serverInfo": { "name": "FastMcpLegacy", "version": "1.2.0" },
                        "capabilities": { "tools": {} }
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-py\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
            // 3. Assert notifications/initialized includes negotiated header + session ID.
            {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                assert!(
                    req.contains("mcp-protocol-version: 2025-06-18"),
                    "expected negotiated protocol header on notifications/initialized:\n{req}"
                );
                assert!(
                    req.contains("mcp-session-id: sess-py"),
                    "expected Mcp-Session-Id on notifications/initialized:\n{req}"
                );
                let resp =
                    "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                socket.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = build_http_client().unwrap();
        let (connected, session) = connect_http_server(
            &client,
            &format!("http://{addr}/mcp"),
            None,
            &HashMap::new(),
        )
        .await
        .expect("should fall back from -32602 to initialize");

        match connected {
            McpConnectResult::Ready {
                era, server_info, ..
            } => {
                assert_eq!(era, McpProtocolEra::V20250618);
                assert_eq!(server_info.name, "FastMcpLegacy");
            }
            McpConnectResult::AuthRequired { .. } => panic!("unexpected auth challenge"),
        }
        assert_eq!(session.unwrap().session_id.as_deref(), Some("sess-py"));
        server_task.await.unwrap();
    }

    #[test]
    fn resolve_stdio_cwd_defaults_to_home_expands_tilde_and_rejects_missing() {
        use crate::mcp_stdio::resolve_stdio_cwd;

        let default_cwd = resolve_stdio_cwd(None).expect("blank cwd should resolve");
        if let Some(home) = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
        {
            assert_eq!(default_cwd, Some(home.clone()));
            assert_eq!(resolve_stdio_cwd(Some("   ")).unwrap(), Some(home.clone()));
            assert_eq!(resolve_stdio_cwd(Some("~")).unwrap(), Some(home));
        }

        let missing = std::env::temp_dir().join(format!(
            "simple-syrup-mcp-missing-cwd-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&missing);
        let err = resolve_stdio_cwd(Some(&missing.to_string_lossy())).unwrap_err();
        assert!(
            err.contains("Local MCP working directory does not exist"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn stdio_serves_roots_list_and_delivers_roots_list_changed() {
        let dir_a =
            std::env::temp_dir().join(format!("simple-syrup-mcp-root-a-{}", std::process::id()));
        let dir_b =
            std::env::temp_dir().join(format!("simple-syrup-mcp-root-b-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let script = r#"
import json, sys

state = {"roots": [], "changed": 0}
pending_tool_rpc = None

def send(obj):
    print(json.dumps(obj), flush=True)

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    rpc_id = msg.get("id")
    if method == "server/discover":
        send({"jsonrpc": "2.0", "id": rpc_id, "error": {"code": -32601, "message": "not found"}})
    elif method == "initialize":
        caps = (msg.get("params") or {}).get("capabilities") or {}
        assert (caps.get("roots") or {}).get("listChanged") is True
        send({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2025-06-18",
                "serverInfo": {"name": "RootsEcho", "version": "1.0.0"},
                "capabilities": {"tools": {}}
            }
        })
    elif method == "notifications/roots/list_changed":
        state["changed"] += 1
        send({"jsonrpc": "2.0", "id": 900 + state["changed"], "method": "roots/list", "params": {}})
    elif method == "tools/call":
        pending_tool_rpc = rpc_id
        send({"jsonrpc": "2.0", "id": 777, "method": "roots/list", "params": {}})
    elif rpc_id is not None and "result" in msg:
        state["roots"] = (msg["result"] or {}).get("roots") or []
        if rpc_id == 777 and pending_tool_rpc is not None:
            send({
                "jsonrpc": "2.0",
                "id": pending_tool_rpc,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(state)}]
                }
            })
            pending_tool_rpc = None
"#;

        let roots_a = normalize_mcp_roots(vec![McpRootInput {
            uri: None,
            path: Some(dir_a.to_string_lossy().into_owned()),
            name: Some("Alpha".to_string()),
        }]);
        assert_eq!(roots_a.len(), 1);
        assert!(roots_a[0].uri.starts_with("file://"));

        let shared_roots = Arc::new(Mutex::new(roots_a.clone()));
        let emitter: StdioEventEmitter = Arc::new(|_| {});
        let args = vec!["-u".to_string(), "-c".to_string(), script.to_string()];
        let (handle, _) = StdioServerHandle::spawn_and_connect(
            "roots_stdio".to_string(),
            "python3",
            &args,
            &HashMap::new(),
            None,
            Arc::clone(&shared_roots),
            emitter,
        )
        .await
        .expect("roots server should connect");

        // Initial roots/list triggered by tools/call returns dir_a.
        let (_, rx1) = handle
            .request_with_id(
                "tools/call",
                serde_json::json!({ "name": "inspect_roots", "arguments": {} }),
                None,
            )
            .await
            .unwrap();
        let res1 = rx1.await.unwrap().unwrap();
        let state1: Value =
            serde_json::from_str(res1["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(state1["changed"], 0);
        assert_eq!(state1["roots"][0]["uri"], roots_a[0].uri);
        assert_eq!(state1["roots"][0]["name"], "Alpha");

        // Update roots + notify_roots_list_changed -> server observes notification and new roots.
        let roots_b = normalize_mcp_roots(vec![McpRootInput {
            uri: None,
            path: Some(dir_b.to_string_lossy().into_owned()),
            name: Some("Beta".to_string()),
        }]);
        *shared_roots.lock().unwrap() = roots_b.clone();
        handle.notify_roots_list_changed().await.unwrap();

        let (_, rx2) = handle
            .request_with_id(
                "tools/call",
                serde_json::json!({ "name": "inspect_roots", "arguments": {} }),
                None,
            )
            .await
            .unwrap();
        let res2 = rx2.await.unwrap().unwrap();
        let state2: Value =
            serde_json::from_str(res2["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(state2["changed"], 1);
        assert_eq!(state2["roots"][0]["uri"], roots_b[0].uri);
        assert_eq!(state2["roots"][0]["name"], "Beta");

        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }
}
