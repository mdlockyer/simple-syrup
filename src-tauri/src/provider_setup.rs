//! First-run provider setup helpers for the main webview.
//!
//! - **OpenRouter sign-in.** OAuth PKCE (S256) with an ephemeral localhost callback; OpenRouter
//!   accepts localhost callbacks on any port. The code is exchanged for a user-controlled key
//!   here, so the verifier never leaves Rust. Only one sign-in runs at a time; starting another
//!   cancels the first.
//! - **Keys in the environment.** Which well-known provider key variables are set, read from the
//!   process environment and, for GUI launches that do not inherit it, the user's login shell.
//!   Only allowlisted names are read, and a value is returned only when asked for by name.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State, Webview};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use url::Url;

use crate::browser::ensure_main_webview;

const OPENROUTER_AUTH_URL: &str = "https://openrouter.ai/auth";
const OPENROUTER_EXCHANGE_URL: &str = "https://openrouter.ai/api/v1/auth/keys";
const OPENROUTER_KEY_LABEL: &str = "Simple Syrup";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(20);
const SHELL_ENV_TIMEOUT: Duration = Duration::from_secs(4);
const SHELL_ENV_MARKER: &str = "__SIMPLE_SYRUP_ENV__";

/// Error strings the webview matches on; anything else is shown as a generic failure.
const ERR_CANCELLED: &str = "cancelled";
const ERR_DENIED: &str = "denied";
const ERR_TIMED_OUT: &str = "timed-out";

/// Provider key variables the app looks for. Nothing outside this list is ever read.
pub const ENV_KEY_NAMES: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "TOGETHER_API_KEY",
    "FIREWORKS_API_KEY",
];

#[derive(Default)]
pub struct ProviderSetupState {
    sign_in_cancel: Mutex<Option<oneshot::Sender<()>>>,
    env_keys: tokio::sync::OnceCell<HashMap<String, String>>,
}

fn random_base64url(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

fn pkce_s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn build_auth_url(callback: &str, challenge: &str, state: &str) -> Result<Url, String> {
    let mut url = Url::parse(OPENROUTER_AUTH_URL).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("callback_url", callback)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("key_label", OPENROUTER_KEY_LABEL);
    Ok(url)
}

/// Reads the callback's query once it arrives. OpenRouter returns `state` unchanged on approval
/// and omits it when the person denies access, so a missing or different `state` is a refusal.
fn read_callback_code(
    query: &HashMap<String, String>,
    expected_state: &str,
) -> Result<String, String> {
    if query.contains_key("error") || query.get("state").map(String::as_str) != Some(expected_state)
    {
        return Err(ERR_DENIED.to_string());
    }
    query
        .get("code")
        .filter(|code| !code.trim().is_empty())
        .cloned()
        .ok_or_else(|| ERR_DENIED.to_string())
}

async fn accept_any(v4: &TcpListener, v6: Option<&TcpListener>) -> std::io::Result<TcpStream> {
    match v6 {
        Some(v6) => tokio::select! {
            res = v4.accept() => res.map(|(stream, _)| stream),
            res = v6.accept() => res.map(|(stream, _)| stream),
        },
        None => v4.accept().await.map(|(stream, _)| stream),
    }
}

const CALLBACK_PAGE: &str = "<!doctype html><html><head><meta charset='utf-8'><title>Simple Syrup</title></head><body style='font-family:system-ui;padding:48px;max-width:460px;margin:auto;line-height:1.5'><h2 style='margin:0 0 8px'>You're signed in</h2><p style='margin:0'>You can close this tab and go back to Simple Syrup.</p></body></html>";

/// Serves the loopback callback: answers anything that is not `/callback` with 404 and keeps
/// listening, then returns the callback's query parameters.
async fn accept_callback(
    v4: TcpListener,
    v6: Option<TcpListener>,
) -> Result<HashMap<String, String>, String> {
    loop {
        let mut stream = accept_any(&v4, v6.as_ref())
            .await
            .map_err(|e| format!("Accept sign-in callback: {e}"))?;
        let mut buf = [0u8; 8192];
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("Read sign-in callback: {e}"))?;
        let request = String::from_utf8_lossy(&buf[..n]);
        let path = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/");
        if !path.starts_with("/callback") {
            let not_found =
                "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
            if let Err(err) = stream.write_all(not_found.as_bytes()).await {
                log::debug!("sign-in callback 404 write failed: {err}");
            }
            continue;
        }
        let parsed = Url::parse(&format!("http://localhost{path}"))
            .map_err(|e| format!("Parse sign-in callback: {e}"))?;
        let query = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            CALLBACK_PAGE.len(),
            CALLBACK_PAGE
        );
        if let Err(err) = stream.write_all(response.as_bytes()).await {
            log::debug!("sign-in callback page write failed: {err}");
        }
        return Ok(query);
    }
}

#[derive(Deserialize)]
struct ExchangeResponse {
    key: String,
}

async fn exchange_code(code: &str, verifier: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(EXCHANGE_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .post(OPENROUTER_EXCHANGE_URL)
        .json(&serde_json::json!({
            "code": code,
            "code_verifier": verifier,
            "code_challenge_method": "S256",
        }))
        .send()
        .await
        .map_err(|e| format!("Could not reach OpenRouter: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "OpenRouter refused the sign-in ({status}): {}",
            body.trim()
        ));
    }
    let body: ExchangeResponse = response
        .json()
        .await
        .map_err(|e| format!("Read OpenRouter key: {e}"))?;
    let key = body.key.trim().to_string();
    if key.is_empty() {
        return Err("OpenRouter returned an empty key".to_string());
    }
    Ok(key)
}

