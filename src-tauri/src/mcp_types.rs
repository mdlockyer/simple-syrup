//! Shared wire types, protocol constants, and policy limits for the native MCP host.
//!
//! Targets MCP `2026-07-28` (stateless core, `server/discover`, MRTR `input_required`,
//! `io.modelcontextprotocol/tasks`, `io.modelcontextprotocol/ui`) with automatic dual-era
//! fallback to legacy `2025-11-25` / `2025-06-18` / `2025-03-26` servers.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MCP_MODERN_PROTOCOL_VERSION: &str = "2026-07-28";
pub const MCP_LEGACY_PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
pub const MCP_CLIENT_NAME: &str = "simple-syrup";
pub const MCP_CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Cross-language policy limits verified by `scripts/check-ipc.mjs`.
pub const MAX_MCP_TOOL_OUTPUT_BYTES: usize = 512 * 1024;
pub const MAX_MCP_STDERR_BYTES: usize = 64 * 1024;
pub const MAX_MCP_UI_HTML_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum McpProtocolEra {
    #[serde(rename = "2026-07-28")]
    V20260728,
    #[serde(rename = "2025-11-25")]
    V20251125,
    #[serde(rename = "2025-06-18")]
    V20250618,
    #[serde(rename = "2025-03-26")]
    V20250326,
}

