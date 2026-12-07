//! Tauri IPC bridge for the OS-native sandboxed Python REPL.
//!
//! Security boundaries:
//! - Every command enforces `ensure_main_webview(&webview)` so embedded browser
//!   and preview sub-webviews can never execute Python.
//! - Each chat session gets an isolated `0700` scratch workspace that is deleted
//!   on reset, session switch, or app exit.
//! - Staged `present_file()` outputs are canonicalized and verified to stay
//!   strictly inside the session workspace before Rust reads them.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use percent_encoding::percent_decode_str;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::browser::ensure_main_webview;
use crate::python_runtime::{
    ManagedPythonStatus, ensure_managed_python, is_managed_venv_ready, managed_python_status,
    reset_managed_python,
};
use crate::python_sandbox::{
    ExecutionMode, GlobalSummary, SandboxConfig, SandboxedWorker, StagedFile,
};
use crate::session_workspace::{SessionWorkspaceState, write_file_in_dir};

const PHASE_EVENT: &str = "python://phase";
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 300_000;
const MAX_PRESENTED_FILES: usize = 10;
const MAX_PRESENTED_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_UPLOAD_FILES: usize = 50;
const MAX_UPLOAD_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES: u64 = 250 * 1024 * 1024;
const MAX_IDLE_SESSION_WORKERS: usize = 4;
const MAX_UPLOAD_SESSIONS: usize = 8;
const INTERRUPT_ESCALATION_MS: u64 = 600;

struct ActiveWorker {
    mode: ExecutionMode,
    working_dir: PathBuf,
    project_dirs: Vec<PathBuf>,
    staging_dir: PathBuf,
    worker: SandboxedWorker,
}

impl Drop for ActiveWorker {
    fn drop(&mut self) {
        self.worker.kill();
        let _ = std::fs::remove_dir_all(&self.staging_dir);
        if self.mode == ExecutionMode::Sandboxed {
            let _ = std::fs::remove_dir_all(&self.working_dir);
        }
    }
}

struct WorkerSlot {
    worker: Mutex<Option<ActiveWorker>>,
    active_pgid: AtomicI32,
    run_seq: AtomicU64,
    last_used: AtomicU64,
    is_ephemeral: bool,
}

impl WorkerSlot {
    fn new(is_ephemeral: bool, now_seq: u64) -> Self {
        Self {
            worker: Mutex::new(None),
            active_pgid: AtomicI32::new(0),
            run_seq: AtomicU64::new(0),
            last_used: AtomicU64::new(now_seq),
            is_ephemeral,
        }
    }
}

struct SessionUploads {
    dir: PathBuf,
    /// Maps `file_id -> mounted_name` for idempotent staging.
    files: HashMap<String, String>,
    /// Maps `logical_path -> (mounted_name, size_bytes)` so updated workspace artifacts overwrite cleanly.
    logical_paths: HashMap<String, (String, u64)>,
    used_names: HashSet<String>,
    total_bytes: u64,
    last_used: u64,
}

impl SessionUploads {
    fn create(dir: PathBuf, last_used: u64) -> Result<Self, String> {
        if dir.exists() {
            let _ = set_dir_mode(&dir, 0o700);
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("create uploads dir: {e}"))?;
        let canonical =
            std::fs::canonicalize(&dir).map_err(|e| format!("canonicalize uploads dir: {e}"))?;
        set_dir_mode(&canonical, 0o500)?;
        Ok(Self {
            dir: canonical,
            files: HashMap::new(),
            logical_paths: HashMap::new(),
            used_names: HashSet::new(),
            total_bytes: 0,
            last_used,
        })
    }

    fn stage(
        &mut self,
        file_id: &str,
        raw_name: &str,
        logical_path: Option<&str>,
        bytes: &[u8],
    ) -> Result<String, String> {
        if let Some(existing) = self.files.get(file_id) {
            return Ok(existing.clone());
        }
        let size = bytes.len() as u64;
        if size > MAX_UPLOAD_FILE_BYTES {
            return Err(format!(
                "uploaded file {raw_name} exceeds the 50 MB sandbox limit"
            ));
        }

        let normalized_logical = logical_path
            .map(sanitize_upload_name)
            .filter(|p| !p.is_empty());

        if let Some(ref logical) = normalized_logical
            && let Some((existing_name, prev_size)) = self.logical_paths.get(logical).cloned()
        {
            let next_total = self
                .total_bytes
                .saturating_sub(prev_size)
                .saturating_add(size);
            if next_total > MAX_UPLOAD_TOTAL_BYTES {
                return Err("total mounted upload size exceeds the 250 MB session limit".into());
            }
            let target = self.dir.join(&existing_name);
            set_dir_mode(&self.dir, 0o700)?;
            let write_result = (|| -> Result<(), String> {
                if target.exists() {
                    let _ = set_file_mode(&target, 0o600);
                }
                std::fs::write(&target, bytes)
                    .map_err(|e| format!("write upload {}: {e}", target.display()))?;
                set_file_mode(&target, 0o400)?;
                Ok(())
            })();
            let _ = set_dir_mode(&self.dir, 0o500);
            write_result?;

            self.total_bytes = next_total;
            self.logical_paths
                .insert(logical.clone(), (existing_name.clone(), size));
            self.files
                .insert(file_id.to_string(), existing_name.clone());
            return Ok(existing_name);
        }

        if self.files.len() >= MAX_UPLOAD_FILES {
            return Err(format!(
                "at most {MAX_UPLOAD_FILES} uploaded files can be mounted per session"
            ));
        }
        if self.total_bytes.saturating_add(size) > MAX_UPLOAD_TOTAL_BYTES {
            return Err("total mounted upload size exceeds the 250 MB session limit".into());
        }

        let sanitized = normalized_logical
            .clone()
            .unwrap_or_else(|| sanitize_upload_name(raw_name));
        let mounted_name = dedupe_upload_name(&sanitized, &mut self.used_names);
        let target = self.dir.join(&mounted_name);

        // Temporarily make directory writable while placing the read-only file.
        set_dir_mode(&self.dir, 0o700)?;
        let write_result = (|| -> Result<(), String> {
            std::fs::write(&target, bytes)
                .map_err(|e| format!("write upload {}: {e}", target.display()))?;
            set_file_mode(&target, 0o400)?;
            Ok(())
        })();
        let _ = set_dir_mode(&self.dir, 0o500);
        write_result?;

        self.total_bytes = self.total_bytes.saturating_add(size);
        self.files.insert(file_id.to_string(), mounted_name.clone());
        if let Some(logical) = normalized_logical {
            self.logical_paths
                .insert(logical, (mounted_name.clone(), size));
        }
        Ok(mounted_name)
    }
}

