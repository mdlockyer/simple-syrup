//! Per-session workspace directory management (`uploads/` and `outputs/`).
//!
//! Security boundaries:
//! - Every command enforces `ensure_main_webview(&webview)` so embedded browser and preview
//!   sub-webviews can never read or mutate session files via IPC.
//! - Session IDs are sanitized collision-freely so sessions can never escape `<sessions_root>`.
//! - Relative file paths reject `..` traversal, NUL bytes, and symlink escapes via canonicalization.
//! - Optional host fallback reads (used only when Sandbox is off) are strictly canonicalized inside
//!   the caller-supplied active host directories and capped at `MAX_WORKSPACE_FILE_BYTES`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use percent_encoding::percent_decode_str;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State, Webview};

use crate::browser::ensure_main_webview;

/// Maximum size of a single file written to or read from a session workspace (50 MB).
pub const MAX_WORKSPACE_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_LIST_ENTRIES: usize = 500;
const TEMP_FILE_PREFIX: &str = ".syrup-tmp-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiskFile {
    pub path: String,
    pub size: u64,
    pub mime_type: String,
    pub modified_ms: u64,
}

#[derive(Default)]
pub struct SessionWorkspaceState {
    root_override: Option<PathBuf>,
    temp_seq: AtomicU64,
}

impl SessionWorkspaceState {
    pub fn with_root(root: PathBuf) -> Self {
        Self {
            root_override: Some(root),
            temp_seq: AtomicU64::new(1),
        }
    }

    pub fn sessions_root<R: tauri::Runtime>(&self, app: &AppHandle<R>) -> PathBuf {
        if let Some(ref root) = self.root_override {
            return root.clone();
        }
        match app.path().app_data_dir() {
            Ok(dir) => dir.join("sessions"),
            Err(_) => {
                std::env::temp_dir().join(format!("simple-syrup-sessions-{}", std::process::id()))
            }
        }
    }

    pub fn ensure_outputs_dir<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        session_id: &str,
    ) -> Result<PathBuf, String> {
        let root = self.sessions_root(app);
        ensure_outputs_dir_in(&root, session_id)
    }

    pub fn ensure_uploads_dir<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        session_id: &str,
    ) -> Result<PathBuf, String> {
        let root = self.sessions_root(app);
        ensure_uploads_dir_in(&root, session_id)
    }

    pub fn outputs_dir_if_exists<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        session_id: &str,
    ) -> Option<PathBuf> {
        let dir = self
            .sessions_root(app)
            .join(sanitize_session_id(session_id))
            .join("outputs");
        dir.is_dir().then_some(dir)
    }

    pub fn read_output_bytes<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        session_id: &str,
        rel_path: &str,
    ) -> Result<Option<(Vec<u8>, String)>, String> {
        let Some(outputs_dir) = self.outputs_dir_if_exists(app, session_id) else {
            return Ok(None);
        };
        read_file_in_dir(&outputs_dir, rel_path)
    }
}

/// Collision-free sanitizer mapping any session ID to a single safe directory name.
pub fn sanitize_session_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "default".to_string();
    }
    if trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return trimmed.to_string();
    }
    let mut hasher = Sha256::new();
    hasher.update(trimmed.as_bytes());
    let digest = hasher.finalize();
    let hex_suffix: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    let safe_prefix: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    if safe_prefix.is_empty() {
        format!("s_{hex_suffix}")
    } else {
        format!("{safe_prefix}_{hex_suffix}")
    }
}

/// Normalizes a relative workspace path and rejects traversal (`..`), NUL bytes, or empty paths.
pub fn normalize_relative_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path must be a non-empty relative file path".into());
    }
    if trimmed.contains('\0') {
        return Err("path contains invalid NUL byte".into());
    }
    let replaced = trimmed.replace('\\', "/");
    if replaced.starts_with('/') {
        return Err("path must be relative to the session outputs directory".into());
    }
    let mut parts = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("path must not contain '..' traversal segments".into());
        }
        if seg.chars().any(char::is_control) {
            return Err("path contains invalid control characters".into());
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err("path must be a non-empty relative file path".into());
    }
    Ok(parts.join("/"))
}