impl McpProtocolEra {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::V20260728 => "2026-07-28",
            Self::V20251125 => "2025-11-25",
            Self::V20250618 => "2025-06-18",
            Self::V20250326 => "2025-03-26",
        }
    }

    pub fn from_version(version: &str) -> Option<Self> {
        match version {
            "2026-07-28" => Some(Self::V20260728),
            "2025-11-25" => Some(Self::V20251125),
            "2025-06-18" => Some(Self::V20250618),
            "2025-03-26" => Some(Self::V20250326),
            _ => None,
        }
    }

    pub fn is_modern(self) -> bool {
        matches!(self, Self::V20260728)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRoot {
    pub uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRootInput {
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "transport",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerConfig {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerCapabilities {
    #[serde(default)]
    pub tools: bool,
    #[serde(default)]
    pub resources: bool,
    #[serde(default)]
    pub prompts: bool,
    #[serde(default)]
    pub completions: bool,
    #[serde(default)]
    pub tasks: bool,
    #[serde(default)]
    pub ui_apps: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInfo {
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub website_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAuthChallenge {
    #[serde(default)]
    pub resource_metadata_url: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub error_description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpConnectResult {
    Ready {
        era: McpProtocolEra,
        server_info: McpServerInfo,
        capabilities: McpServerCapabilities,
        #[serde(default)]
        instructions: Option<String>,
        #[serde(default)]
        ttl_ms: Option<u64>,
    },
    AuthRequired {
        challenge: McpAuthChallenge,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPrimitivesSnapshot {
    #[serde(default)]
    pub tools: Vec<Value>,
    #[serde(default)]
    pub resources: Vec<Value>,
    #[serde(default)]
    pub resource_templates: Vec<Value>,
    #[serde(default)]
    pub prompts: Vec<Value>,
    #[serde(default)]
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub cache_scope: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpCallOutcome {
    Complete {
        #[serde(default)]
        content: Vec<Value>,
        #[serde(default)]
        structured_content: Option<Value>,
        #[serde(default)]
        is_error: bool,
        #[serde(default)]
        meta: Option<Value>,
    },
    InputRequired {
        input_requests: Value,
        #[serde(default)]
        request_state: Option<Value>,
    },
    TaskCreated {
        task_id: String,
        status: String,
        #[serde(default)]
        status_message: Option<String>,
        #[serde(default)]
        poll_interval_ms: Option<u64>,
    },
    AuthRequired {
        challenge: McpAuthChallenge,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpTaskOutcome {
    Working {
        task_id: String,
        status: String,
        #[serde(default)]
        status_message: Option<String>,
        #[serde(default)]
        poll_interval_ms: Option<u64>,
    },
    InputRequired {
        task_id: String,
        input_requests: Value,
        #[serde(default)]
        status_message: Option<String>,
    },
    Completed {
        task_id: String,
        result: McpCallOutcome,
    },
    Failed {
        task_id: String,
        message: String,
    },
    Cancelled {
        task_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReadResourceResult {
    pub contents: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGetPromptResult {
    #[serde(default)]
    pub description: Option<String>,
    pub messages: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCompletionResult {
    pub values: Vec<String>,
    #[serde(default)]
    pub total: Option<u64>,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSecretPatch {
    #[serde(default)]
    pub set_env: HashMap<String, String>,
    #[serde(default)]
    pub remove_env: Vec<String>,
    #[serde(default)]
    pub set_headers: HashMap<String, String>,
    #[serde(default)]
    pub remove_headers: Vec<String>,
    #[serde(default)]
    pub clear_oauth: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSecretSummary {
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub has_oauth_token: bool,
    #[serde(default)]
    pub oauth_expires_at: Option<u64>,
    #[serde(default)]
    pub oauth_scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthStartResult {
    pub summary: McpSecretSummary,
    #[serde(default)]
    pub issuer: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDiagnostics {
    #[serde(default)]
    pub era: Option<McpProtocolEra>,
    pub stderr: String,
    pub secrets: McpSecretSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProgressPayload {
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_token: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpListChangedPayload {
    pub server_id: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLegacyElicitationPayload {
    pub server_id: String,
    pub rpc_id: Value,
    pub mode: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_schema: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation_id: Option<String>,
}

/// Builds the standard MCP `2026-07-28` per-request `_meta` envelope advertising client info
/// and capabilities (`elicitation` form+url, `tasks`, and `ui` MCP Apps).
pub fn modern_client_meta(progress_token: Option<&str>) -> serde_json::Map<String, Value> {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "io.modelcontextprotocol/protocolVersion".to_string(),
        Value::String(MCP_MODERN_PROTOCOL_VERSION.to_string()),
    );
    meta.insert(
        "io.modelcontextprotocol/clientInfo".to_string(),
        serde_json::json!({
            "name": MCP_CLIENT_NAME,
            "version": MCP_CLIENT_VERSION,
        }),
    );
    meta.insert(
        "io.modelcontextprotocol/clientCapabilities".to_string(),
        client_capabilities_value(),
    );
    if let Some(token) = progress_token {
        meta.insert(
            "progressToken".to_string(),
            Value::String(token.to_string()),
        );
    }
    meta
}

pub fn client_capabilities_value() -> Value {
    serde_json::json!({
        "roots": {
            "listChanged": true
        },
        "elicitation": {
            "form": {},
            "url": {}
        },
        "extensions": {
            "io.modelcontextprotocol/tasks": {},
            "io.modelcontextprotocol/ui": {
                "mimeTypes": ["text/html;profile=mcp-app"]
            }
        }
    })
}

/// Parses server capabilities from either `server/discover` (`2026-07-28`) or `initialize` (`2025-*`).
pub fn parse_server_capabilities(caps: &Value) -> McpServerCapabilities {
    let extensions = caps.get("extensions");
    let has_tasks = extensions
        .and_then(|ext| ext.get("io.modelcontextprotocol/tasks"))
        .is_some()
        || caps.get("tasks").is_some();
    let has_ui = extensions
        .and_then(|ext| ext.get("io.modelcontextprotocol/ui"))
        .is_some();
    McpServerCapabilities {
        tools: caps.get("tools").is_some(),
        resources: caps.get("resources").is_some(),
        prompts: caps.get("prompts").is_some(),
        completions: caps.get("completions").is_some(),
        tasks: has_tasks,
        ui_apps: has_ui,
    }
}

pub fn parse_server_info(result: &Value) -> McpServerInfo {
    let info = result
        .get("serverInfo")
        .or_else(|| {
            result
                .get("_meta")
                .and_then(|m| m.get("io.modelcontextprotocol/serverInfo"))
        })
        .unwrap_or(&Value::Null);
    McpServerInfo {
        name: info
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("MCP server")
            .to_string(),
        version: info
            .get("version")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        title: info
            .get("title")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        website_url: info
            .get("websiteUrl")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    }
}

/// Parses a `tools/call` JSON-RPC `result` object into a typed `McpCallOutcome`.
pub fn parse_call_tool_outcome(result: Value) -> McpCallOutcome {
    if let Some(result_type) = result.get("resultType").and_then(Value::as_str)
        && result_type == "input_required"
    {
        return McpCallOutcome::InputRequired {
            input_requests: result
                .get("inputRequests")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new())),
            request_state: result.get("requestState").cloned(),
        };
    }
    if let Some(task_obj) = result.get("task").and_then(Value::as_object)
        && let Some(task_id) = task_obj.get("taskId").and_then(Value::as_str)
    {
        return McpCallOutcome::TaskCreated {
            task_id: task_id.to_string(),
            status: task_obj
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("working")
                .to_string(),
            status_message: task_obj
                .get("statusMessage")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            poll_interval_ms: task_obj.get("pollInterval").and_then(Value::as_u64),
        };
    }
    if let Some(task_id) = result.get("taskId").and_then(Value::as_str)
        && result.get("content").is_none()
    {
        return McpCallOutcome::TaskCreated {
            task_id: task_id.to_string(),
            status: result
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("working")
                .to_string(),
            status_message: result
                .get("statusMessage")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            poll_interval_ms: result.get("pollInterval").and_then(Value::as_u64),
        };
    }
    let content = result
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let structured_content = result.get("structuredContent").cloned();
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let meta = result.get("_meta").cloned();
    McpCallOutcome::Complete {
        content,
        structured_content,
        is_error,
        meta,
    }
}

/// Parses a `tasks/get` or `tasks/update` JSON-RPC result into `McpTaskOutcome`.
pub fn parse_task_outcome(task_id: &str, result: Value) -> McpTaskOutcome {
    let status = result
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("working");
    match status {
        "completed" => {
            let inner = result.get("result").cloned().unwrap_or(result);
            McpTaskOutcome::Completed {
                task_id: task_id.to_string(),
                result: parse_call_tool_outcome(inner),
            }
        }
        "input_required" => McpTaskOutcome::InputRequired {
            task_id: task_id.to_string(),
            input_requests: result
                .get("inputRequests")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new())),
            status_message: result
                .get("statusMessage")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        },
        "failed" => McpTaskOutcome::Failed {
            task_id: task_id.to_string(),
            message: result
                .get("statusMessage")
                .or_else(|| result.get("error").and_then(|e| e.get("message")))
                .and_then(Value::as_str)
                .unwrap_or("MCP task failed")
                .to_string(),
        },
        "cancelled" => McpTaskOutcome::Cancelled {
            task_id: task_id.to_string(),
        },
        other => McpTaskOutcome::Working {
            task_id: task_id.to_string(),
            status: other.to_string(),
            status_message: result
                .get("statusMessage")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            poll_interval_ms: result.get("pollInterval").and_then(Value::as_u64),
        },
    }
}

/// Validates a server ID for safe filenames and registry keys.
pub fn sanitize_server_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("MCP server ID must be 1 to 64 characters".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("MCP server ID contains unsupported characters".to_string());
    }
    Ok(trimmed.to_string())
}

/// Bounds a UTF-8 string cleanly at a valid char boundary without exceeding `max_bytes`.
pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_tagged_enum_variant_fields_in_camel_case_for_ts_ipc() {
        let conn = serde_json::to_value(McpConnectResult::Ready {
            era: McpProtocolEra::V20260728,
            server_info: McpServerInfo {
                name: "demo".to_string(),
                version: Some("1.0".to_string()),
                title: None,
                website_url: None,
            },
            capabilities: McpServerCapabilities {
                tools: true,
                ui_apps: true,
                ..Default::default()
            },
            instructions: None,
            ttl_ms: Some(30_000),
        })
        .expect("serialize connect");
        assert!(
            conn.get("serverInfo").is_some(),
            "expected serverInfo: {conn}"
        );
        assert!(conn.get("ttlMs").is_some(), "expected ttlMs: {conn}");

        let mrtr = serde_json::to_value(McpCallOutcome::InputRequired {
            input_requests: json!({ "a": {} }),
            request_state: Some(json!({ "step": 1 })),
        })
        .expect("serialize mrtr");
        assert!(
            mrtr.get("inputRequests").is_some(),
            "expected inputRequests: {mrtr}"
        );
        assert!(
            mrtr.get("requestState").is_some(),
            "expected requestState: {mrtr}"
        );

        let task = serde_json::to_value(McpTaskOutcome::Working {
            task_id: "t1".to_string(),
            status: "working".to_string(),
            status_message: Some("busy".to_string()),
            poll_interval_ms: Some(1000),
        })
        .expect("serialize task");
        assert!(task.get("taskId").is_some(), "expected taskId: {task}");
        assert!(
            task.get("statusMessage").is_some(),
            "expected statusMessage: {task}"
        );
        assert!(
            task.get("pollIntervalMs").is_some(),
            "expected pollIntervalMs: {task}"
        );
    }
}