impl Drop for SessionUploads {
    fn drop(&mut self) {
        let _ = set_dir_mode(&self.dir, 0o700);
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let _ = set_file_mode(&entry.path(), 0o600);
            }
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn set_dir_mode(path: &Path, mode: u32) -> Result<(), String> {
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

fn set_file_mode(path: &Path, mode: u32) -> Result<(), String> {
    set_dir_mode(path, mode)
}

fn sanitize_upload_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('.');
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | '\0') {
                '_'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "file".to_string()
    } else {
        cleaned
    }
}

fn dedupe_upload_name(name: &str, used: &mut HashSet<String>) -> String {
    if used.insert(name.to_string()) {
        return name.to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
        _ => (name, None),
    };
    let mut n = 2u32;
    loop {
        let candidate = match ext {
            Some(e) => format!("{stem}_{n}.{e}"),
            None => format!("{stem}_{n}"),
        };
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

struct PythonManager {
    workers: Mutex<HashMap<String, Arc<WorkerSlot>>>,
    uploads: Mutex<HashMap<String, SessionUploads>>,
    use_seq: AtomicU64,
    workspace_seq: AtomicU64,
    skip_managed_download: bool,
}

impl Default for PythonManager {
    fn default() -> Self {
        Self {
            workers: Mutex::new(HashMap::new()),
            uploads: Mutex::new(HashMap::new()),
            use_seq: AtomicU64::new(1),
            workspace_seq: AtomicU64::new(1),
            skip_managed_download: false,
        }
    }
}

impl PythonManager {
    fn next_use_seq(&self) -> u64 {
        self.use_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn get_or_create_slot(&self, worker_key: &str) -> Result<Arc<WorkerSlot>, String> {
        let now = self.next_use_seq();
        let is_ephemeral = worker_key.starts_with("agent:");
        let mut evicted: Vec<Arc<WorkerSlot>> = Vec::new();
        let slot = {
            let mut map = self
                .workers
                .lock()
                .map_err(|_| "python workers lock poisoned".to_string())?;
            if let Some(existing) = map.get(worker_key) {
                existing.last_used.store(now, Ordering::Relaxed);
                Arc::clone(existing)
            } else {
                // Evict least-recently-used idle session workers if over cap.
                if !is_ephemeral {
                    let mut idle_sessions: Vec<(u64, String)> = map
                        .iter()
                        .filter(|(_, s)| {
                            !s.is_ephemeral && s.active_pgid.load(Ordering::SeqCst) == 0
                        })
                        .map(|(k, s)| (s.last_used.load(Ordering::Relaxed), k.clone()))
                        .collect();
                    idle_sessions.sort_by_key(|(seq, _)| *seq);
                    while idle_sessions.len() >= MAX_IDLE_SESSION_WORKERS {
                        let (_, oldest_key) = idle_sessions.remove(0);
                        if let Some(removed) = map.remove(&oldest_key) {
                            evicted.push(removed);
                        }
                    }
                }
                let created = Arc::new(WorkerSlot::new(is_ephemeral, now));
                map.insert(worker_key.to_string(), Arc::clone(&created));
                created
            }
        };
        for old in evicted {
            if let Ok(mut guard) = old.worker.lock() {
                guard.take();
            }
        }
        Ok(slot)
    }

    fn lookup_slot(&self, worker_key: &str) -> Option<Arc<WorkerSlot>> {
        self.workers
            .lock()
            .ok()
            .and_then(|map| map.get(worker_key).cloned())
    }

    fn all_slots(&self) -> Vec<Arc<WorkerSlot>> {
        self.workers
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default()
    }
}

#[derive(Default)]
pub struct PythonState {
    manager: Arc<PythonManager>,
}

impl PythonState {
    /// Creates a `PythonState` that resolves an already-installed or system Python interpreter
    /// without attempting network downloads (used by automated IPC/smoke tests).
    pub fn without_managed_download() -> Self {
        Self {
            manager: Arc::new(PythonManager {
                skip_managed_download: true,
                ..PythonManager::default()
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentedFilePayload {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonRunResponse {
    pub stdout: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub interrupted: bool,
    pub restarted: bool,
    pub images: Vec<String>,
    pub dropped: u64,
    pub files: Vec<PresentedFilePayload>,
    pub globals: Vec<GlobalSummary>,
}

#[derive(Debug, Clone)]
struct ResolvedPython {
    executable: PathBuf,
    read_only_paths: Vec<PathBuf>,
}

fn candidate_python_binaries(app_data_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(env_py) = std::env::var("SIMPLE_SYRUP_PYTHON") {
        let trimmed = env_py.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(dir) = app_data_dir {
        candidates.push(dir.join("python").join("venv").join("bin").join("python3"));
        candidates.push(dir.join("python").join("bin").join("python3"));
    }
    candidates.push(PathBuf::from("python3"));
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/python3"));
        candidates.push(PathBuf::from("/usr/local/bin/python3"));
        candidates.push(PathBuf::from("/usr/bin/python3"));
    }
    #[cfg(target_os = "linux")]
    {
        candidates.push(PathBuf::from("/usr/bin/python3"));
        candidates.push(PathBuf::from("/usr/local/bin/python3"));
    }
    candidates
}

fn probe_python_binary(candidate: &Path) -> Option<ResolvedPython> {
    // Use `sys.executable` (not realpath) so venv symlinks preserve `pyvenv.cfg` discovery,
    // while including the realpath prefixes in `read_only_paths`.
    let output = Command::new(candidate)
        .args([
            "-s",
            "-c",
            "import sys, os; print(os.path.join(os.path.realpath(os.path.dirname(sys.executable)), os.path.basename(sys.executable))); print(os.path.realpath(sys.prefix)); print(os.path.realpath(sys.base_prefix))",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let mut lines = text.lines();
    let exe = PathBuf::from(lines.next()?.trim());
    if !exe.is_file() {
        return None;
    }
    let mut ro = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            ro.push(PathBuf::from(trimmed));
        }
    }
    #[cfg(target_os = "macos")]
    {
        for dir in [
            "/opt/homebrew/opt",
            "/opt/homebrew/Cellar",
            "/usr/local/opt",
        ] {
            let p = PathBuf::from(dir);
            if p.exists() {
                ro.push(p);
            }
        }
    }
    Some(ResolvedPython {
        executable: exe,
        read_only_paths: ro,
    })
}

fn resolve_python_runtime(app_data_dir: Option<&Path>) -> Result<ResolvedPython, String> {
    if let Ok(env_py) = std::env::var("SIMPLE_SYRUP_PYTHON") {
        let trimmed = env_py.trim();
        if !trimmed.is_empty() {
            if let Some(resolved) = probe_python_binary(Path::new(trimmed)) {
                return Ok(resolved);
            }
            return Err(format!(
                "SIMPLE_SYRUP_PYTHON={trimmed} is not a usable Python 3 interpreter"
            ));
        }
    }

    let mut provision_err: Option<String> = None;
    if let Some(dir) = app_data_dir {
        match ensure_managed_python(dir) {
            Ok(managed_py) => {
                if let Some(resolved) = probe_python_binary(&managed_py) {
                    return Ok(resolved);
                }
                provision_err = Some(format!(
                    "Managed Python at {} failed to start",
                    managed_py.display()
                ));
            }
            Err(err) => {
                log::warn!(
                    "Managed Python provisioning failed, falling back to system Python: {err}"
                );
                provision_err = Some(err);
            }
        }
    }

    for candidate in candidate_python_binaries(app_data_dir) {
        if let Some(resolved) = probe_python_binary(&candidate) {
            return Ok(resolved);
        }
    }

    match provision_err {
        Some(err) => Err(format!(
            "Failed to provision managed Python ({err}) and no system Python 3 was found."
        )),
        None => Err(
            "No usable Python 3 interpreter was found on this machine. Install Python 3 or set SIMPLE_SYRUP_PYTHON."
                .into(),
        ),
    }
}

fn read_staged_files(
    staging_dir: &Path,
    staged: &[StagedFile],
    mirror_outputs_dir: Option<&Path>,
    seq_counter: &AtomicU64,
) -> Result<Vec<PresentedFilePayload>, String> {
    if staged.is_empty() {
        return Ok(Vec::new());
    }
    let canonical_stage =
        std::fs::canonicalize(staging_dir).map_err(|e| format!("canonicalize staging dir: {e}"))?;
    let mut files = Vec::with_capacity(staged.len().min(MAX_PRESENTED_FILES));
    for entry in staged.iter().take(MAX_PRESENTED_FILES) {
        let path = Path::new(&entry.staged_path);
        let canonical =
            std::fs::canonicalize(path).map_err(|e| format!("staged file {}: {e}", entry.name))?;
        if !canonical.starts_with(&canonical_stage) {
            return Err(format!(
                "staged file {} resolves outside the staging directory",
                entry.name
            ));
        }
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("stat staged file {}: {e}", entry.name))?;
        if !meta.is_file() {
            return Err(format!("staged file {} is not a regular file", entry.name));
        }
        if meta.len() > MAX_PRESENTED_FILE_BYTES {
            return Err(format!(
                "staged file {} exceeds the 50 MB limit",
                entry.name
            ));
        }
        let bytes = std::fs::read(&canonical)
            .map_err(|e| format!("read staged file {}: {e}", entry.name))?;
        if let Some(outputs_dir) = mirror_outputs_dir {
            let seq = seq_counter.fetch_add(1, Ordering::Relaxed);
            if let Err(err) = write_file_in_dir(outputs_dir, &entry.name, &bytes, seq) {
                log::warn!("failed to mirror python presented file '{}' to outputs: {err}", entry.name);
            }
        }
        files.push(PresentedFilePayload {
            name: entry.name.clone(),
            mime_type: entry.mime_type.clone(),
            data_base64: BASE64.encode(bytes),
        });
    }
    Ok(files)
}

fn allocate_workspace_dir(manager: &PythonManager) -> PathBuf {
    let seq = manager.workspace_seq.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "simple-syrup-python-{}-{}",
        std::process::id(),
        seq
    ))
}

fn allocate_staging_dir(manager: &PythonManager) -> PathBuf {
    let seq = manager.workspace_seq.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "simple-syrup-python-stage-{}-{}",
        std::process::id(),
        seq
    ))
}

fn session_key(session_id: &Option<String>) -> String {
    session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string()
}

fn resolve_worker_key(worker_id: &Option<String>, session_id: &Option<String>) -> String {
    if let Some(wid) = worker_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return wid.to_string();
    }
    format!("session:{}", session_key(session_id))
}

fn resolve_host_dir(raw: &str, label: &str) -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let candidate = match raw.trim() {
        "~" => home.ok_or_else(|| "HOME is not set".to_string())?,
        path if path.starts_with("~/") => {
            let base = home.ok_or_else(|| "HOME is not set".to_string())?;
            base.join(&path[2..])
        }
        path => PathBuf::from(path),
    };
    if !candidate.is_dir() {
        return Err(format!("{label} does not exist: {}", candidate.display()));
    }
    std::fs::canonicalize(&candidate)
        .map_err(|e| format!("canonicalize {label} {}: {e}", candidate.display()))
}

fn resolve_host_working_dir(raw: Option<&str>) -> Result<PathBuf, String> {
    if let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        return resolve_host_dir(trimmed, "host working directory");
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let candidate = match home {
        Some(h) if h.is_dir() => h,
        _ => std::env::current_dir()
            .map_err(|e| format!("resolve fallback host working dir: {e}"))?,
    };
    std::fs::canonicalize(&candidate)
        .map_err(|e| format!("canonicalize host working dir {}: {e}", candidate.display()))
}

fn ensure_session_uploads_dir(
    manager: &PythonManager,
    session_id: &Option<String>,
    uploads_dir: PathBuf,
) -> Result<PathBuf, String> {
    let key = session_key(session_id);
    let now = manager.next_use_seq();
    let mut map = manager
        .uploads
        .lock()
        .map_err(|_| "python uploads lock poisoned".to_string())?;
    if let Some(existing) = map.get_mut(&key) {
        existing.last_used = now;
        return Ok(existing.dir.clone());
    }
    if map.len() >= MAX_UPLOAD_SESSIONS
        && let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, u)| u.last_used)
            .map(|(k, _)| k.clone())
    {
        map.remove(&oldest_key);
    }
    let created = SessionUploads::create(uploads_dir, now)?;
    let path = created.dir.clone();
    map.insert(key, created);
    Ok(path)
}

