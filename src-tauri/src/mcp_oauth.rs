//! Hardened OAuth 2.1 authorization client for remote MCP (`2026-07-28`) servers.
//!
//! Implements:
//! - RFC 9728 Protected Resource Metadata (`WWW-Authenticate` `resource_metadata` + well-known fallback)
//! - RFC 8414 OAuth Authorization Server Metadata + OpenID Connect Discovery fallback
//! - Mandatory PKCE `S256` (rejects servers that do not advertise `S256`)
//! - Client ID Metadata Documents (CIMD) with automatic RFC 7591 Dynamic Client Registration fallback
//! - RFC 8707 `resource` indicators on authorization and token requests
//! - RFC 9207 `iss` issuer validation on the loopback authorization callback (prevents AS mix-up)
//! - Ephemeral `127.0.0.1` loopback HTTP callback listener + token refresh rotation

use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

use crate::mcp_secrets::{StoredOAuthToken, read_secrets, write_secrets};
use crate::mcp_types::{MCP_CLIENT_NAME, McpAuthChallenge, McpOAuthStartResult};

const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);
const TOKEN_REFRESH_SKEW_SECS: u64 = 60;

#[derive(Debug, Clone, Deserialize)]
pub struct ProtectedResourceMetadata {
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub authorization_servers: Vec<String>,
    #[serde(default)]
    pub scopes_supported: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthorizationServerMetadata {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    #[serde(default)]
    pub code_challenge_methods_supported: Vec<String>,
    #[serde(default)]
    pub client_id_metadata_document_supported: bool,
    #[serde(default)]
    pub authorization_response_iss_parameter_supported: bool,
    #[serde(default)]
    pub scopes_supported: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct TokenEndpointResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct DcrResponse {
    client_id: String,
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_base64url(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Parses `WWW-Authenticate: Bearer ...` challenge parameters (RFC 9728 / RFC 6750).
pub fn parse_www_authenticate(header_value: &str) -> McpAuthChallenge {
    let mut challenge = McpAuthChallenge {
        resource_metadata_url: None,
        scope: None,
        error: None,
        error_description: None,
    };
    let trimmed = header_value.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("bearer") {
        trimmed[6..].trim()
    } else {
        trimmed
    };
    let mut chars = rest.chars().peekable();
    while chars.peek().is_some() {
        while matches!(chars.peek(), Some(' ' | ',' | '\t')) {
            chars.next();
        }
        let mut key = String::new();
        while let Some(&c) = chars.peek() {
            if c == '=' || c == ',' || c == ' ' {
                break;
            }
            key.push(c);
            chars.next();
        }
        if chars.peek() != Some(&'=') {
            for c in chars.by_ref() {
                if c == ',' {
                    break;
                }
            }
            continue;
        }
        chars.next(); // '='
        let val = if chars.peek() == Some(&'"') {
            chars.next();
            let mut quoted = String::new();
            while let Some(c) = chars.next() {
                if c == '\\' {
                    if let Some(escaped) = chars.next() {
                        quoted.push(escaped);
                    }
                } else if c == '"' {
                    break;
                } else {
                    quoted.push(c);
                }
            }
            quoted
        } else {
            let mut bare = String::new();
            while let Some(&c) = chars.peek() {
                if c == ',' || c == ' ' {
                    break;
                }
                bare.push(c);
                chars.next();
            }
            bare
        };
        match key.to_ascii_lowercase().as_str() {
            "resource_metadata" => challenge.resource_metadata_url = Some(val),
            "scope" => challenge.scope = Some(val),
            "error" => challenge.error = Some(val),
            "error_description" => challenge.error_description = Some(val),
            _ => {}
        }
    }
    challenge
}

/// Validates that an HTTPS (or loopback HTTP for local development) URL is safe for OAuth.
pub fn validate_oauth_url(raw: &str, label: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|e| format!("Invalid {label} URL: {e}"))?;
    match url.scheme() {
        "https" => Ok(url),
        "http" => {
            let is_loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            if is_loopback {
                Ok(url)
            } else {
                Err(format!(
                    "{label} URL must use https:// (plaintext http:// is allowed only on loopback)"
                ))
            }
        }
        scheme => Err(format!("Unsupported {label} URL scheme: {scheme}")),
    }
}

/// Computes canonical RFC 8707 `resource` URI from an MCP endpoint URL (scheme + host + port + path, no query/fragment).
pub fn canonical_resource_uri(server_url: &Url) -> String {
    let mut cloned = server_url.clone();
    cloned.set_query(None);
    cloned.set_fragment(None);
    cloned.to_string()
}

/// Builds RFC 9728 well-known candidate URLs (path-aware first, then origin root).
pub fn prm_candidate_urls(server_url: &Url, header_hint: Option<&str>) -> Vec<Url> {
    let mut candidates = Vec::new();
    if let Some(hint) = header_hint
        && let Ok(parsed) = validate_oauth_url(hint, "protected resource metadata")
    {
        candidates.push(parsed);
    }
    let origin = server_url.origin().ascii_serialization();
    let path = server_url.path().trim_matches('/');
    if !path.is_empty()
        && let Ok(url) = Url::parse(&format!(
            "{origin}/.well-known/oauth-protected-resource/{path}"
        ))
    {
        candidates.push(url);
    }
    if let Ok(url) = Url::parse(&format!("{origin}/.well-known/oauth-protected-resource")) {
        candidates.push(url);
    }
    candidates
}

/// Builds RFC 8414 + OIDC Authorization Server Metadata discovery URLs for an issuer URL.
pub fn as_metadata_candidate_urls(issuer_url: &Url) -> Vec<Url> {
    let origin = issuer_url.origin().ascii_serialization();
    let path = issuer_url.path().trim_matches('/');
    let mut urls = Vec::new();
    if path.is_empty() {
        for suffix in [
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
        ] {
            if let Ok(u) = Url::parse(&format!("{origin}{suffix}")) {
                urls.push(u);
            }
        }
    } else {
        for candidate in [
            format!("{origin}/.well-known/oauth-authorization-server/{path}"),
            format!("{origin}/.well-known/openid-configuration/{path}"),
            format!("{origin}/{path}/.well-known/openid-configuration"),
        ] {
            if let Ok(u) = Url::parse(&candidate) {
                urls.push(u);
            }
        }
    }
    urls
}

/// Validates RFC 9207 `iss` + CSRF `state` parameters from the OAuth authorization callback.
pub fn validate_oauth_callback(
    query: &HashMap<String, String>,
    expected_state: &str,
    expected_issuer: &str,
    require_iss: bool,
) -> Result<String, String> {
    if let Some(err) = query.get("error") {
        let desc = query
            .get("error_description")
            .map(|d| format!(": {d}"))
            .unwrap_or_default();
        return Err(format!("Authorization denied ({err}{desc})"));
    }
    let state = query
        .get("state")
        .ok_or_else(|| "OAuth callback missing state parameter".to_string())?;
    if state != expected_state {
        return Err("OAuth callback state mismatch (possible CSRF)".to_string());
    }
    match query.get("iss") {
        Some(returned_iss) => {
            if returned_iss.trim_end_matches('/') != expected_issuer.trim_end_matches('/') {
                return Err(format!(
                    "OAuth issuer mismatch per RFC 9207: expected {expected_issuer}, got {returned_iss}"
                ));
            }
        }
        None if require_iss => {
            return Err(
                "OAuth callback omitted required RFC 9207 iss parameter from issuer-identifying server"
                    .to_string(),
            );
        }
        None => {}
    }
    let code = query
        .get("code")
        .filter(|c| !c.is_empty())
        .ok_or_else(|| "OAuth callback missing authorization code".to_string())?;
    Ok(code.clone())
}

pub async fn discover_protected_resource(
    client: &reqwest::Client,
    server_url: &Url,
    header_hint: Option<&str>,
) -> Result<ProtectedResourceMetadata, String> {
    for candidate in prm_candidate_urls(server_url, header_hint) {
        if let Ok(resp) = client
            .get(candidate.clone())
            .header("Accept", "application/json")
            .send()
            .await
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<ProtectedResourceMetadata>().await
            && !meta.authorization_servers.is_empty()
        {
            return Ok(meta);
        }
    }
    Err(
        "Could not discover OAuth Protected Resource Metadata (RFC 9728) for this MCP server"
            .to_string(),
    )
}

pub async fn discover_authorization_server(
    client: &reqwest::Client,
    issuer_raw: &str,
) -> Result<AuthorizationServerMetadata, String> {
    let issuer_url = validate_oauth_url(issuer_raw, "authorization server")?;
    for candidate in as_metadata_candidate_urls(&issuer_url) {
        if let Ok(resp) = client
            .get(candidate)
            .header("Accept", "application/json")
            .send()
            .await
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<AuthorizationServerMetadata>().await
        {
            validate_oauth_url(&meta.authorization_endpoint, "authorization_endpoint")?;
            validate_oauth_url(&meta.token_endpoint, "token_endpoint")?;
            if !meta
                .code_challenge_methods_supported
                .iter()
                .any(|m| m == "S256")
            {
                return Err(
                    "Authorization server does not advertise mandatory PKCE S256 support"
                        .to_string(),
                );
            }
            return Ok(meta);
        }
    }
    Err(format!(
        "Could not fetch OAuth Authorization Server Metadata for {issuer_raw}"
    ))
}

async fn resolve_client_id(
    client: &reqwest::Client,
    as_meta: &AuthorizationServerMetadata,
    redirect_uri: &str,
    manual_client_id: Option<&str>,
    cimd_url: Option<&str>,
) -> Result<String, String> {
    if let Some(id) = manual_client_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(id.to_string());
    }
    if as_meta.client_id_metadata_document_supported
        && let Some(url) = cimd_url.map(str::trim).filter(|s| !s.is_empty())
    {
        let parsed = validate_oauth_url(url, "Client ID Metadata Document")?;
        if parsed.scheme() == "https" {
            return Ok(parsed.to_string());
        }
    }
    if let Some(reg_endpoint) = as_meta.registration_endpoint.as_deref() {
        validate_oauth_url(reg_endpoint, "registration_endpoint")?;
        let resp = client
            .post(reg_endpoint)
            .json(&serde_json::json!({
                "client_name": MCP_CLIENT_NAME,
                "redirect_uris": [redirect_uri],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none"
            }))
            .send()
            .await
            .map_err(|e| format!("Dynamic client registration failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Dynamic client registration failed with HTTP {}",
                resp.status()
            ));
        }
        let body: DcrResponse = resp
            .json()
            .await
            .map_err(|e| format!("Invalid DCR response: {e}"))?;
        return Ok(body.client_id);
    }
    Err("Authorization server requires either a Client ID Metadata Document HTTPS URL or a manual OAuth client ID".to_string())
}

/// Runs one complete OAuth 2.1 Authorization Code + PKCE + RFC 9207 flow using a loopback callback.
#[allow(clippy::too_many_arguments)]
pub async fn run_oauth_flow<F>(
    client: &reqwest::Client,
    app_data_dir: &Path,
    server_id: &str,
    server_url_raw: &str,
    resource_metadata_hint: Option<&str>,
    manual_client_id: Option<&str>,
    requested_scopes: Option<&str>,
    cimd_url: Option<&str>,
    mut cancel_rx: oneshot::Receiver<()>,
    open_browser: F,
) -> Result<McpOAuthStartResult, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let server_url = validate_oauth_url(server_url_raw, "MCP server")?;
    let prm = discover_protected_resource(client, &server_url, resource_metadata_hint).await?;
    let as_issuer = prm
        .authorization_servers
        .first()
        .ok_or_else(|| "Protected resource metadata lists no authorization servers".to_string())?;
    let as_meta = discover_authorization_server(client, as_issuer).await?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Bind OAuth loopback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Read loopback port: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let client_id =
        resolve_client_id(client, &as_meta, &redirect_uri, manual_client_id, cimd_url).await?;

