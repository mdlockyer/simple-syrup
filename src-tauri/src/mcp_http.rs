//! Dual-era Streamable HTTP client for MCP (`2026-07-28` stateless core + `2025-*` fallback).
//!
//! - Modern (`2026-07-28`): single-endpoint POST with `MCP-Protocol-Version`, `Mcp-Method`,
//!   `Mcp-Name`, per-request `_meta.io.modelcontextprotocol/*`, zero sticky sessions.
//! - Legacy (`2025-11-25` / `2025-06-18` / `2025-03-26`): `initialize` -> `notifications/initialized`
//!   handshake and `Mcp-Session-Id` header propagation.
//! - Parses both `application/json` and request-scoped `text/event-stream` responses, forwarding
//!   `notifications/progress` and `notifications/*/list_changed` live.

use std::collections::HashMap;
use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value};
use tokio::sync::watch;
use url::Url;

use crate::mcp_oauth::{parse_www_authenticate, validate_oauth_url};
use crate::mcp_types::{
    MAX_MCP_TOOL_OUTPUT_BYTES, MCP_CLIENT_NAME, MCP_CLIENT_VERSION, MCP_LEGACY_PROTOCOL_VERSIONS,
    McpAuthChallenge, McpConnectResult, McpProtocolEra, client_capabilities_value,
    modern_client_meta, parse_server_capabilities, parse_server_info,
};

const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone)]
pub struct HttpSessionState {
    pub era: McpProtocolEra,
    pub session_id: Option<String>,
}

#[derive(Debug)]
pub enum HttpRpcOutcome {
    Result(Value),
    RpcError {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    AuthRequired(McpAuthChallenge),
}

pub struct HttpRpcCallbacks<'a> {
    pub on_progress:
        &'a mut (dyn FnMut(Option<Value>, Option<f64>, Option<f64>, Option<String>) + Send),
    pub on_list_changed: &'a mut (dyn FnMut(&str) + Send),
}

pub fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(HTTP_REQUEST_TIMEOUT)
        .connect_timeout(Duration::from_secs(15))
        .user_agent(format!("{MCP_CLIENT_NAME}/{MCP_CLIENT_VERSION}"))
        .build()
        .map_err(|e| format!("Build MCP HTTP client: {e}"))
}

fn validate_endpoint_url(raw: &str) -> Result<Url, String> {
    validate_oauth_url(raw, "MCP HTTP endpoint")
}

fn build_headers(
    era: McpProtocolEra,
    method: &str,
    target_name: Option<&str>,
    session_id: Option<&str>,
    bearer_token: Option<&str>,
    extra_headers: &HashMap<String, String>,
) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    if era.is_modern() || method != "initialize" {
        headers.insert(
            HeaderName::from_static("mcp-protocol-version"),
            HeaderValue::from_static(era.as_str()),
        );
    }
    if era.is_modern() {
        if let Ok(val) = HeaderValue::from_str(method) {
            headers.insert(HeaderName::from_static("mcp-method"), val);
        }
        if let Some(name) = target_name.filter(|s| !s.is_empty())
            && let Ok(val) = HeaderValue::from_str(name)
        {
            headers.insert(HeaderName::from_static("mcp-name"), val);
        }
    } else if let Some(sid) = session_id
        && let Ok(val) = HeaderValue::from_str(sid)
    {
        headers.insert(HeaderName::from_static("mcp-session-id"), val);
    }
    for (k, v) in extra_headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.trim().as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    if let Some(token) = bearer_token
        && !headers.contains_key(AUTHORIZATION)
        && let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}"))
    {
        headers.insert(AUTHORIZATION, val);
    }
    Ok(headers)
}

fn attach_params_meta(
    era: McpProtocolEra,
    mut params: Value,
    progress_token: Option<&str>,
) -> Value {
    let map = match params.as_object_mut() {
        Some(_) => params,
        None => Value::Object(Map::new()),
    };
    let Some(obj) = map.as_object() else {
        return map;
    };
    let mut out = obj.clone();
    let mut meta = out
        .get("_meta")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if era.is_modern() {
        for (k, v) in modern_client_meta(progress_token) {
            meta.entry(k).or_insert(v);
        }
    } else if let Some(token) = progress_token {
        meta.insert(
            "progressToken".to_string(),
            Value::String(token.to_string()),
        );
    }
    if !meta.is_empty() {
        out.insert("_meta".to_string(), Value::Object(meta));
    }
    Value::Object(out)
}

