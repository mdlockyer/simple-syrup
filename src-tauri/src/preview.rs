//! Isolated child webview for previewing HTML and PDF files inside the main window,
//! plus a dedicated hidden offscreen capture webview for model self-inspection.
//!
//! Security boundaries:
//! - Served via the custom `syrup-preview` URI scheme exclusively to `"file-preview"` (user slot)
//!   and `"file-preview-capture"` (offscreen model-inspection slot).
//! - Neither webview is `"main"` and neither has Tauri IPC capabilities.
//! - Uses a separate ephemeral/isolated data store from both `"main"` and `"browser-tab-*"`.
//! - Navigation inside both webviews is restricted to `syrup-preview` and `about:blank`.
//! - Relative subresources are canonicalized and strictly jailed inside the active session's
//!   `outputs/` directory.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};

const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(0x22)
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}');
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Size, UriSchemeContext, Webview,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::oneshot;
use url::Url;

use crate::browser::{
    BrowserBounds, BrowserSnapshotResult, MAIN_WEBVIEW_LABEL,
    configure_right_panel_child_autoresize, ensure_main_webview, platform_eval_js,
    platform_take_snapshot, sanitize_zoom,
};
use crate::session_workspace::{
    SessionWorkspaceState, normalize_relative_path, read_file_in_dir,
};

pub const PREVIEW_WEBVIEW_LABEL: &str = "file-preview";
pub const PREVIEW_CAPTURE_WEBVIEW_LABEL: &str = "file-preview-capture";
const PREVIEW_SCHEME: &str = "syrup-preview";
/// Separate isolated data store ID so file previews never share cookies/storage with BrowserPanel.
#[cfg(target_os = "macos")]
const PREVIEW_DATA_STORE_ID: [u8; 16] = *b"syrup-preview-v1";