fn decode_header(request: &Request<'_>, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|v| percent_decode_str(v).decode_utf8_lossy().into_owned())
        .filter(|v| !v.is_empty())
}

#[cfg(unix)]
fn signal_process_group(pgid: i32, sig: i32) -> Result<(), String> {
    if pgid <= 0 {
        return Ok(());
    }
    // SAFETY: `kill(-pgid, sig)` delivers `sig` to the worker's isolated process group.
    let rc = unsafe { libc::kill(-pgid, sig) };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        return Ok(());
    }
    Err(format!(
        "failed to send signal {sig} to python process group {pgid}: {err}"
    ))
}

#[cfg(not(unix))]
fn signal_process_group(_pgid: i32, _sig: i32) -> Result<(), String> {
    Ok(())
}

/// Stages a user-attached chat file into the session's read-only `uploads/` directory.
///
/// The body is raw file bytes; metadata arrives in `x-session-id`, `x-file-id`, `x-file-name`,
/// and optional `x-logical-path` (percent-encoded). Returns the sanitized filename mounted inside `uploads/`.
#[tauri::command]
pub async fn python_stage_upload<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, PythonState>,
    workspace: State<'_, SessionWorkspaceState>,
    request: Request<'_>,
) -> Result<String, String> {
    ensure_main_webview(&webview)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("python_stage_upload expects raw file bytes in the request body".into());
    };
    let bytes = bytes.clone();
    let session_id = decode_header(&request, "x-session-id");
    let file_id = decode_header(&request, "x-file-id")
        .ok_or_else(|| "python_stage_upload requires x-file-id header".to_string())?;
    let file_name = decode_header(&request, "x-file-name").unwrap_or_else(|| "file".to_string());
    let logical_path = decode_header(&request, "x-logical-path");
    let manager = Arc::clone(&state.manager);
    let key = session_key(&session_id);
    let uploads_root = workspace.ensure_uploads_dir(&app, &key)?;

    tauri::async_runtime::spawn_blocking(move || {
        let now = manager.next_use_seq();
        let mut map = manager
            .uploads
            .lock()
            .map_err(|_| "python uploads lock poisoned".to_string())?;
        if !map.contains_key(&key) {
            if map.len() >= MAX_UPLOAD_SESSIONS
                && let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, u)| u.last_used)
                    .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
            map.insert(key.clone(), SessionUploads::create(uploads_root, now)?);
        }
        let uploads = map.get_mut(&key).expect("session uploads initialized");
        uploads.last_used = now;
        uploads.stage(&file_id, &file_name, logical_path.as_deref(), &bytes)
    })
    .await
    .map_err(|e| format!("python stage upload panicked: {e}"))?
}