pub fn infer_mime_type(path: &str) -> &'static str {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "jsx" => "text/jsx; charset=utf-8",
        "ts" | "mts" | "cts" => "text/typescript; charset=utf-8",
        "tsx" => "text/tsx; charset=utf-8",
        "json" | "jsonl" | "json5" => "application/json; charset=utf-8",
        "geojson" => "application/geo+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "md" | "markdown" | "mdx" => "text/markdown; charset=utf-8",
        "mmd" | "mermaid" => "text/vnd.mermaid; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "tsv" => "text/tab-separated-values; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "yaml" | "yml" => "application/yaml; charset=utf-8",
        "toml" => "application/toml; charset=utf-8",
        "txt" | "log" => "text/plain; charset=utf-8",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wasm" => "application/wasm",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

pub fn infer_plain_mime_type(path: &str) -> &'static str {
    let full = infer_mime_type(path);
    full.split(';').next().unwrap_or(full)
}

fn set_unix_mode(path: &Path, mode: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

pub fn ensure_outputs_dir_in(sessions_root: &Path, session_id: &str) -> Result<PathBuf, String> {
    let session_dir = sessions_root.join(sanitize_session_id(session_id));
    let outputs_dir = session_dir.join("outputs");
    std::fs::create_dir_all(&outputs_dir).map_err(|e| format!("create outputs dir: {e}"))?;
    let _ = set_unix_mode(&session_dir, 0o700);
    set_unix_mode(&outputs_dir, 0o700)?;
    std::fs::canonicalize(&outputs_dir).map_err(|e| format!("canonicalize outputs dir: {e}"))
}

pub fn ensure_uploads_dir_in(sessions_root: &Path, session_id: &str) -> Result<PathBuf, String> {
    let session_dir = sessions_root.join(sanitize_session_id(session_id));
    let uploads_dir = session_dir.join("uploads");
    std::fs::create_dir_all(&uploads_dir).map_err(|e| format!("create uploads dir: {e}"))?;
    let _ = set_unix_mode(&session_dir, 0o700);
    std::fs::canonicalize(&uploads_dir).map_err(|e| format!("canonicalize uploads dir: {e}"))
}

fn modified_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn resolve_existing_file_in_dir(root: &Path, rel_path: &str) -> Result<Option<PathBuf>, String> {
    let normalized = normalize_relative_path(rel_path)?;
    if !root.is_dir() {
        return Ok(None);
    }
    let canon_root =
        std::fs::canonicalize(root).map_err(|e| format!("canonicalize workspace dir: {e}"))?;
    let candidate = canon_root.join(&normalized);
    if !candidate.exists() {
        return Ok(None);
    }
    let canonical =
        std::fs::canonicalize(&candidate).map_err(|e| format!("canonicalize file path: {e}"))?;
    if !canonical.starts_with(&canon_root) {
        return Err(format!("path '{normalized}' resolves outside workspace"));
    }
    let meta = std::fs::metadata(&canonical).map_err(|e| format!("stat '{normalized}': {e}"))?;
    if !meta.is_file() {
        return Ok(None);
    }
    Ok(Some(canonical))
}

pub fn read_file_in_dir(root: &Path, rel_path: &str) -> Result<Option<(Vec<u8>, String)>, String> {
    let Some(canonical) = resolve_existing_file_in_dir(root, rel_path)? else {
        return Ok(None);
    };
    let meta = std::fs::metadata(&canonical).map_err(|e| format!("stat file: {e}"))?;
    if meta.len() > MAX_WORKSPACE_FILE_BYTES {
        return Err(format!(
            "file '{}' exceeds the {} MB workspace limit",
            rel_path,
            MAX_WORKSPACE_FILE_BYTES / (1024 * 1024)
        ));
    }
    let bytes = std::fs::read(&canonical).map_err(|e| format!("read file: {e}"))?;
    let mime = infer_mime_type(rel_path).to_string();
    Ok(Some((bytes, mime)))
}

pub fn write_file_in_dir(
    root: &Path,
    rel_path: &str,
    bytes: &[u8],
    temp_seq: u64,
) -> Result<WorkspaceDiskFile, String> {
    if bytes.len() as u64 > MAX_WORKSPACE_FILE_BYTES {
        return Err(format!(
            "file '{}' exceeds the {} MB workspace limit",
            rel_path,
            MAX_WORKSPACE_FILE_BYTES / (1024 * 1024)
        ));
    }
    let normalized = normalize_relative_path(rel_path)?;
    std::fs::create_dir_all(root).map_err(|e| format!("create workspace root: {e}"))?;
    let canon_root =
        std::fs::canonicalize(root).map_err(|e| format!("canonicalize workspace root: {e}"))?;

    let segments: Vec<&str> = normalized.split('/').collect();
    let (file_name, parent_segments) = segments
        .split_last()
        .ok_or_else(|| "path must be a non-empty relative file path".to_string())?;

    let mut current = canon_root.clone();
    for seg in parent_segments {
        current.push(seg);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing to write through symlink directory '{seg}'"
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("parent path component '{seg}' is not a directory"));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current)
                    .map_err(|e| format!("create directory '{seg}': {e}"))?;
                let _ = set_unix_mode(&current, 0o700);
            }
            Err(err) => return Err(format!("inspect directory '{seg}': {err}")),
        }
    }

    let canon_parent =
        std::fs::canonicalize(&current).map_err(|e| format!("canonicalize parent dir: {e}"))?;
    if !canon_parent.starts_with(&canon_root) {
        return Err(format!("path '{normalized}' escapes workspace"));
    }

    let target = canon_parent.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing to overwrite symlink '{normalized}'"));
        }
        if meta.is_dir() {
            return Err(format!("cannot overwrite directory '{normalized}'"));
        }
    }

    let tmp_name = format!("{TEMP_FILE_PREFIX}{}-{temp_seq}", std::process::id());
    let tmp_path = canon_parent.join(tmp_name);
    if let Err(err) = std::fs::write(&tmp_path, bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("write file '{normalized}': {err}"));
    }
    if let Err(err) = std::fs::rename(&tmp_path, &target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("commit file '{normalized}': {err}"));
    }

    let meta = std::fs::metadata(&target).map_err(|e| format!("stat '{normalized}': {e}"))?;
    Ok(WorkspaceDiskFile {
        path: normalized.clone(),
        size: meta.len(),
        mime_type: infer_plain_mime_type(&normalized).to_string(),
        modified_ms: modified_ms(&meta),
    })
}