const HTML_SANDBOX_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: data: blob:; style-src 'self' 'unsafe-inline' https: data: blob:; img-src 'self' * data: blob:; font-src 'self' https: data:; media-src 'self' * data: blob:; connect-src 'self' https: data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none';";
const PREVIEW_CONTEXT_MENU_EVENT: &str = "preview://context-menu";
const PREVIEW_INIT_SCRIPT: &str = "window.addEventListener('contextmenu', function(e) { if (!e.defaultPrevented) { e.preventDefault(); } });";
const PREVIEW_CAPTURE_INIT_SCRIPT: &str = r#"(function(){
  const list = [];
  const push = (kind, msg) => {
    if (list.length >= 20) return;
    const text = String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (text) list.push(kind + ': ' + text);
  };
  window.__syrupPreviewDiagnostics = list;
  window.addEventListener('error', function(e) {
    const loc = e.filename ? ' (' + e.filename.split('/').pop() + ':' + (e.lineno || 0) + ')' : '';
    push('Error', (e.message || 'Uncaught error') + loc);
  });
  window.addEventListener('unhandledrejection', function(e) {
    const reason = e.reason && e.reason.message ? e.reason.message : String(e.reason || 'Unhandled rejection');
    push('UnhandledRejection', reason);
  });
  const origError = console.error;
  console.error = function() {
    try {
      const parts = Array.prototype.slice.call(arguments).map(function(a) {
        if (a instanceof Error) return a.message || String(a);
        if (typeof a === 'object' && a !== null) {
          try { return JSON.stringify(a); } catch (_) { return String(a); }
        }
        return String(a);
      });
      push('console.error', parts.join(' '));
    } catch (_) {}
    if (typeof origError === 'function') {
      return origError.apply(console, arguments);
    }
  };
})();"#;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PreviewContextMenuEvent {
    x: f64,
    y: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCaptureResult {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pixel_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pixel_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll_height: Option<u32>,
    pub console_errors: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapturePageMetrics {
    #[serde(default)]
    scroll_width: Option<u32>,
    #[serde(default)]
    scroll_height: Option<u32>,
    #[serde(default)]
    console_errors: Vec<String>,
}

/// Converts a bottom-left AppKit window point into top-left logical coordinates
/// if and only if the point falls inside the preview webview's logical bounds.
fn preview_point_in_bounds(
    loc_x: f64,
    loc_y: f64,
    content_height: f64,
    bounds: BrowserBounds,
) -> Option<(f64, f64)> {
    if !loc_x.is_finite() || !loc_y.is_finite() || !content_height.is_finite() {
        return None;
    }
    let y = content_height - loc_y;
    if loc_x >= bounds.x
        && loc_x <= bounds.x + bounds.width
        && y >= bounds.y
        && y <= bounds.y + bounds.height
    {
        Some((loc_x, y))
    } else {
        None
    }
}

#[derive(Clone)]
struct PreviewSlot {
    bytes: Vec<u8>,
    mime_type: String,
    session_id: Option<String>,
    entry_path: Option<String>,
    nonce: u64,
}

impl Default for PreviewSlot {
    fn default() -> Self {
        Self {
            bytes: Vec::new(),
            mime_type: "text/html; charset=utf-8".to_string(),
            session_id: None,
            entry_path: None,
            nonce: 0,
        }
    }
}

pub struct PreviewState {
    user_slot: Mutex<PreviewSlot>,
    capture_slot: Mutex<PreviewSlot>,
    nonce: AtomicU64,
    bounds: Mutex<Option<BrowserBounds>>,
    zoom: Mutex<f64>,
    visible: AtomicBool,
    capture_lock: tokio::sync::Mutex<()>,
    capture_load_tx: Mutex<Option<oneshot::Sender<()>>>,
    #[cfg(target_os = "macos")]
    context_menu_monitor_installed: AtomicBool,
}

impl PreviewState {
    #[cfg(test)]
    pub(crate) fn set_content_for_test(&self, bytes: Vec<u8>, mime_type: &str) {
        if let Ok(mut guard) = self.user_slot.lock() {
            guard.bytes = bytes;
            guard.mime_type = mime_type.to_string();
            guard.session_id = None;
            guard.entry_path = None;
            guard.nonce = 1;
        }
    }

    #[cfg(test)]
    pub(crate) fn set_slot_for_test(
        &self,
        is_capture: bool,
        nonce: u64,
        session_id: Option<&str>,
        entry_path: Option<&str>,
        bytes: Vec<u8>,
        mime_type: &str,
    ) {
        let mutex = if is_capture {
            &self.capture_slot
        } else {
            &self.user_slot
        };
        if let Ok(mut guard) = mutex.lock() {
            guard.nonce = nonce;
            guard.session_id = session_id.map(str::to_string);
            guard.entry_path = entry_path.map(str::to_string);
            guard.bytes = bytes;
            guard.mime_type = mime_type.to_string();
        }
    }

    fn notify_capture_loaded(&self) {
        if let Ok(mut guard) = self.capture_load_tx.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }
}

impl Default for PreviewState {
    fn default() -> Self {
        Self {
            user_slot: Mutex::new(PreviewSlot::default()),
            capture_slot: Mutex::new(PreviewSlot::default()),
            nonce: AtomicU64::new(0),
            bounds: Mutex::new(None),
            zoom: Mutex::new(1.0),
            visible: AtomicBool::new(false),
            capture_lock: tokio::sync::Mutex::new(()),
            capture_load_tx: Mutex::new(None),
            #[cfg(target_os = "macos")]
            context_menu_monitor_installed: AtomicBool::new(false),
        }
    }
}

fn encode_rel_path(rel_path: &str) -> String {
    rel_path
        .split('/')
        .map(|seg| utf8_percent_encode(seg, PATH_SEGMENT_ENCODE_SET).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

fn preview_slot_url(prefix: &str, nonce: u64, entry_path: Option<&str>, is_pdf: bool) -> Url {
    let path_part = match entry_path {
        Some(rel) if !rel.is_empty() => format!("{prefix}/{nonce}/{}", encode_rel_path(rel)),
        _ => {
            let ext = if is_pdf { "pdf" } else { "html" };
            format!("{nonce}.{ext}")
        }
    };
    #[cfg(any(target_os = "windows", target_os = "android"))]
    let raw = format!("http://{PREVIEW_SCHEME}.localhost/{path_part}");
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    let raw = format!("{PREVIEW_SCHEME}://localhost/{path_part}");
    Url::parse(&raw).expect("valid preview URL")
}

fn is_allowed_preview_navigation(url: &Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.scheme() == PREVIEW_SCHEME {
        return true;
    }
    #[cfg(any(target_os = "windows", target_os = "android"))]
    if (url.scheme() == "http" || url.scheme() == "https")
        && url.host_str() == Some("syrup-preview.localhost")
    {
        return true;
    }
    false
}

fn text_response(status: u16, body: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(body.as_bytes().to_vec())
        .expect("valid text response")
}

fn bytes_response(bytes: Vec<u8>, mime: &str) -> tauri::http::Response<Vec<u8>> {
    let mut builder = tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store");

    if mime.starts_with("text/html") {
        builder = builder.header("Content-Security-Policy", HTML_SANDBOX_CSP);
    }

    builder.body(bytes).expect("valid preview response")
}

pub(crate) fn render_preview_protocol_response_for_request(
    webview_label: &str,
    request_path: &str,
    state: &PreviewState,
    resolve_outputs_dir: impl Fn(&str) -> Option<std::path::PathBuf>,
) -> tauri::http::Response<Vec<u8>> {
    let (slot, expected_prefix, allow_legacy) = match webview_label {
        PREVIEW_WEBVIEW_LABEL => match state.user_slot.lock() {
            Ok(guard) => (guard.clone(), "view", true),
            Err(_) => return text_response(500, "Preview state unavailable"),
        },
        PREVIEW_CAPTURE_WEBVIEW_LABEL => match state.capture_slot.lock() {
            Ok(guard) => (guard.clone(), "capture", false),
            Err(_) => return text_response(500, "Preview capture state unavailable"),
        },
        _ => return text_response(403, "Forbidden"),
    };

    let trimmed = request_path.trim_start_matches('/');
    let mut segments = trimmed.splitn(3, '/');
    let first = segments.next().unwrap_or("");
    let second = segments.next();
    let third = segments.next();

    if first == expected_prefix
        && let (Some(nonce_str), Some(raw_rel)) = (second, third)
    {
        let Ok(req_nonce) = nonce_str.parse::<u64>() else {
            return text_response(404, "Not Found");
        };
        if req_nonce != slot.nonce {
            return text_response(404, "Not Found");
        }
        let decoded = percent_decode_str(raw_rel).decode_utf8_lossy().into_owned();
        let Ok(rel_path) = normalize_relative_path(&decoded) else {
            return text_response(403, "Forbidden");
        };

        if slot.entry_path.as_deref() == Some(rel_path.as_str()) {
            return bytes_response(slot.bytes, &slot.mime_type);
        }

        let Some(ref session_id) = slot.session_id else {
            return text_response(404, "Not Found");
        };
        let Some(outputs_dir) = resolve_outputs_dir(session_id) else {
            return text_response(404, "Not Found");
        };
        return match read_file_in_dir(&outputs_dir, &rel_path) {
            Ok(Some((bytes, mime))) => bytes_response(bytes, &mime),
            Ok(None) => text_response(404, "Not Found"),
            Err(_) => text_response(403, "Forbidden"),
        };
    }

    if allow_legacy && second.is_none() && !first.is_empty() {
        return bytes_response(slot.bytes, &slot.mime_type);
    }

    text_response(404, "Not Found")
}

#[cfg(test)]
pub(crate) fn render_preview_protocol_response(
    webview_label: &str,
    state: &PreviewState,
) -> tauri::http::Response<Vec<u8>> {
    render_preview_protocol_response_for_request(webview_label, "/1.html", state, |_| None)
}

pub fn handle_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let app = ctx.app_handle();
    let state = app.state::<PreviewState>();
    let workspace = app.state::<SessionWorkspaceState>();
    render_preview_protocol_response_for_request(
        ctx.webview_label(),
        request.uri().path(),
        &state,
        |session_id| workspace.outputs_dir_if_exists(app, session_id),
    )
}

pub fn destroy_capture_window<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window(PREVIEW_CAPTURE_WEBVIEW_LABEL) {
        let _ = win.destroy();
    }
}

fn ensure_preview_webview(
    app: &AppHandle,
    state: &PreviewState,
    url: Url,
    bounds: BrowserBounds,
    visible: bool,
    zoom: f64,
) -> Result<Webview, String> {
    if let Some(existing) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        return Ok(existing);
    }

    let window = app
        .get_window(MAIN_WEBVIEW_LABEL)
        .ok_or_else(|| "Main window not found".to_string())?;
    let sanitized = bounds.sanitized();

    let mut builder = WebviewBuilder::new(PREVIEW_WEBVIEW_LABEL, WebviewUrl::CustomProtocol(url))
        .initialization_script(PREVIEW_INIT_SCRIPT)
        .disable_drag_drop_handler()
        .focused(false);

    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(PREVIEW_DATA_STORE_ID);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(dir) = app.path().app_data_dir() {
            builder = builder.data_directory(dir.join("preview-profile"));
        }
    }

    builder = builder
        .on_navigation(is_allowed_preview_navigation)
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .on_download(|_wv, event| {
            let _ = matches!(event, DownloadEvent::Requested { .. });
            false
        });

    let created = window
        .add_child(
            builder,
            LogicalPosition::new(sanitized.x, sanitized.y),
            LogicalSize::new(sanitized.width, sanitized.height),
        )
        .map_err(|e| format!("Failed to create preview webview: {e}"))?;

    configure_right_panel_child_autoresize(&created);

    let clamped_zoom = sanitize_zoom(zoom);
    if (clamped_zoom - 1.0).abs() > f64::EPSILON {
        let _ = created.set_zoom(clamped_zoom);
    }
    if !visible {
        let _ = created.hide();
    }
    #[cfg(target_os = "macos")]
    install_macos_context_menu_monitor(app, state, &created);
    #[cfg(not(target_os = "macos"))]
    let _ = state;
    Ok(created)
}