fn resolve_host_project_dirs(
    raw_dirs: Option<&[String]>,
    fallback_cwd: &Path,
) -> Result<Vec<PathBuf>, String> {
    let mut resolved = Vec::new();
    let mut seen = HashSet::new();
    if let Some(dirs) = raw_dirs {
        for raw in dirs {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let canonical = resolve_host_dir(trimmed, "project directory")?;
            if seen.insert(canonical.clone()) {
                resolved.push(canonical);
            }
        }
    }
    if resolved.is_empty() {
        resolved.push(fallback_cwd.to_path_buf());
    }
    Ok(resolved)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn python_run<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, PythonState>,
    workspace: State<'_, SessionWorkspaceState>,
    code: String,
    session_id: Option<String>,
    timeout_ms: Option<u64>,
    worker_id: Option<String>,
    sandboxed: Option<bool>,
    working_dir: Option<String>,
    project_dirs: Option<Vec<String>>,
) -> Result<PythonRunResponse, String> {
    ensure_main_webview(&webview)?;
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    );
    let mode = if sandboxed.unwrap_or(true) {
        ExecutionMode::Sandboxed
    } else {
        ExecutionMode::Host
    };
    let worker_key = resolve_worker_key(&worker_id, &session_id);
    let sess_key = session_key(&session_id);
    let session_uploads_root = workspace.ensure_uploads_dir(&app, &sess_key)?;
    let session_outputs_root = workspace.ensure_outputs_dir(&app, &sess_key)?;
    let manager = Arc::clone(&state.manager);
    let app_data_dir = if manager.skip_managed_download {
        None
    } else {
        app.path().app_data_dir().ok()
    };

    tauri::async_runtime::spawn_blocking(move || {
        let slot = manager.get_or_create_slot(&worker_key)?;
        let mut guard = slot
            .worker
            .lock()
            .map_err(|_| "python worker lock poisoned".to_string())?;

        let requested_host_cwd = if mode == ExecutionMode::Host {
            Some(resolve_host_working_dir(working_dir.as_deref())?)
        } else {
            None
        };
        let requested_project_dirs = if let Some(ref cwd) = requested_host_cwd {
            resolve_host_project_dirs(project_dirs.as_deref(), cwd)?
        } else {
            Vec::new()
        };

        let needs_respawn = match &*guard {
            Some(active) => {
                active.mode != mode
                    || (mode == ExecutionMode::Host
                        && (requested_host_cwd.as_ref() != Some(&active.working_dir)
                            || requested_project_dirs != active.project_dirs))
            }
            None => false,
        };
        if needs_respawn {
            guard.take();
        }

        if guard.is_none() {
            let has_env_override = std::env::var("SIMPLE_SYRUP_PYTHON")
                .ok()
                .is_some_and(|v| !v.trim().is_empty());
            let needs_install = !has_env_override
                && app_data_dir
                    .as_deref()
                    .is_some_and(|dir| !is_managed_venv_ready(dir));
            let _ = app.emit(
                PHASE_EVENT,
                if needs_install {
                    "installing"
                } else {
                    "starting"
                },
            );
            let runtime = resolve_python_runtime(app_data_dir.as_deref())?;
            if needs_install {
                let _ = app.emit(PHASE_EVENT, "starting");
            }
            let target_working_dir = match mode {
                ExecutionMode::Sandboxed => allocate_workspace_dir(&manager),
                ExecutionMode::Host => requested_host_cwd
                    .clone()
                    .expect("host working dir resolved"),
            };
            let staging_dir = allocate_staging_dir(&manager);
            let uploads_dir =
                ensure_session_uploads_dir(&manager, &session_id, session_uploads_root.clone())?;
            let mut config = SandboxConfig::new(runtime.executable, target_working_dir);
            config.mode = mode;
            config.read_only_paths = runtime.read_only_paths;
            config.staging_dir = Some(staging_dir);
            config.uploads_dir = Some(uploads_dir);
            config.outputs_dir = Some(session_outputs_root.clone());
            config.outputs_read_only = slot.is_ephemeral;
            config.project_dirs = requested_project_dirs.clone();
            let worker = SandboxedWorker::spawn(config)?;
            let canonical_ws = worker.workspace_dir().to_path_buf();
            let canonical_stage = worker.staging_dir().to_path_buf();
            *guard = Some(ActiveWorker {
                mode,
                working_dir: canonical_ws,
                project_dirs: requested_project_dirs,
                staging_dir: canonical_stage,
                worker,
            });
        }

        let _ = app.emit(PHASE_EVENT, "running");

        let seq = slot.run_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let pgid = guard.as_ref().map(|a| a.worker.pgid()).unwrap_or(0);
        slot.active_pgid.store(pgid, Ordering::SeqCst);

        let result = {
            let active = guard.as_mut().expect("worker initialized");
            active.worker.run_cell(&code, timeout)
        };

        // Clear active_pgid only if we are still the current run.
        if slot.run_seq.load(Ordering::SeqCst) == seq {
            slot.active_pgid.store(0, Ordering::SeqCst);
        }

        match result {
            Ok(outcome) => {
                let staging_dir = guard
                    .as_ref()
                    .map(|a| a.staging_dir.clone())
                    .unwrap_or_default();
                let mirror_outputs = (!slot.is_ephemeral).then_some(session_outputs_root.as_path());
                let files = read_staged_files(
                    &staging_dir,
                    &outcome.files,
                    mirror_outputs,
                    &manager.workspace_seq,
                )?;
                Ok(PythonRunResponse {
                    stdout: outcome.stdout,
                    result: outcome.result,
                    error: outcome.error,
                    interrupted: outcome.interrupted,
                    restarted: false,
                    images: outcome.images,
                    dropped: outcome.dropped,
                    files,
                    globals: outcome.globals,
                })
            }
            Err(err) => {
                // Worker timed out, crashed, or was SIGKILL'd: drop & clean up ephemeral state.
                guard.take();
                Ok(PythonRunResponse {
                    stdout: String::new(),
                    result: None,
                    error: Some(err),
                    interrupted: false,
                    restarted: true,
                    images: Vec::new(),
                    dropped: 0,
                    files: Vec::new(),
                    globals: Vec::new(),
                })
            }
        }
    })
    .await
    .map_err(|e| format!("python task panicked: {e}"))?
}