pub fn list_files_in_dir(root: &Path) -> Result<Vec<WorkspaceDiskFile>, String> {
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let canon_root =
        std::fs::canonicalize(root).map_err(|e| format!("canonicalize workspace dir: {e}"))?;
    let mut entries = Vec::new();
    walk_dir(&canon_root, &canon_root, &mut entries)?;
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

fn walk_dir(
    root: &Path,
    dir: &Path,
    out: &mut Vec<WorkspaceDiskFile>,
) -> Result<(), String> {
    if out.len() >= MAX_LIST_ENTRIES {
        return Ok(());
    }
    let read_dir = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("read workspace dir: {err}")),
    };
    let mut children: Vec<PathBuf> = read_dir
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .collect();
    children.sort();

    for path in children {
        if out.len() >= MAX_LIST_ENTRIES {
            break;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == ".DS_Store" || name.starts_with(TEMP_FILE_PREFIX) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_dir(root, &path, out)?;
        } else if meta.is_file() {
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            if rel_str.is_empty() {
                continue;
            }
            out.push(WorkspaceDiskFile {
                mime_type: infer_plain_mime_type(&rel_str).to_string(),
                path: rel_str,
                size: meta.len(),
                modified_ms: modified_ms(&meta),
            });
        }
    }
    Ok(())
}

fn make_tree_writable(dir: &Path) {
    let _ = set_unix_mode(dir, 0o700);
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Ok(meta) = std::fs::symlink_metadata(&path) {
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    make_tree_writable(&path);
                } else {
                    let _ = set_unix_mode(&path, 0o600);
                }
            }
        }
    }
}

pub fn delete_session_in(sessions_root: &Path, session_id: &str) -> Result<(), String> {
    let session_dir = sessions_root.join(sanitize_session_id(session_id));
    if !session_dir.exists() {
        return Ok(());
    }
    make_tree_writable(&session_dir);
    std::fs::remove_dir_all(&session_dir)
        .map_err(|e| format!("remove session workspace {}: {e}", session_dir.display()))
}