    let code_verifier = random_base64url(48)?;
    let code_challenge = pkce_s256_challenge(&code_verifier);
    let state = random_base64url(24)?;
    let resource_uri = prm
        .resource
        .clone()
        .unwrap_or_else(|| canonical_resource_uri(&server_url));

    let scope = requested_scopes
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            if !prm.scopes_supported.is_empty() {
                Some(prm.scopes_supported.join(" "))
            } else if !as_meta.scopes_supported.is_empty() {
                Some(as_meta.scopes_supported.join(" "))
            } else {
                None
            }
        });

    let mut auth_url = Url::parse(&as_meta.authorization_endpoint)
        .map_err(|e| format!("Parse authorization_endpoint: {e}"))?;
    {
        let mut qp = auth_url.query_pairs_mut();
        qp.append_pair("response_type", "code");
        qp.append_pair("client_id", &client_id);
        qp.append_pair("redirect_uri", &redirect_uri);
        qp.append_pair("code_challenge", &code_challenge);
        qp.append_pair("code_challenge_method", "S256");
        qp.append_pair("state", &state);
        qp.append_pair("resource", &resource_uri);
        if let Some(ref s) = scope {
            qp.append_pair("scope", s);
        }
    }

    open_browser(auth_url.as_str())?;

    let callback_query = tokio::select! {
        _ = &mut cancel_rx => return Err("Sign-in cancelled".to_string()),
        res = tokio::time::timeout(OAUTH_TIMEOUT, accept_loopback_callback(listener)) => {
            res.map_err(|_| "Timed out waiting for browser sign-in to complete".to_string())??
        }
    };

    let code = validate_oauth_callback(
        &callback_query,
        &state,
        &as_meta.issuer,
        as_meta.authorization_response_iss_parameter_supported,
    )?;

    let mut form = vec![
        ("grant_type", "authorization_code".to_string()),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", client_id.clone()),
        ("code_verifier", code_verifier),
        ("resource", resource_uri.clone()),
    ];
    if let Some(ref s) = scope {
        form.push(("scope", s.clone()));
    }

    let token_resp = client
        .post(&as_meta.token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Token exchange request failed: {e}"))?;
    if !token_resp.status().is_success() {
        let status = token_resp.status();
        let body = token_resp.text().await.unwrap_or_default();
        return Err(format!("Token exchange failed (HTTP {status}): {body}"));
    }
    let token_body: TokenEndpointResponse = token_resp
        .json()
        .await
        .map_err(|e| format!("Invalid OAuth token response: {e}"))?;

    let expires_at = token_body
        .expires_in
        .map(|secs| now_epoch_secs().saturating_add(secs));
    let scopes: Vec<String> = token_body
        .scope
        .or(scope)
        .map(|s| s.split_whitespace().map(ToString::to_string).collect())
        .unwrap_or_default();

    let mut stored = read_secrets(app_data_dir, server_id)?;
    stored.oauth = Some(StoredOAuthToken {
        access_token: token_body.access_token,
        refresh_token: token_body.refresh_token,
        expires_at,
        token_endpoint: Some(as_meta.token_endpoint),
        client_id: Some(client_id),
        issuer: Some(as_meta.issuer.clone()),
        resource: Some(resource_uri),
        scopes,
    });
    write_secrets(app_data_dir, server_id, &stored)?;

    Ok(McpOAuthStartResult {
        summary: stored.summary(),
        issuer: Some(as_meta.issuer),
    })
}