fn interrupt_slot(slot: Arc<WorkerSlot>) -> Result<(), String> {
    let pgid = slot.active_pgid.load(Ordering::SeqCst);
    let seq = slot.run_seq.load(Ordering::SeqCst);
    if pgid <= 0 {
        return Ok(());
    }

    #[cfg(unix)]
    signal_process_group(pgid, libc::SIGINT)?;

    // If the cell is stuck in a C extension that ignores SIGINT, escalate to SIGKILL.
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(INTERRUPT_ESCALATION_MS));
        if slot.run_seq.load(Ordering::SeqCst) == seq
            && slot.active_pgid.load(Ordering::SeqCst) == pgid
        {
            #[cfg(unix)]
            if let Err(error) = signal_process_group(pgid, libc::SIGKILL) {
                log::warn!("Python interrupt escalation failed: {error}");
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn python_interrupt<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, PythonState>,
    worker_id: Option<String>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let manager = Arc::clone(&state.manager);
    if let Some(wid) = worker_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(slot) = manager.lookup_slot(wid) {
            interrupt_slot(slot)?;
        }
        return Ok(());
    }
    for slot in manager.all_slots() {
        interrupt_slot(slot)?;
    }
    Ok(())
}

fn kill_slot_process_group(slot: &WorkerSlot) -> Result<(), String> {
    let pgid = slot.active_pgid.swap(0, Ordering::SeqCst);
    if pgid > 0 {
        #[cfg(unix)]
        signal_process_group(pgid, libc::SIGKILL)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn python_reset<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, PythonState>,
    worker_id: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let manager = Arc::clone(&state.manager);

    let target_worker = worker_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let target_session = session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let removed_slots: Vec<Arc<WorkerSlot>> = {
        let mut map = manager
            .workers
            .lock()
            .map_err(|_| "python workers lock poisoned".to_string())?;
        if let Some(ref wid) = target_worker {
            map.remove(wid).into_iter().collect()
        } else if let Some(ref sid) = target_session {
            let exact = format!("session:{sid}");
            let mut out = Vec::new();
            if let Some(slot) = map.remove(&exact) {
                out.push(slot);
            }
            out
        } else {
            map.drain().map(|(_, s)| s).collect()
        }
    };

    for slot in &removed_slots {
        kill_slot_process_group(slot)?;
    }

    tauri::async_runtime::spawn_blocking(move || {
        for slot in removed_slots {
            if let Ok(mut guard) = slot.worker.lock() {
                guard.take();
            }
        }
        if target_worker.is_none()
            && let Ok(mut uploads) = manager.uploads.lock()
        {
            if let Some(ref sid) = target_session {
                uploads.remove(sid);
            } else {
                uploads.clear();
            }
        }
    })
    .await
    .map_err(|e| format!("python reset panicked: {e}"))?;

    Ok(())
}

#[tauri::command]
pub async fn python_runtime_status<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<ManagedPythonStatus, String> {
    ensure_main_webview(&webview)?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || managed_python_status(&dir))
        .await
        .map_err(|e| format!("python runtime status panicked: {e}"))
}