/// Runs the OpenRouter sign-in in the default browser and returns the new key.
/// Errors: `cancelled`, `denied`, `timed-out`, or a sentence describing what failed.
#[tauri::command]
pub async fn provider_setup_openrouter_sign_in<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, ProviderSetupState>,
) -> Result<String, String> {
    ensure_main_webview(&webview)?;
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    if let Ok(mut slot) = state.sign_in_cancel.lock()
        && let Some(previous) = slot.replace(cancel_tx)
        && previous.send(()).is_err()
    {
        log::debug!("previous OpenRouter sign-in had already finished");
    }

    let v4 = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Open sign-in callback: {e}"))?;
    let port = v4
        .local_addr()
        .map_err(|e| format!("Read sign-in callback port: {e}"))?
        .port();
    // `localhost` may resolve to ::1 first; listen there too when the port is free.
    let v6 = TcpListener::bind(("::1", port)).await.ok();
    let callback = format!("http://localhost:{port}/callback");
    let verifier = random_base64url(48)?;
    let expected_state = random_base64url(24)?;
    let auth_url = build_auth_url(&callback, &pkce_s256_challenge(&verifier), &expected_state)?;

    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(auth_url.as_str(), None::<&str>)
            .map_err(|e| format!("Open the browser for OpenRouter: {e}"))?;
    }

    let outcome = tokio::select! {
        _ = &mut cancel_rx => Err(ERR_CANCELLED.to_string()),
        res = tokio::time::timeout(SIGN_IN_TIMEOUT, accept_callback(v4, v6)) => match res {
            Err(_) => Err(ERR_TIMED_OUT.to_string()),
            Ok(Err(err)) => Err(err),
            Ok(Ok(query)) => match read_callback_code(&query, &expected_state) {
                Ok(code) => exchange_code(&code, &verifier).await,
                Err(err) => Err(err),
            },
        },
    };

    if let Ok(mut slot) = state.sign_in_cancel.lock()
        && slot.as_ref().is_some_and(oneshot::Sender::is_closed)
    {
        slot.take();
    }
    outcome
}

/// Stops a running OpenRouter sign-in; a no-op when none is running.
#[tauri::command]
pub async fn provider_setup_openrouter_cancel<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, ProviderSetupState>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    if let Ok(mut slot) = state.sign_in_cancel.lock()
        && let Some(tx) = slot.take()
        && tx.send(()).is_err()
    {
        log::debug!("OpenRouter sign-in had already finished");
    }
    Ok(())
}

/// Picks allowlisted, non-empty `NAME=value` pairs out of `env -0` output.
fn parse_env_block(block: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for entry in block.split('\0') {
        let Some((name, value)) = entry.split_once('=') else {
            continue;
        };
        let value = value.trim();
        if ENV_KEY_NAMES.contains(&name) && !value.is_empty() {
            out.insert(name.to_string(), value.to_string());
        }
    }
    out
}

/// Reads the login shell's environment, the way a terminal would see it. Shell start-up files may
/// print to stdout, so the output is cut at a marker printed just before `env -0`.
#[cfg(unix)]
async fn read_login_shell_env() -> HashMap<String, String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let script = format!("printf '%s\\0' '{SHELL_ENV_MARKER}'; env -0");
    let child = tokio::process::Command::new(&shell)
        .args(["-ilc", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = match tokio::time::timeout(SHELL_ENV_TIMEOUT, child).await {
        Ok(Ok(output)) if output.status.success() => output,
        Ok(Ok(output)) => {
            log::debug!("login shell env exited with {}", output.status);
            return HashMap::new();
        }
        Ok(Err(err)) => {
            log::debug!("login shell env failed to start: {err}");
            return HashMap::new();
        }
        Err(_) => {
            log::debug!("login shell env timed out");
            return HashMap::new();
        }
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let marker = format!("{SHELL_ENV_MARKER}\0");
    text.split_once(&marker)
        .map(|(_, block)| parse_env_block(block))
        .unwrap_or_default()
}

#[cfg(not(unix))]
async fn read_login_shell_env() -> HashMap<String, String> {
    HashMap::new()
}

async fn resolve_env_keys(state: &ProviderSetupState) -> &HashMap<String, String> {
    state
        .env_keys
        .get_or_init(|| async {
            let mut keys = read_login_shell_env().await;
            // The app's own environment wins: it is what a terminal launch passed in.
            for name in ENV_KEY_NAMES {
                if let Ok(value) = std::env::var(name)
                    && !value.trim().is_empty()
                {
                    keys.insert((*name).to_string(), value.trim().to_string());
                }
            }
            keys
        })
        .await
}

/// Names of the allowlisted provider key variables that are set, in allowlist order.
#[tauri::command]
pub async fn provider_setup_env_key_names<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, ProviderSetupState>,
) -> Result<Vec<String>, String> {
    ensure_main_webview(&webview)?;
    let keys = resolve_env_keys(&state).await;
    Ok(ENV_KEY_NAMES
        .iter()
        .filter(|name| keys.contains_key(**name))
        .map(|name| (*name).to_string())
        .collect())
}

/// The value of one allowlisted provider key variable, or `None` when it is not set.
#[tauri::command]
pub async fn provider_setup_env_key<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, ProviderSetupState>,
    name: String,
) -> Result<Option<String>, String> {
    ensure_main_webview(&webview)?;
    if !ENV_KEY_NAMES.contains(&name.as_str()) {
        return Err(format!("Not a provider key variable: {name}"));
    }
    Ok(resolve_env_keys(&state).await.get(&name).cloned())
}