/// Returns a valid OAuth Bearer token for `server_id`, refreshing automatically if expiring soon.
pub async fn ensure_valid_access_token(
    client: &reqwest::Client,
    app_data_dir: &Path,
    server_id: &str,
) -> Result<Option<String>, String> {
    let mut stored = read_secrets(app_data_dir, server_id)?;
    let Some(token) = stored.oauth.clone() else {
        return Ok(None);
    };
    let expired = token
        .expires_at
        .is_some_and(|exp| now_epoch_secs().saturating_add(TOKEN_REFRESH_SKEW_SECS) >= exp);
    if !expired {
        return Ok(Some(token.access_token));
    }
    let (Some(refresh), Some(endpoint), Some(client_id)) = (
        token.refresh_token.as_deref(),
        token.token_endpoint.as_deref(),
        token.client_id.as_deref(),
    ) else {
        return Ok(None);
    };
    let mut form = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh.to_string()),
        ("client_id", client_id.to_string()),
    ];
    if let Some(ref resource) = token.resource {
        form.push(("resource", resource.clone()));
    }
    let resp = client
        .post(endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Refresh OAuth token failed: {e}"))?;
    if !resp.status().is_success() {
        // Clear stale access token so caller prompts re-authentication cleanly.
        stored.oauth = None;
        let _ = write_secrets(app_data_dir, server_id, &stored);
        return Ok(None);
    }
    let body: TokenEndpointResponse = resp
        .json()
        .await
        .map_err(|e| format!("Invalid OAuth refresh response: {e}"))?;
    let next = StoredOAuthToken {
        access_token: body.access_token.clone(),
        refresh_token: body.refresh_token.or(token.refresh_token),
        expires_at: body
            .expires_in
            .map(|secs| now_epoch_secs().saturating_add(secs)),
        token_endpoint: token.token_endpoint,
        client_id: token.client_id,
        issuer: token.issuer,
        resource: token.resource,
        scopes: body
            .scope
            .map(|s| s.split_whitespace().map(ToString::to_string).collect())
            .unwrap_or(token.scopes),
    };
    stored.oauth = Some(next);
    write_secrets(app_data_dir, server_id, &stored)?;
    Ok(Some(body.access_token))
}