#[tauri::command]
pub async fn python_runtime_reset<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, PythonState>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let manager = Arc::clone(&state.manager);

    let removed_slots: Vec<Arc<WorkerSlot>> = {
        let mut map = manager
            .workers
            .lock()
            .map_err(|_| "python workers lock poisoned".to_string())?;
        map.drain().map(|(_, s)| s).collect()
    };
    for slot in &removed_slots {
        kill_slot_process_group(slot)?;
    }

    tauri::async_runtime::spawn_blocking(move || {
        for slot in removed_slots {
            if let Ok(mut guard) = slot.worker.lock() {
                guard.take();
            }
        }
        reset_managed_python(&dir)
    })
    .await
    .map_err(|e| format!("python runtime reset panicked: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_python_runtime_finds_interpreter() {
        let resolved = resolve_python_runtime(None).expect("python3 should resolve");
        assert!(resolved.executable.is_file());
        assert!(!resolved.read_only_paths.is_empty());
    }

    #[test]
    fn sanitize_and_dedupe_upload_names() {
        assert_eq!(sanitize_upload_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_upload_name("a/b/c.csv"), "c.csv");
        assert_eq!(sanitize_upload_name(".."), "file");
        assert_eq!(sanitize_upload_name(".env"), "env");

        let mut used = HashSet::new();
        assert_eq!(dedupe_upload_name("data.csv", &mut used), "data.csv");
        assert_eq!(dedupe_upload_name("data.csv", &mut used), "data_2.csv");
        assert_eq!(dedupe_upload_name("data.csv", &mut used), "data_3.csv");
        assert_eq!(dedupe_upload_name("README", &mut used), "README");
        assert_eq!(dedupe_upload_name("README", &mut used), "README_2");
    }

    #[test]
    fn session_uploads_enforces_read_only_and_idempotency() {
        let dir =
            std::env::temp_dir().join(format!("simple-syrup-uploads-unit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let canonical_dir = {
            let mut uploads = SessionUploads::create(dir.clone(), 1).unwrap();
            let first = uploads
                .stage("id-1", "../report.csv", None, b"a,b\n1,2\n")
                .unwrap();
            assert_eq!(first, "report.csv");
            // Same file_id is idempotent and does not duplicate or double-count bytes.
            let again = uploads
                .stage("id-1", "../report.csv", None, b"a,b\n1,2\n")
                .unwrap();
            assert_eq!(again, "report.csv");
            assert_eq!(uploads.total_bytes, 8);

            // Different file_id with same filename (no logical_path) gets deduplicated.
            let second = uploads.stage("id-2", "report.csv", None, b"x,y\n").unwrap();
            assert_eq!(second, "report_2.csv");
            assert_eq!(uploads.total_bytes, 12);

            // Versioned artifact with logical_path overwrites in place instead of creating _2.
            let v1 = uploads
                .stage("art-1", "notes.md", Some("notes.md"), b"version 1")
                .unwrap();
            assert_eq!(v1, "notes.md");
            let v2 = uploads
                .stage("art-2", "notes.md", Some("notes.md"), b"version 2 updated")
                .unwrap();
            assert_eq!(v2, "notes.md");
            assert_eq!(
                std::fs::read(uploads.dir.join("notes.md")).unwrap(),
                b"version 2 updated"
            );
            assert!(!uploads.dir.join("notes_2.md").exists());
            assert_eq!(uploads.total_bytes, 12 + 17);

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = std::fs::metadata(&uploads.dir)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(dir_mode, 0o500);
                let file_mode = std::fs::metadata(uploads.dir.join("report.csv"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(file_mode, 0o400);
            }
            uploads.dir.clone()
        };
        // Drop removes the read-only directory cleanly.
        assert!(!canonical_dir.exists());
    }

    #[test]
    fn read_staged_files_rejects_escape_outside_workspace() {
        let base =
            std::env::temp_dir().join(format!("simple-syrup-staged-test-{}", std::process::id()));
        let ws = base.join("ws");
        let outside = base.join("outside.txt");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(&outside, b"secret").unwrap();

        let staged = vec![StagedFile {
            name: "outside.txt".into(),
            mime_type: "text/plain".into(),
            staged_path: outside.to_string_lossy().into_owned(),
            size: 6,
        }];
        let seq = AtomicU64::new(1);
        let outputs_mirror = base.join("outputs");
        std::fs::create_dir_all(&outputs_mirror).unwrap();
        let err = read_staged_files(&ws, &staged, Some(&outputs_mirror), &seq).unwrap_err();
        assert!(err.contains("outside the staging directory"));

        // Use canonicalized staging path (matching what the sandboxed worker emits on macOS,
        // where /var -> /private/var) so the symlink lexically starts with canonical_stage.
        let canonical_ws = std::fs::canonicalize(&ws).unwrap();
        let valid = canonical_ws.join("inside.txt");
        std::fs::write(&valid, b"ok").unwrap();
        let ok_files = read_staged_files(
            &ws,
            &[StagedFile {
                name: "inside.txt".into(),
                mime_type: "text/plain".into(),
                staged_path: valid.to_string_lossy().into_owned(),
                size: 2,
            }],
            Some(&outputs_mirror),
            &seq,
        )
        .expect("legitimate in-staging file must succeed");
        assert_eq!(ok_files.len(), 1);
        assert_eq!(ok_files[0].name, "inside.txt");
        assert_eq!(
            std::fs::read(outputs_mirror.join("inside.txt")).unwrap(),
            b"ok"
        );

        #[cfg(unix)]
        {
            let link = canonical_ws.join("escape.txt");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let symlink_staged = vec![StagedFile {
                name: "escape.txt".into(),
                mime_type: "text/plain".into(),
                staged_path: link.to_string_lossy().into_owned(),
                size: 6,
            }];
            let sym_err =
                read_staged_files(&ws, &symlink_staged, Some(&outputs_mirror), &seq).unwrap_err();
            assert!(
                sym_err.contains("outside the staging directory"),
                "symlink escape inside staging dir must be rejected via canonicalize, got: {sym_err}"
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn read_staged_files_returns_empty_without_requiring_staging_dir() {
        let missing =
            std::env::temp_dir().join(format!("simple-syrup-missing-stage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&missing);
        let seq = AtomicU64::new(1);
        let files = read_staged_files(&missing, &[], None, &seq)
            .expect("empty staged list must succeed even if staging dir is absent");
        assert!(files.is_empty());
    }

    #[test]
    fn resolve_host_project_dirs_matches_standalone_cwd_and_errors_loudly_on_missing_dir() {
        let base = std::env::temp_dir().join(format!(
            "simple-syrup-proj-dirs-test-{}",
            std::process::id()
        ));
        let dir_a = base.join("a");
        let dir_b = base.join("b");
        let missing = base.join("does-not-exist");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let canon_a = std::fs::canonicalize(&dir_a).unwrap();
        let canon_b = std::fs::canonicalize(&dir_b).unwrap();

        // Standalone folder (None) resolves identically to a 1-folder project pointing at that folder.
        let standalone = resolve_host_project_dirs(None, &canon_a).unwrap();
        let single_project =
            resolve_host_project_dirs(Some(&[dir_a.to_string_lossy().into_owned()]), &canon_a)
                .unwrap();
        assert_eq!(standalone, single_project);
        assert_eq!(standalone, vec![canon_a.clone()]);

        // Multi-folder projects deduplicate canonical paths preserving order.
        let multi = resolve_host_project_dirs(
            Some(&[
                dir_a.to_string_lossy().into_owned(),
                dir_b.to_string_lossy().into_owned(),
                dir_a.to_string_lossy().into_owned(),
            ]),
            &canon_a,
        )
        .unwrap();
        assert_eq!(multi, vec![canon_a.clone(), canon_b]);

        // Missing project directories report "project directory does not exist".
        let err = resolve_host_project_dirs(
            Some(&[
                dir_a.to_string_lossy().into_owned(),
                missing.to_string_lossy().into_owned(),
            ]),
            &canon_a,
        )
        .unwrap_err();
        assert!(
            err.contains("project directory does not exist"),
            "unexpected error: {err}"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn signal_process_group_treats_esrch_as_ok_and_errors_on_invalid_signal() {
        assert!(signal_process_group(0, libc::SIGINT).is_ok());
        // Non-existent high process group ID yields ESRCH, treated as benign already-exited.
        assert!(signal_process_group(99_999_999, libc::SIGINT).is_ok());
        // Invalid signal number yields EINVAL, surfaced loudly as Err.
        assert!(signal_process_group(std::process::id() as i32, 9999).is_err());
    }

    #[test]
    #[ignore = "downloads managed python-build-standalone and scientific wheels"]
    fn managed_runtime_end_to_end_matplotlib_and_sandbox() {
        let app_data = std::env::temp_dir().join(format!(
            "simple-syrup-py-e2e-appdata-{}",
            std::process::id()
        ));
        let ws =
            std::env::temp_dir().join(format!("simple-syrup-py-e2e-ws-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&app_data);
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&app_data).unwrap();

        // Place a simulated provider API key in app_data_dir (sibling of app_data_dir/python/).
        let keys_dir = app_data.join("provider-keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let api_key_file = keys_dir.join("anthropic");
        std::fs::write(&api_key_file, "sk-must-not-be-readable").unwrap();
        let canonical_api_key = std::fs::canonicalize(&api_key_file).unwrap();

        let runtime = resolve_python_runtime(Some(&app_data))
            .expect("managed python runtime should provision and resolve");
        assert!(
            runtime
                .executable
                .starts_with(std::fs::canonicalize(&app_data).unwrap().join("python")),
            "expected managed python inside app_data/python, got {}",
            runtime.executable.display()
        );

        let mut cfg = SandboxConfig::new(runtime.executable, ws.clone());
        cfg.read_only_paths = runtime.read_only_paths;
        let mut worker =
            SandboxedWorker::spawn(cfg).expect("managed sandboxed worker should start");

        let code = format!(
            r#"
import numpy as np
import pandas as pd
import scipy.stats as stats
import matplotlib.pyplot as plt
from PIL import Image

df = pd.DataFrame({{'x': np.linspace(0, 10, 50), 'y': np.linspace(0, 10, 50) * 2.5 + 1.0}})
reg = stats.linregress(df['x'], df['y'])

fig, ax = plt.subplots(figsize=(5, 3))
ax.plot(df['x'], df['y'], label='linear')
ax.set_title('Sandbox Matplotlib Smoke Test')
ax.set_xlabel('x')
ax.set_ylabel('y')
ax.legend()

# Confirm app_data_dir/provider-keys/anthropic is NOT readable even though app_data_dir/python/ is.
api_key_err = None
try:
    with open({api_key:?}, 'r') as f:
        f.read()
except OSError as e:
    api_key_err = type(e).__name__

(round(float(reg.slope), 4), api_key_err)
"#,
            api_key = canonical_api_key.to_string_lossy()
        );

        let outcome = worker
            .run_cell(&code, Duration::from_secs(60))
            .expect("matplotlib cell should run");
        assert_eq!(outcome.error, None, "cell error: {:?}", outcome.error);
        assert_eq!(
            outcome.result.as_deref(),
            Some("(2.5, 'PermissionError')"),
            "unexpected result: {:?}",
            outcome.result
        );
        assert_eq!(
            outcome.images.len(),
            1,
            "expected 1 auto-captured matplotlib figure"
        );
        assert!(outcome.images[0].starts_with("data:image/jpeg;base64,"));
        assert!(
            outcome.images[0].len() > 2000,
            "expected non-trivial rendered JPEG, got {} bytes",
            outcome.images[0].len()
        );

        drop(worker);
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&app_data);
    }
}