fn ensure_capture_window(
    app: &AppHandle,
    url: Url,
    width: f64,
    height: f64,
) -> Result<(WebviewWindow, bool), String> {
    if let Some(existing) = app.get_webview_window(PREVIEW_CAPTURE_WEBVIEW_LABEL) {
        let _ = existing.set_size(Size::Logical(LogicalSize::new(width, height)));
        return Ok((existing, false));
    }

    let app_load = app.clone();
    let mut builder = WebviewWindowBuilder::new(
        app,
        PREVIEW_CAPTURE_WEBVIEW_LABEL,
        WebviewUrl::CustomProtocol(url),
    )
    .visible(false)
    .decorations(false)
    .skip_taskbar(true)
    .focused(false)
    .inner_size(width, height)
    .initialization_script(PREVIEW_CAPTURE_INIT_SCRIPT)
    .disable_drag_drop_handler()
    .on_navigation(is_allowed_preview_navigation)
    .on_new_window(|_url, _features| NewWindowResponse::Deny)
    .on_download(|_wv, event| {
        let _ = matches!(event, DownloadEvent::Requested { .. });
        false
    })
    .on_page_load(move |_wv, payload| {
        if matches!(payload.event(), PageLoadEvent::Finished)
            && payload.url().as_str() != "about:blank"
        {
            app_load.state::<PreviewState>().notify_capture_loaded();
        }
    });

    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(PREVIEW_DATA_STORE_ID);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(dir) = app.path().app_data_dir() {
            builder = builder.data_directory(dir.join("preview-profile"));
        }
    }

    let created = builder
        .build()
        .map_err(|e| format!("Failed to create offscreen preview capture window: {e}"))?;
    Ok((created, true))
}