pub fn clear_all_sessions_in(sessions_root: &Path) -> Result<(), String> {
    if !sessions_root.is_dir() {
        return Ok(());
    }
    let entries = std::fs::read_dir(sessions_root)
        .map_err(|e| format!("read sessions root {}: {e}", sessions_root.display()))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            make_tree_writable(&path);
            let _ = std::fs::remove_dir_all(&path);
        } else {
            let _ = std::fs::remove_file(&path);
        }
    }
    Ok(())
}

fn resolve_host_fallback_file(
    raw_path: &str,
    fallback_dirs: &[String],
) -> Result<Option<Vec<u8>>, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Ok(None);
    }

    for raw_dir in fallback_dirs {
        let dir_trimmed = raw_dir.trim();
        if dir_trimmed.is_empty() {
            continue;
        }
        let dir_candidate = match dir_trimmed {
            "~" => match home.as_ref() {
                Some(h) => h.clone(),
                None => continue,
            },
            p if p.starts_with("~/") => match home.as_ref() {
                Some(h) => h.join(&p[2..]),
                None => continue,
            },
            p => PathBuf::from(p),
        };
        let Ok(canon_dir) = std::fs::canonicalize(&dir_candidate) else {
            continue;
        };
        if !canon_dir.is_dir() {
            continue;
        }
        let candidate = if Path::new(trimmed).is_absolute() {
            PathBuf::from(trimmed)
        } else {
            let Ok(rel) = normalize_relative_path(trimmed) else {
                continue;
            };
            canon_dir.join(rel)
        };
        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if !canonical.starts_with(&canon_dir) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&canonical) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_WORKSPACE_FILE_BYTES {
            return Err(format!(
                "file '{}' exceeds the {} MB workspace limit",
                trimmed,
                MAX_WORKSPACE_FILE_BYTES / (1024 * 1024)
            ));
        }
        let bytes = std::fs::read(&canonical).map_err(|e| format!("read host file: {e}"))?;
        return Ok(Some(bytes));
    }
    Ok(None)
}

fn decode_header(request: &Request<'_>, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|v| percent_decode_str(v).decode_utf8_lossy().into_owned())
        .filter(|v| !v.is_empty())
}

#[tauri::command]
pub async fn workspace_list_files<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, SessionWorkspaceState>,
    session_id: String,
) -> Result<Vec<WorkspaceDiskFile>, String> {
    ensure_main_webview(&webview)?;
    let outputs_dir = state.outputs_dir_if_exists(&app, &session_id);
    tauri::async_runtime::spawn_blocking(move || match outputs_dir {
        Some(dir) => list_files_in_dir(&dir),
        None => Ok(Vec::new()),
    })
    .await
    .map_err(|e| format!("workspace_list_files panicked: {e}"))?
}

#[tauri::command]
pub async fn workspace_read_file<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, SessionWorkspaceState>,
    session_id: String,
    path: String,
    fallback_dirs: Option<Vec<String>>,
) -> Result<Response, String> {
    ensure_main_webview(&webview)?;
    let outputs_dir = state.outputs_dir_if_exists(&app, &session_id);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(dir) = outputs_dir
            && let Some((bytes, _mime)) = read_file_in_dir(&dir, &path)?
        {
            return Ok(Response::new(bytes));
        }
        if let Some(dirs) = fallback_dirs
            && !dirs.is_empty()
            && let Some(bytes) = resolve_host_fallback_file(&path, &dirs)?
        {
            return Ok(Response::new(bytes));
        }
        Err(format!("Workspace file '{path}' not found"))
    })
    .await
    .map_err(|e| format!("workspace_read_file panicked: {e}"))?
}

#[tauri::command]
pub async fn workspace_write_file<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, SessionWorkspaceState>,
    request: Request<'_>,
) -> Result<WorkspaceDiskFile, String> {
    ensure_main_webview(&webview)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("workspace_write_file expects raw file bytes in the request body".into());
    };
    let bytes = bytes.clone();
    let session_id = decode_header(&request, "x-session-id")
        .ok_or_else(|| "workspace_write_file requires x-session-id header".to_string())?;
    let rel_path = decode_header(&request, "x-path")
        .ok_or_else(|| "workspace_write_file requires x-path header".to_string())?;
    let outputs_dir = state.ensure_outputs_dir(&app, &session_id)?;
    let seq = state.temp_seq.fetch_add(1, Ordering::Relaxed);

    tauri::async_runtime::spawn_blocking(move || {
        write_file_in_dir(&outputs_dir, &rel_path, &bytes, seq)
    })
    .await
    .map_err(|e| format!("workspace_write_file panicked: {e}"))?
}