fn handle_jsonrpc_message(
    msg: Value,
    expected_id: u64,
    callbacks: &mut HttpRpcCallbacks<'_>,
) -> Option<HttpRpcOutcome> {
    if let Some(method) = msg.get("method").and_then(Value::as_str)
        && msg.get("id").is_none()
    {
        match method {
            "notifications/progress" => {
                if let Some(params) = msg.get("params") {
                    (callbacks.on_progress)(
                        params.get("progressToken").cloned(),
                        params.get("progress").and_then(Value::as_f64),
                        params.get("total").and_then(Value::as_f64),
                        params
                            .get("message")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                    );
                }
            }
            "notifications/tools/list_changed" => (callbacks.on_list_changed)("tools"),
            "notifications/resources/list_changed" => (callbacks.on_list_changed)("resources"),
            "notifications/prompts/list_changed" => (callbacks.on_list_changed)("prompts"),
            _ => {}
        }
        return None;
    }

    let id_matches = msg
        .get("id")
        .and_then(Value::as_u64)
        .is_some_and(|id| id == expected_id);
    if !id_matches {
        return None;
    }

    if let Some(err) = msg.get("error") {
        return Some(HttpRpcOutcome::RpcError {
            code: err.get("code").and_then(Value::as_i64).unwrap_or(-32603),
            message: err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("JSON-RPC error")
                .to_string(),
            data: err.get("data").cloned(),
        });
    }
    Some(HttpRpcOutcome::Result(
        msg.get("result").cloned().unwrap_or(Value::Null),
    ))
}

#[allow(clippy::too_many_arguments)]
pub async fn send_http_rpc(
    client: &reqwest::Client,
    url_raw: &str,
    era: McpProtocolEra,
    session_id: Option<&str>,
    bearer_token: Option<&str>,
    extra_headers: &HashMap<String, String>,
    rpc_id: u64,
    method: &str,
    target_name: Option<&str>,
    params: Value,
    progress_token: Option<&str>,
    mut cancel_rx: Option<watch::Receiver<bool>>,
    callbacks: &mut HttpRpcCallbacks<'_>,
) -> Result<(HttpRpcOutcome, Option<String>), String> {
    let url = validate_endpoint_url(url_raw)?;
    let headers = build_headers(
        era,
        method,
        target_name,
        session_id,
        bearer_token,
        extra_headers,
    )?;
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "method": method,
        "params": attach_params_meta(era, params, progress_token),
    });

    let req_fut = client.post(url).headers(headers).json(&body).send();
    let mut response = match cancel_rx.as_mut() {
        Some(rx) => tokio::select! {
            _ = rx.wait_for(|v| *v) => return Err("Request cancelled".to_string()),
            res = req_fut => res.map_err(|e| format!("MCP HTTP request failed: {e}"))?,
        },
        None => req_fut
            .await
            .map_err(|e| format!("MCP HTTP request failed: {e}"))?,
    };

    let status = response.status();
    let returned_session_id = response
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    if status.as_u16() == 401
        || (status.as_u16() == 403
            && response
                .headers()
                .get("www-authenticate")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|h| h.contains("insufficient_scope")))
    {
        let challenge = response
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok())
            .map(parse_www_authenticate)
            .unwrap_or(McpAuthChallenge {
                resource_metadata_url: None,
                scope: None,
                error: Some("unauthorized".to_string()),
                error_description: None,
            });
        return Ok((HttpRpcOutcome::AuthRequired(challenge), returned_session_id));
    }

    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        if let Ok(parsed) = serde_json::from_str::<Value>(&text)
            && let Some(err) = parsed.get("error")
        {
            return Ok((
                HttpRpcOutcome::RpcError {
                    code: err.get("code").and_then(Value::as_i64).unwrap_or(-32000),
                    message: err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("MCP HTTP error")
                        .to_string(),
                    data: err.get("data").cloned(),
                },
                returned_session_id,
            ));
        }
        return Err(format!(
            "MCP server returned HTTP {status}{}",
            if text.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", &text[..text.len().min(300)])
            }
        ));
    }

    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") {
        let mut sse_buf = String::new();
        let mut total_bytes: usize = 0;
        let max_stream_bytes = MAX_MCP_TOOL_OUTPUT_BYTES * 8;
        loop {
            let chunk = match cancel_rx.as_mut() {
                Some(rx) => tokio::select! {
                    _ = rx.wait_for(|v| *v) => return Err("Request cancelled".to_string()),
                    res = response.chunk() => res.map_err(|e| format!("Read MCP SSE stream: {e}"))?,
                },
                None => response
                    .chunk()
                    .await
                    .map_err(|e| format!("Read MCP SSE stream: {e}"))?,
            };
            let Some(bytes) = chunk else {
                break;
            };
            total_bytes = total_bytes.saturating_add(bytes.len());
            if total_bytes > max_stream_bytes {
                return Err("MCP SSE response exceeded size limit".to_string());
            }
            sse_buf.push_str(&String::from_utf8_lossy(&bytes));
            let normalized = sse_buf.replace("\r\n", "\n");
            let mut remainder = normalized.as_str();
            while let Some(idx) = remainder.find("\n\n") {
                let frame = &remainder[..idx];
                remainder = &remainder[idx + 2..];
                let mut data_lines = Vec::new();
                for line in frame.lines() {
                    if let Some(rest) = line.strip_prefix("data:") {
                        data_lines.push(rest.trim_start());
                    }
                }
                if !data_lines.is_empty() {
                    let payload = data_lines.join("\n");
                    if let Ok(msg) = serde_json::from_str::<Value>(&payload)
                        && let Some(outcome) = handle_jsonrpc_message(msg, rpc_id, callbacks)
                    {
                        return Ok((outcome, returned_session_id));
                    }
                }
            }
            sse_buf = remainder.to_string();
        }
        return Err("MCP SSE stream closed before returning a response".to_string());
    }

    let raw = response
        .text()
        .await
        .map_err(|e| format!("Read MCP HTTP response: {e}"))?;
    let parsed: Value =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid JSON-RPC response: {e}"))?;
    if let Some(outcome) = handle_jsonrpc_message(parsed, rpc_id, callbacks) {
        return Ok((outcome, returned_session_id));
    }
    Err("MCP HTTP response did not match request ID".to_string())
}