#[cfg(target_os = "macos")]
fn install_macos_context_menu_monitor(
    app: &AppHandle,
    state: &PreviewState,
    preview_webview: &Webview,
) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSWindow};
    use objc2_foundation::MainThreadMarker;
    use std::ptr::NonNull;

    if state
        .context_menu_monitor_installed
        .swap(true, Ordering::AcqRel)
    {
        return;
    }

    let app_handle = app.clone();
    let _ = preview_webview.with_webview(move |_platform| {
        let block = RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
            let event = unsafe { event_ptr.as_ref() };
            let event_type = event.r#type();
            let is_context_click = event_type == NSEventType::RightMouseDown
                || (event_type == NSEventType::LeftMouseDown
                    && event
                        .modifierFlags()
                        .contains(NSEventModifierFlags::Control));
            if !is_context_click {
                return event_ptr.as_ptr();
            }

            let preview_state = app_handle.state::<PreviewState>();
            if !preview_state.visible.load(Ordering::Relaxed) {
                return event_ptr.as_ptr();
            }
            let Some(bounds) = preview_state.bounds.lock().ok().and_then(|guard| *guard) else {
                return event_ptr.as_ptr();
            };
            let Some(main_window) = app_handle.get_window(MAIN_WEBVIEW_LABEL) else {
                return event_ptr.as_ptr();
            };
            let Ok(main_ns_window_ptr) = main_window.ns_window() else {
                return event_ptr.as_ptr();
            };
            let Some(mtm) = MainThreadMarker::new() else {
                return event_ptr.as_ptr();
            };
            let Some(event_window) = event.window(mtm) else {
                return event_ptr.as_ptr();
            };
            let event_ns_window_ptr: *const NSWindow = &*event_window;
            if !std::ptr::eq(event_ns_window_ptr.cast(), main_ns_window_ptr) {
                return event_ptr.as_ptr();
            }
            let Some(content_view) = event_window.contentView() else {
                return event_ptr.as_ptr();
            };
            let loc = event.locationInWindow();
            let content_height = content_view.frame().size.height;
            let Some((x, y)) = preview_point_in_bounds(loc.x, loc.y, content_height, bounds) else {
                return event_ptr.as_ptr();
            };

            let _ = app_handle.emit_to(
                MAIN_WEBVIEW_LABEL,
                PREVIEW_CONTEXT_MENU_EVENT,
                PreviewContextMenuEvent { x, y },
            );
            std::ptr::null_mut()
        });

        let mask = NSEventMask::RightMouseDown | NSEventMask::LeftMouseDown;
        let monitor =
            unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
        // Keep the single process-scoped monitor token retained for the lifetime of the app.
        std::mem::forget(monitor);
    });
}

fn decode_header(request: &Request<'_>, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| percent_decode_str(value).decode_utf8_lossy().into_owned())
        .filter(|value| !value.is_empty())
}

