//! Private `0600` per-server secret storage for MCP env vars, HTTP headers, and OAuth tokens.
//!
//! Secrets are written under `<app_data_dir>/mcp-secrets/<server_id>.json` and are NEVER
//! returned back to the webview over IPC; the UI only receives key names and token expiry.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::mcp_types::{McpSecretPatch, McpSecretSummary, sanitize_server_id};

const SECRETS_DIR_NAME: &str = "mcp-secrets";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredOAuthToken {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub token_endpoint: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredServerSecrets {
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub oauth: Option<StoredOAuthToken>,
}

impl StoredServerSecrets {
    pub fn summary(&self) -> McpSecretSummary {
        let mut env_keys: Vec<String> = self.env.keys().cloned().collect();
        env_keys.sort();
        let mut header_keys: Vec<String> = self.headers.keys().cloned().collect();
        header_keys.sort();
        McpSecretSummary {
            env_keys,
            header_keys,
            has_oauth_token: self
                .oauth
                .as_ref()
                .is_some_and(|tok| !tok.access_token.is_empty()),
            oauth_expires_at: self.oauth.as_ref().and_then(|tok| tok.expires_at),
            oauth_scopes: self
                .oauth
                .as_ref()
                .map(|tok| tok.scopes.clone())
                .unwrap_or_default(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.env.is_empty() && self.headers.is_empty() && self.oauth.is_none()
    }
}

pub fn secret_file_path(app_data_dir: &Path, server_id: &str) -> Result<PathBuf, String> {
    let clean = sanitize_server_id(server_id)?;
    Ok(app_data_dir
        .join(SECRETS_DIR_NAME)
        .join(format!("{clean}.json")))
}

pub fn read_secrets(app_data_dir: &Path, server_id: &str) -> Result<StoredServerSecrets, String> {
    let path = secret_file_path(app_data_dir, server_id)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("parse MCP secrets: {e}")),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(StoredServerSecrets::default())
        }
        Err(err) => Err(format!("read MCP secrets: {err}")),
    }
}

pub fn write_secrets(
    app_data_dir: &Path,
    server_id: &str,
    secrets: &StoredServerSecrets,
) -> Result<(), String> {
    let path = secret_file_path(app_data_dir, server_id)?;
    if secrets.is_empty() {
        return clear_secrets(app_data_dir, server_id);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create MCP secrets dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let payload = serde_json::to_vec(secrets).map_err(|e| format!("serialize MCP secrets: {e}"))?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("open MCP secrets file: {e}"))?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod MCP secrets file: {e}"))?;
        file.write_all(&payload)
            .map_err(|e| format!("write MCP secrets file: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&path, &payload).map_err(|e| format!("write MCP secrets file: {e}"))?;
    }
    Ok(())
}

pub fn patch_secrets(
    app_data_dir: &Path,
    server_id: &str,
    patch: McpSecretPatch,
) -> Result<McpSecretSummary, String> {
    let mut current = read_secrets(app_data_dir, server_id)?;
    for key in patch.remove_env {
        current.env.remove(&key);
    }
    for (k, v) in patch.set_env {
        let key = k.trim().to_string();
        if !key.is_empty() {
            current.env.insert(key, v);
        }
    }
    for key in patch.remove_headers {
        current.headers.remove(&key);
    }
    for (k, v) in patch.set_headers {
        let key = k.trim().to_string();
        if !key.is_empty() {
            current.headers.insert(key, v);
        }
    }
    if patch.clear_oauth {
        current.oauth = None;
    }
    write_secrets(app_data_dir, server_id, &current)?;
    Ok(current.summary())
}

pub fn clear_secrets(app_data_dir: &Path, server_id: &str) -> Result<(), String> {
    let path = secret_file_path(app_data_dir, server_id)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove MCP secrets file: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_secrets_with_0600_permissions_and_redacted_summary() {
        let dir = std::env::temp_dir().join(format!("simple-syrup-mcp-sec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let summary = patch_secrets(
            &dir,
            "srv_1",
            McpSecretPatch {
                set_env: HashMap::from([("GITHUB_TOKEN".into(), "ghp_secret".into())]),
                remove_env: vec![],
                set_headers: HashMap::from([("Authorization".into(), "Bearer xyz".into())]),
                remove_headers: vec![],
                clear_oauth: false,
            },
        )
        .unwrap();

        assert_eq!(summary.env_keys, vec!["GITHUB_TOKEN"]);
        assert_eq!(summary.header_keys, vec!["Authorization"]);
        assert!(!summary.has_oauth_token);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = secret_file_path(&dir, "srv_1").unwrap();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let loaded = read_secrets(&dir, "srv_1").unwrap();
        assert_eq!(
            loaded.env.get("GITHUB_TOKEN").map(String::as_str),
            Some("ghp_secret")
        );

        clear_secrets(&dir, "srv_1").unwrap();
        assert!(read_secrets(&dir, "srv_1").unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