async fn send_http_notification(
    client: &reqwest::Client,
    url_raw: &str,
    era: McpProtocolEra,
    session_id: Option<&str>,
    bearer_token: Option<&str>,
    extra_headers: &HashMap<String, String>,
    method: &str,
) -> Result<(), String> {
    let url = validate_endpoint_url(url_raw)?;
    let headers = build_headers(era, method, None, session_id, bearer_token, extra_headers)?;
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "method": method,
    });
    let _ = client.post(url).headers(headers).json(&body).send().await;
    Ok(())
}

/// Discovers a remote Streamable HTTP MCP server using `2026-07-28` `server/discover`,
/// falling back automatically to legacy `initialize` + `notifications/initialized` if needed.
pub async fn connect_http_server(
    client: &reqwest::Client,
    url_raw: &str,
    bearer_token: Option<&str>,
    extra_headers: &HashMap<String, String>,
) -> Result<(McpConnectResult, Option<HttpSessionState>), String> {
    let mut noop_progress =
        |_: Option<Value>, _: Option<f64>, _: Option<f64>, _: Option<String>| {};
    let mut noop_list = |_: &str| {};
    let mut callbacks = HttpRpcCallbacks {
        on_progress: &mut noop_progress,
        on_list_changed: &mut noop_list,
    };

    // 1. Modern era probe: `server/discover` (`2026-07-28`).
    let discover_res = send_http_rpc(
        client,
        url_raw,
        McpProtocolEra::V20260728,
        None,
        bearer_token,
        extra_headers,
        1,
        "server/discover",
        None,
        Value::Object(Map::new()),
        None,
        None,
        &mut callbacks,
    )
    .await;

    let mut fallback_versions: Vec<McpProtocolEra> = MCP_LEGACY_PROTOCOL_VERSIONS
        .iter()
        .filter_map(|v| McpProtocolEra::from_version(v))
        .collect();

    match discover_res {
        Ok((HttpRpcOutcome::AuthRequired(challenge), _)) => {
            return Ok((McpConnectResult::AuthRequired { challenge }, None));
        }
        Ok((HttpRpcOutcome::Result(result), _)) => {
            let caps = result.get("capabilities").unwrap_or(&Value::Null);
            return Ok((
                McpConnectResult::Ready {
                    era: McpProtocolEra::V20260728,
                    server_info: parse_server_info(&result),
                    capabilities: parse_server_capabilities(caps),
                    instructions: result
                        .get("instructions")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    ttl_ms: result.get("ttlMs").and_then(Value::as_u64),
                },
                Some(HttpSessionState {
                    era: McpProtocolEra::V20260728,
                    session_id: None,
                }),
            ));
        }
        Ok((HttpRpcOutcome::RpcError { code, data, .. }, _)) => {
            // `-32022` UnsupportedProtocolVersionError may advertise `data.supported`;
            // any other JSON-RPC error (including `-32002` / `-32602` pre-init rejections on
            // `2025-*` servers) falls through to the legacy `initialize` handshake.
            if code == -32022
                && let Some(supported) = data
                    .as_ref()
                    .and_then(|d| d.get("supported"))
                    .and_then(Value::as_array)
            {
                let mut prioritized: Vec<McpProtocolEra> = supported
                    .iter()
                    .filter_map(Value::as_str)
                    .filter_map(McpProtocolEra::from_version)
                    .filter(|e| !e.is_modern())
                    .collect();
                for era in &fallback_versions {
                    if !prioritized.contains(era) {
                        prioritized.push(*era);
                    }
                }
                if !prioritized.is_empty() {
                    fallback_versions = prioritized;
                }
            }
        }
        Err(err) => {
            // Only fall back to legacy initialize on HTTP 400/404/405/422/500/501; surface
            // transport/DNS/TLS errors directly.
            if !(err.contains("HTTP 400")
                || err.contains("HTTP 404")
                || err.contains("HTTP 405")
                || err.contains("HTTP 422")
                || err.contains("HTTP 500")
                || err.contains("HTTP 501"))
            {
                return Err(err);
            }
        }
    }

    // 2. Legacy era fallback: `initialize` -> `notifications/initialized`.
    let mut last_error: Option<String> = None;
    for (rpc_id, preferred_legacy) in (2_u64..).zip(fallback_versions) {
        let init_params = serde_json::json!({
            "protocolVersion": preferred_legacy.as_str(),
            "capabilities": client_capabilities_value(),
            "clientInfo": {
                "name": MCP_CLIENT_NAME,
                "version": MCP_CLIENT_VERSION,
            },
        });
        let (outcome, session_id) = send_http_rpc(
            client,
            url_raw,
            preferred_legacy,
            None,
            bearer_token,
            extra_headers,
            rpc_id,
            "initialize",
            None,
            init_params,
            None,
            None,
            &mut callbacks,
        )
        .await?;

        match outcome {
            HttpRpcOutcome::AuthRequired(challenge) => {
                return Ok((McpConnectResult::AuthRequired { challenge }, None));
            }
            HttpRpcOutcome::RpcError { code, message, .. } => {
                let retryable_version = code == -32022
                    || message.to_ascii_lowercase().contains("protocol")
                    || message.to_ascii_lowercase().contains("version");
                last_error = Some(format!("MCP initialize failed ({code}): {message}"));
                if !retryable_version {
                    break;
                }
            }
            HttpRpcOutcome::Result(result) => {
                let negotiated = result
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .and_then(McpProtocolEra::from_version)
                    .unwrap_or(preferred_legacy);
                let _ = send_http_notification(
                    client,
                    url_raw,
                    negotiated,
                    session_id.as_deref(),
                    bearer_token,
                    extra_headers,
                    "notifications/initialized",
                )
                .await;
                let caps = result.get("capabilities").unwrap_or(&Value::Null);
                return Ok((
                    McpConnectResult::Ready {
                        era: negotiated,
                        server_info: parse_server_info(&result),
                        capabilities: parse_server_capabilities(caps),
                        instructions: result
                            .get("instructions")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        ttl_ms: None,
                    },
                    Some(HttpSessionState {
                        era: negotiated,
                        session_id,
                    }),
                ));
            }
        }
    }

    Err(last_error.unwrap_or_else(|| "MCP initialize failed".to_string()))
}