#[tauri::command]
pub async fn preview_set_content(
    app: AppHandle,
    webview: Webview,
    state: tauri::State<'_, PreviewState>,
    request: Request<'_>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("preview_set_content expects raw bytes".into());
    };
    let raw_mime = request
        .headers()
        .get("x-mime-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("text/html");
    let is_pdf = raw_mime.eq_ignore_ascii_case("application/pdf");
    let mime = if is_pdf {
        "application/pdf".to_string()
    } else if raw_mime.to_ascii_lowercase().starts_with("text/html") {
        "text/html; charset=utf-8".to_string()
    } else {
        return Err(format!("Unsupported preview webview MIME type: {raw_mime}"));
    };
    let session_id = decode_header(&request, "x-session-id");
    let entry_path = decode_header(&request, "x-entry-path")
        .and_then(|raw| normalize_relative_path(&raw).ok());

    let nonce = state.nonce.fetch_add(1, Ordering::Relaxed) + 1;
    let url = preview_slot_url("view", nonce, entry_path.as_deref(), is_pdf);

    {
        let mut slot = state
            .user_slot
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        slot.bytes = bytes.clone();
        slot.mime_type = mime;
        slot.session_id = session_id;
        slot.entry_path = entry_path;
        slot.nonce = nonce;
    }

    let bounds = state
        .bounds
        .lock()
        .map_err(|_| "Preview state lock poisoned".to_string())?
        .unwrap_or(BrowserBounds {
            x: 640.0,
            y: 96.0,
            width: 540.0,
            height: 700.0,
        });
    let visible = state.visible.load(Ordering::Relaxed);
    let zoom = *state
        .zoom
        .lock()
        .map_err(|_| "Preview state lock poisoned".to_string())?;

    if let Some(existing) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        existing
            .navigate(url)
            .map_err(|e| format!("Failed to load preview content: {e}"))?;
        let _ = existing.set_bounds(bounds.to_rect());
        let _ = existing.set_zoom(sanitize_zoom(zoom));
        if visible {
            let _ = existing.show();
        } else {
            let _ = existing.hide();
        }
    } else {
        ensure_preview_webview(&app, &state, url, bounds, visible, zoom)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_set_bounds(
    app: AppHandle,
    webview: Webview,
    state: tauri::State<'_, PreviewState>,
    bounds: BrowserBounds,
    zoom: Option<f64>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let sanitized = bounds.sanitized();
    {
        let mut b = state
            .bounds
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        *b = Some(sanitized);
    }
    if let Some(next_zoom) = zoom {
        let mut z = state
            .zoom
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        *z = sanitize_zoom(next_zoom);
    }
    if let Some(wv) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        if let Some(next_zoom) = zoom {
            let _ = wv.set_zoom(sanitize_zoom(next_zoom));
        }
        wv.set_bounds(sanitized.to_rect())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_set_visible(
    app: AppHandle,
    webview: Webview,
    state: tauri::State<'_, PreviewState>,
    visible: bool,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    state.visible.store(visible, Ordering::Relaxed);
    if let Some(wv) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        if visible {
            if let Ok(guard) = state.bounds.lock()
                && let Some(b) = *guard
            {
                let _ = wv.set_bounds(b.to_rect());
            }
            if let Ok(z) = state.zoom.lock() {
                let _ = wv.set_zoom(sanitize_zoom(*z));
            }
            wv.show().map_err(|e| e.to_string())?;
        } else {
            wv.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_reload(
    app: AppHandle,
    webview: Webview,
    state: tauri::State<'_, PreviewState>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    let nonce = state.nonce.fetch_add(1, Ordering::Relaxed) + 1;
    let url = {
        let mut slot = state
            .user_slot
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        slot.nonce = nonce;
        let is_pdf = slot.mime_type.starts_with("application/pdf");
        preview_slot_url("view", nonce, slot.entry_path.as_deref(), is_pdf)
    };
    if let Some(wv) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        wv.navigate(url)
            .map_err(|e| format!("Failed to reload preview: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_take_snapshot(
    app: AppHandle,
    webview: Webview,
    max_width: Option<f64>,
) -> Result<BrowserSnapshotResult, String> {
    ensure_main_webview(&webview)?;
    let wv = app
        .get_webview(PREVIEW_WEBVIEW_LABEL)
        .ok_or_else(|| "Preview webview is not created".to_string())?;
    platform_take_snapshot(&wv, max_width.unwrap_or(1280.0)).await
}

fn is_raster_image_mime(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or(mime).trim().to_ascii_lowercase();
    matches!(
        base.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/bmp"
    )
}

#[cfg(target_os = "macos")]
fn encode_raster_image_for_capture(
    bytes: &[u8],
    max_width: f64,
) -> Result<PreviewCaptureResult, String> {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation, NSGraphicsContext,
        NSImage, NSImageCompressionFactor,
    };
    use objc2_foundation::{NSData, NSDictionary, NSNumber, NSPoint, NSRect, NSSize};

    autoreleasepool(|_| {
        let data = NSData::with_bytes(bytes);
        let Some(image) = NSImage::initWithData(objc2::AnyThread::alloc(), &data) else {
            return Err("Failed to decode raster image".into());
        };
        let orig_size = image.size();
        if orig_size.width <= 0.0 || orig_size.height <= 0.0 {
            return Err("Image has zero dimensions".into());
        }
        let scale = if max_width > 0.0 && orig_size.width > max_width {
            max_width / orig_size.width
        } else {
            1.0
        };
        let target_w = (orig_size.width * scale).max(1.0).round();
        let target_h = (orig_size.height * scale).max(1.0).round();

        let rendered = if (scale - 1.0).abs() > f64::EPSILON {
            let resized = NSImage::initWithSize(
                objc2::AnyThread::alloc(),
                NSSize::new(target_w, target_h),
            );
            #[allow(deprecated)]
            {
                resized.lockFocus();
                let _ = NSGraphicsContext::currentContext();
                image.drawInRect_fromRect_operation_fraction(
                    NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(target_w, target_h)),
                    NSRect::new(NSPoint::new(0.0, 0.0), orig_size),
                    NSCompositingOperation::Copy,
                    1.0,
                );
                resized.unlockFocus();
            }
            resized
        } else {
            image
        };

        let Some(tiff) = rendered.TIFFRepresentation() else {
            return Err("Failed to encode image TIFF representation".into());
        };
        let Some(bitmap) = NSBitmapImageRep::imageRepWithData(&tiff) else {
            return Err("Failed to build NSBitmapImageRep from image".into());
        };
        let pixel_w = bitmap.pixelsWide();
        let pixel_h = bitmap.pixelsHigh();
        let jpeg_data = unsafe {
            let quality = NSNumber::numberWithDouble(0.82);
            let quality_obj: &objc2::runtime::AnyObject =
                &*(quality.as_ref() as *const NSNumber as *const objc2::runtime::AnyObject);
            let props = NSDictionary::from_slices(&[NSImageCompressionFactor], &[quality_obj]);
            bitmap.representationUsingType_properties(NSBitmapImageFileType::JPEG, &props)
        };
        let Some(jpeg_data) = jpeg_data else {
            return Err("Failed to encode raster image as JPEG".into());
        };
        let encoded = BASE64.encode(jpeg_data.to_vec());
        let nat_w = orig_size.width.max(1.0).round() as u32;
        let nat_h = orig_size.height.max(1.0).round() as u32;
        Ok(PreviewCaptureResult {
            data_url: format!("data:image/jpeg;base64,{encoded}"),
            width: nat_w,
            height: nat_h,
            pixel_width: (pixel_w > 0).then_some(pixel_w as u32),
            pixel_height: (pixel_h > 0).then_some(pixel_h as u32),
            scroll_width: Some(nat_w),
            scroll_height: Some(nat_h),
            console_errors: Vec::new(),
        })
    })
}

#[cfg(not(target_os = "macos"))]
fn encode_raster_image_for_capture(
    bytes: &[u8],
    _max_width: f64,
) -> Result<PreviewCaptureResult, String> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("Raster image exceeds 8 MB inline capture limit on this platform".into());
    }
    let encoded = BASE64.encode(bytes);
    Ok(PreviewCaptureResult {
        data_url: format!("data:image/png;base64,{encoded}"),
        width: 0,
        height: 0,
        pixel_width: None,
        pixel_height: None,
        scroll_width: None,
        scroll_height: None,
        console_errors: Vec::new(),
    })
}

fn wrap_svg_in_html(svg_bytes: &[u8]) -> Vec<u8> {
    let encoded = BASE64.encode(svg_bytes);
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><style>\
         html,body{{margin:0;padding:0;width:100%;height:100%;background:#ffffff;\
         display:flex;align-items:center;justify-content:center;overflow:hidden;}}\
         img{{display:block;max-width:100vw;max-height:100vh;width:auto;height:auto;}}\
         </style></head><body><img id=\"__syrup_svg\" src=\"data:image/svg+xml;base64,{encoded}\" alt=\"\"></body></html>"
    )
    .into_bytes()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn preview_capture(
    app: AppHandle,
    webview: Webview,
    state: tauri::State<'_, PreviewState>,
    workspace: tauri::State<'_, SessionWorkspaceState>,
    session_id: String,
    entry_path: String,
    bytes_base64: Option<String>,
    mime_type: String,
    width: Option<f64>,
    height: Option<f64>,
    scroll_y: Option<f64>,
    wait_ms: Option<u64>,
    max_width: Option<f64>,
) -> Result<PreviewCaptureResult, String> {
    ensure_main_webview(&webview)?;
    let normalized_path = normalize_relative_path(&entry_path)?;
    let raw_bytes = match bytes_base64 {
        Some(b64) if !b64.is_empty() => BASE64
            .decode(b64.as_bytes())
            .map_err(|e| format!("Invalid preview_capture bytes_base64: {e}"))?,
        _ => workspace
            .read_output_bytes(&app, &session_id, &normalized_path)?
            .map(|(b, _)| b)
            .ok_or_else(|| format!("Workspace file '{normalized_path}' not found in outputs/"))?,
    };

    let target_max_width = max_width.unwrap_or(1280.0).clamp(256.0, 1920.0);
    let base_mime = mime_type
        .split(';')
        .next()
        .unwrap_or(&mime_type)
        .trim()
        .to_ascii_lowercase();

    if is_raster_image_mime(&base_mime) {
        return tauri::async_runtime::spawn_blocking(move || {
            encode_raster_image_for_capture(&raw_bytes, target_max_width)
        })
        .await
        .map_err(|e| format!("preview_capture raster task panicked: {e}"))?;
    }

    let is_svg = base_mime == "image/svg+xml";
    let is_pdf = base_mime == "application/pdf";
    let is_html = base_mime == "text/html";
    if !is_svg && !is_pdf && !is_html {
        return Err(format!(
            "Unsupported MIME type for preview_capture: {mime_type}"
        ));
    }

    let view_w = width.unwrap_or(1280.0).clamp(320.0, 1920.0);
    let view_h = height.unwrap_or(800.0).clamp(240.0, 1600.0);
    let target_scroll_y = scroll_y.unwrap_or(0.0).max(0.0);
    let settle_ms = wait_ms.unwrap_or(150).min(2000);

    let (slot_bytes, slot_mime) = if is_svg {
        (wrap_svg_in_html(&raw_bytes), "text/html; charset=utf-8".to_string())
    } else if is_pdf {
        (raw_bytes, "application/pdf".to_string())
    } else {
        (raw_bytes, "text/html; charset=utf-8".to_string())
    };

    let _guard = state.capture_lock.lock().await;
    let nonce = state.nonce.fetch_add(1, Ordering::Relaxed) + 1;
    let url = preview_slot_url("capture", nonce, Some(&normalized_path), is_pdf);

    let (tx, rx) = oneshot::channel::<()>();
    {
        let mut slot = state
            .capture_slot
            .lock()
            .map_err(|_| "Preview capture slot lock poisoned".to_string())?;
        slot.bytes = slot_bytes;
        slot.mime_type = slot_mime;
        slot.session_id = Some(session_id);
        slot.entry_path = Some(normalized_path);
        slot.nonce = nonce;
    }
    {
        let mut load_guard = state
            .capture_load_tx
            .lock()
            .map_err(|_| "Preview capture notifier lock poisoned".to_string())?;
        *load_guard = Some(tx);
    }

    let (win, created) = ensure_capture_window(&app, url.clone(), view_w, view_h)?;
    if !created {
        win.navigate(url)
            .map_err(|e| format!("Failed to navigate offscreen preview capture: {e}"))?;
    }

    let _ = tokio::time::timeout(Duration::from_secs(8), rx).await;

    let capture_wv = app
        .get_webview(PREVIEW_CAPTURE_WEBVIEW_LABEL)
        .ok_or_else(|| "Offscreen preview capture webview not found".to_string())?;

    let metrics = if is_html || is_svg {
        let script = format!(
            r#"
            const nextTick = () => Promise.race([
              new Promise((r) => requestAnimationFrame(() => r())),
              new Promise((r) => setTimeout(r, 50))
            ]);
            await nextTick();
            if (document.fonts && document.fonts.ready) {{
              await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
            }}
            const svgImg = document.getElementById('__syrup_svg');
            if (svgImg && !svgImg.complete) {{
              await Promise.race([
                new Promise((r) => {{ svgImg.addEventListener('load', r, {{ once: true }}); svgImg.addEventListener('error', r, {{ once: true }}); }}),
                new Promise((r) => setTimeout(r, 1500))
              ]);
            }}
            if ({target_scroll_y} > 0) {{
              window.scrollTo(0, {target_scroll_y});
            }}
            if ({settle_ms} > 0) {{
              await new Promise((r) => setTimeout(r, {settle_ms}));
            }}
            await nextTick();
            const de = document.documentElement;
            const body = document.body;
            const scrollWidth = Math.max(de ? de.scrollWidth : 0, body ? body.scrollWidth : 0, window.innerWidth || 0);
            const scrollHeight = Math.max(de ? de.scrollHeight : 0, body ? body.scrollHeight : 0, window.innerHeight || 0);
            return JSON.stringify({{
              scrollWidth: Math.round(scrollWidth),
              scrollHeight: Math.round(scrollHeight),
              consoleErrors: Array.isArray(window.__syrupPreviewDiagnostics) ? window.__syrupPreviewDiagnostics : []
            }});
            "#
        );
        match platform_eval_js(&capture_wv, script, false, Duration::from_secs(5)).await {
            Ok(raw) => serde_json::from_str::<CapturePageMetrics>(&raw).ok(),
            Err(err) => {
                log::warn!("preview_capture metrics eval failed: {err}");
                None
            }
        }
    } else {
        if settle_ms > 0 {
            tokio::time::sleep(Duration::from_millis(settle_ms.max(250))).await;
        }
        None
    };

    let snapshot = platform_take_snapshot(&capture_wv, target_max_width).await;

    // Reset capture webview to about:blank so any timers/animations stop immediately.
    if let Ok(blank) = Url::parse("about:blank") {
        let _ = win.navigate(blank);
    }

    let snap = snapshot?;
    Ok(PreviewCaptureResult {
        data_url: snap.data_url,
        width: snap.width,
        height: snap.height,
        pixel_width: snap.pixel_width,
        pixel_height: snap.pixel_height,
        scroll_width: metrics.as_ref().and_then(|m| m.scroll_width),
        scroll_height: metrics.as_ref().and_then(|m| m.scroll_height),
        console_errors: metrics.map(|m| m.console_errors).unwrap_or_default(),
    })
}

#[tauri::command]
pub async fn preview_open_devtools(app: AppHandle, webview: Webview) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    #[cfg(debug_assertions)]
    {
        let wv = app
            .get_webview(PREVIEW_WEBVIEW_LABEL)
            .ok_or_else(|| "Preview webview is not created".to_string())?;
        wv.open_devtools();
        Ok(())
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = app;
        Err("DevTools is only available in debug builds.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_workspace::{ensure_outputs_dir_in, write_file_in_dir};

    #[test]
    fn restricts_preview_navigation_to_isolated_scheme_and_blank() {
        assert!(is_allowed_preview_navigation(
            &Url::parse("syrup-preview://localhost/view/1/dashboard.html").unwrap()
        ));
        assert!(is_allowed_preview_navigation(
            &Url::parse("syrup-preview://localhost/capture/2/chart.svg").unwrap()
        ));
        assert!(is_allowed_preview_navigation(
            &Url::parse("about:blank").unwrap()
        ));
        assert!(!is_allowed_preview_navigation(
            &Url::parse("https://example.com").unwrap()
        ));
        assert!(!is_allowed_preview_navigation(
            &Url::parse("http://127.0.0.1:8090").unwrap()
        ));
        assert!(!is_allowed_preview_navigation(
            &Url::parse("file:///etc/passwd").unwrap()
        ));
        assert!(!is_allowed_preview_navigation(
            &Url::parse("tauri://localhost").unwrap()
        ));
        assert!(!is_allowed_preview_navigation(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }

    #[test]
    fn formats_platform_preview_urls_with_slot_and_encoded_paths() {
        let html_url = preview_slot_url("view", 7, Some("reports/Q4 Summary.html"), false);
        let pdf_url = preview_slot_url("view", 9, None, true);
        let cap_url = preview_slot_url("capture", 11, Some("index.html"), false);
        assert!(is_allowed_preview_navigation(&html_url));
        assert!(is_allowed_preview_navigation(&pdf_url));
        assert!(is_allowed_preview_navigation(&cap_url));
        assert!(html_url.as_str().contains("/view/7/reports/Q4%20Summary.html"));
        assert!(pdf_url.as_str().ends_with("/9.pdf"));
        assert!(cap_url.as_str().ends_with("/capture/11/index.html"));
    }

    #[test]
    fn serves_entry_and_relative_outputs_assets_with_slot_isolation() {
        let tmp_root = std::env::temp_dir().join(format!(
            "syrup-preview-proto-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_root);
        let outputs = ensure_outputs_dir_in(&tmp_root, "chat-1").unwrap();
        write_file_in_dir(&outputs, "reports/chart.png", b"PNG_BYTES", 1).unwrap();
        write_file_in_dir(&outputs, "styles.css", b"body{color:red}", 2).unwrap();

        let state = PreviewState::default();
        state.set_slot_for_test(
            false,
            42,
            Some("chat-1"),
            Some("reports/dashboard.html"),
            b"<html><img src='chart.png'></html>".to_vec(),
            "text/html; charset=utf-8",
        );
        state.set_slot_for_test(
            true,
            99,
            Some("chat-1"),
            Some("draft.html"),
            b"<html>Draft</html>".to_vec(),
            "text/html; charset=utf-8",
        );

        let resolver = |sid: &str| (sid == "chat-1").then(|| outputs.clone());

        // User webview gets entry HTML with 'self' CSP.
        let entry_resp = render_preview_protocol_response_for_request(
            PREVIEW_WEBVIEW_LABEL,
            "/view/42/reports/dashboard.html",
            &state,
            resolver,
        );
        assert_eq!(entry_resp.status(), 200);
        assert_eq!(entry_resp.body(), b"<html><img src='chart.png'></html>");
        let csp = entry_resp
            .headers()
            .get("Content-Security-Policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(csp.contains("script-src 'self'"));
        assert!(csp.contains("img-src 'self'"));

        // User webview resolves relative PNG and CSS from outputs/.
        let img_resp = render_preview_protocol_response_for_request(
            PREVIEW_WEBVIEW_LABEL,
            "/view/42/reports/chart.png",
            &state,
            resolver,
        );
        assert_eq!(img_resp.status(), 200);
        assert_eq!(img_resp.body(), b"PNG_BYTES");
        assert_eq!(img_resp.headers().get("Content-Type").unwrap(), "image/png");

        let css_resp = render_preview_protocol_response_for_request(
            PREVIEW_WEBVIEW_LABEL,
            "/view/42/styles.css",
            &state,
            resolver,
        );
        assert_eq!(css_resp.status(), 200);
        assert_eq!(css_resp.body(), b"body{color:red}");

        // Cross-webview access & stale nonces are blocked.
        let cross_resp = render_preview_protocol_response_for_request(
            PREVIEW_WEBVIEW_LABEL,
            "/capture/99/draft.html",
            &state,
            resolver,
        );
        assert_eq!(cross_resp.status(), 404);

        let main_resp = render_preview_protocol_response_for_request(
            MAIN_WEBVIEW_LABEL,
            "/view/42/reports/dashboard.html",
            &state,
            resolver,
        );
        assert_eq!(main_resp.status(), 403);

        // Capture webview reads its own slot and outputs/.
        let cap_resp = render_preview_protocol_response_for_request(
            PREVIEW_CAPTURE_WEBVIEW_LABEL,
            "/capture/99/draft.html",
            &state,
            resolver,
        );
        assert_eq!(cap_resp.status(), 200);
        assert_eq!(cap_resp.body(), b"<html>Draft</html>");

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn maps_appkit_window_points_inside_preview_bounds_only() {
        let bounds = BrowserBounds {
            x: 600.0,
            y: 80.0,
            width: 500.0,
            height: 700.0,
        };
        assert_eq!(
            preview_point_in_bounds(750.0, 700.0, 900.0, bounds),
            Some((750.0, 200.0))
        );
        assert_eq!(preview_point_in_bounds(200.0, 700.0, 900.0, bounds), None);
        assert_eq!(preview_point_in_bounds(750.0, 860.0, 900.0, bounds), None);
        assert_eq!(
            preview_point_in_bounds(f64::NAN, 700.0, 900.0, bounds),
            None
        );
    }
}