#[tauri::command]
pub async fn workspace_delete_session<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, SessionWorkspaceState>,
    session_id: Option<String>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let root = state.sessions_root(&app);
    tauri::async_runtime::spawn_blocking(move || match session_id {
        Some(sid) if !sid.trim().is_empty() => delete_session_in(&root, &sid),
        _ => clear_all_sessions_in(&root),
    })
    .await
    .map_err(|e| format!("workspace_delete_session panicked: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "syrup-ws-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test root");
        dir
    }

    #[test]
    fn sanitizes_session_ids_without_collisions_or_traversal() {
        assert_eq!(sanitize_session_id("abc-123_XYZ"), "abc-123_XYZ");
        assert_eq!(sanitize_session_id(""), "default");
        let a = sanitize_session_id("../evil/session");
        let b = sanitize_session_id(".._evil_session");
        assert_ne!(a, b);
        assert!(!a.contains('/') && !a.contains(".."));
    }

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        assert_eq!(
            normalize_relative_path("reports/./q4.html").unwrap(),
            "reports/q4.html"
        );
        assert!(normalize_relative_path("../secret.txt").is_err());
        assert!(normalize_relative_path("reports/../../secret.txt").is_err());
        assert!(normalize_relative_path("/etc/passwd").is_err());
        assert!(normalize_relative_path("  ").is_err());
        assert!(normalize_relative_path("bad\0name.txt").is_err());
    }

    #[test]
    fn writes_reads_lists_and_deletes_session_outputs() {
        let root = temp_root("roundtrip");
        let outputs = ensure_outputs_dir_in(&root, "chat-1").unwrap();
        let entry = write_file_in_dir(&outputs, "reports/dashboard.html", b"<h1>Hi</h1>", 1)
            .expect("write html");
        assert_eq!(entry.path, "reports/dashboard.html");
        assert_eq!(entry.mime_type, "text/html");
        assert_eq!(entry.size, 11);

        let (bytes, mime) = read_file_in_dir(&outputs, "reports/dashboard.html")
            .unwrap()
            .expect("file exists");
        assert_eq!(bytes, b"<h1>Hi</h1>");
        assert_eq!(mime, "text/html; charset=utf-8");

        let listed = list_files_in_dir(&outputs).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, "reports/dashboard.html");

        delete_session_in(&root, "chat-1").unwrap();
        assert!(!root.join("chat-1").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escapes_on_read_and_write() {
        let root = temp_root("symlink");
        let outside = root.join("outside.txt");
        std::fs::write(&outside, b"secret").unwrap();
        let outputs = ensure_outputs_dir_in(&root, "chat-sym").unwrap();
        let link = outputs.join("leak.txt");
        std::os::unix::fs::symlink(&outside, &link).unwrap();

        assert!(read_file_in_dir(&outputs, "leak.txt").is_err());
        assert!(write_file_in_dir(&outputs, "leak.txt", b"overwrite", 2).is_err());
        assert!(list_files_in_dir(&outputs).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_host_fallback_only_inside_allowed_dirs() {
        let root = temp_root("fallback");
        let allowed = root.join("repo");
        let forbidden = root.join("other");
        std::fs::create_dir_all(&allowed).unwrap();
        std::fs::create_dir_all(&forbidden).unwrap();
        std::fs::write(allowed.join("chart.png"), b"PNGDATA").unwrap();
        std::fs::write(forbidden.join("secret.txt"), b"NOPE").unwrap();

        let dirs = vec![allowed.to_string_lossy().into_owned()];
        assert_eq!(
            resolve_host_fallback_file("chart.png", &dirs).unwrap(),
            Some(b"PNGDATA".to_vec())
        );
        assert_eq!(
            resolve_host_fallback_file("../other/secret.txt", &dirs).unwrap(),
            None
        );
        assert_eq!(
            resolve_host_fallback_file(&forbidden.join("secret.txt").to_string_lossy(), &dirs)
                .unwrap(),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