async fn accept_loopback_callback(
    listener: TcpListener,
) -> Result<HashMap<String, String>, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("Accept loopback callback: {e}"))?;
        let mut buf = [0u8; 8192];
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("Read loopback callback: {e}"))?;
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let path = first_line.split_whitespace().nth(1).unwrap_or("/");
        if !path.starts_with("/callback") {
            let not_found =
                "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
            let _ = stream.write_all(not_found.as_bytes()).await;
            continue;
        }
        let dummy = Url::parse(&format!("http://127.0.0.1{path}"))
            .map_err(|e| format!("Parse callback URL: {e}"))?;
        let query: HashMap<String, String> = dummy
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let body = if query.contains_key("error") {
            "<!doctype html><html><body style='font-family:system-ui;padding:40px;max-width:460px;margin:auto'><h2>Sign-in not completed</h2><p>You can close this tab and return to Simple Syrup.</p></body></html>"
        } else {
            "<!doctype html><html><body style='font-family:system-ui;padding:40px;max-width:460px;margin:auto'><h2>Connected to Simple Syrup</h2><p>Sign-in succeeded. You can close this tab and return to Simple Syrup.</p></body></html>"
        };
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(response.as_bytes()).await;
        return Ok(query);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_www_authenticate_challenge_fields() {
        let header = r#"Bearer error="insufficient_scope", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="issues:read issues:write""#;
        let parsed = parse_www_authenticate(header);
        assert_eq!(parsed.error.as_deref(), Some("insufficient_scope"));
        assert_eq!(
            parsed.resource_metadata_url.as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource")
        );
        assert_eq!(parsed.scope.as_deref(), Some("issues:read issues:write"));
    }

    #[test]
    fn enforces_rfc9207_issuer_and_csrf_state_on_callback() {
        let ok_query = HashMap::from([
            ("code".into(), "auth-code-1".into()),
            ("state".into(), "st-1".into()),
            ("iss".into(), "https://auth.example.com".into()),
        ]);
        assert_eq!(
            validate_oauth_callback(&ok_query, "st-1", "https://auth.example.com/", true).unwrap(),
            "auth-code-1"
        );

        let wrong_iss = HashMap::from([
            ("code".into(), "auth-code-1".into()),
            ("state".into(), "st-1".into()),
            ("iss".into(), "https://evil.example.com".into()),
        ]);
        assert!(
            validate_oauth_callback(&wrong_iss, "st-1", "https://auth.example.com", true)
                .unwrap_err()
                .contains("RFC 9207")
        );

        let missing_iss = HashMap::from([
            ("code".into(), "auth-code-1".into()),
            ("state".into(), "st-1".into()),
        ]);
        assert!(
            validate_oauth_callback(&missing_iss, "st-1", "https://auth.example.com", true)
                .unwrap_err()
                .contains("RFC 9207")
        );

        let bad_state = HashMap::from([
            ("code".into(), "auth-code-1".into()),
            ("state".into(), "wrong".into()),
            ("iss".into(), "https://auth.example.com".into()),
        ]);
        assert!(
            validate_oauth_callback(&bad_state, "st-1", "https://auth.example.com", true)
                .unwrap_err()
                .contains("state mismatch")
        );
    }

    #[test]
    fn rejects_plaintext_non_loopback_oauth_urls() {
        assert!(validate_oauth_url("https://mcp.example.com/mcp", "server").is_ok());
        assert!(validate_oauth_url("http://127.0.0.1:8787/mcp", "server").is_ok());
        assert!(validate_oauth_url("http://mcp.example.com/mcp", "server").is_err());
        assert!(validate_oauth_url("javascript:alert(1)", "server").is_err());
    }

    #[test]
    fn pkce_s256_matches_rfc7636_test_vector() {
        // RFC 7636 Appendix B test vector.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_s256_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }
}
