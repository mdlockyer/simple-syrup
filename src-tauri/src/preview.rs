//! Isolated child webview for previewing HTML and PDF files inside the main window.
//!
//! Security boundaries:
//! - Served via the custom `syrup-preview` URI scheme exclusively to `"file-preview"`.
//! - `"file-preview"` is NOT `"main"` and has no Tauri IPC capabilities.
//! - Uses a separate ephemeral/isolated data store from both `"main"` and `"browser-tab-*"`.
//! - Navigation inside `"file-preview"` is restricted to `syrup-preview` and `about:blank`.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::webview::{DownloadEvent, NewWindowResponse, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, UriSchemeContext, Webview,
    WebviewUrl,
};
use url::Url;

use crate::browser::{
    BrowserBounds, BrowserSnapshotResult, MAIN_WEBVIEW_LABEL,
    configure_right_panel_child_autoresize, ensure_main_webview, platform_take_snapshot,
    sanitize_zoom,
};

pub const PREVIEW_WEBVIEW_LABEL: &str = "file-preview";
const PREVIEW_SCHEME: &str = "syrup-preview";
/// Separate isolated data store ID so file previews never share cookies/storage with BrowserPanel.
#[cfg(target_os = "macos")]
const PREVIEW_DATA_STORE_ID: [u8; 16] = *b"syrup-preview-v1";

const HTML_SANDBOX_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: data: blob:; style-src 'unsafe-inline' https: data: blob:; img-src * data: blob:; font-src https: data:; media-src * data: blob:; connect-src https: data: blob:; worker-src blob:; frame-src 'none'; object-src 'none';";
const PREVIEW_CONTEXT_MENU_EVENT: &str = "preview://context-menu";
const PREVIEW_INIT_SCRIPT: &str = "window.addEventListener('contextmenu', function(e) { if (!e.defaultPrevented) { e.preventDefault(); } });";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PreviewContextMenuEvent {
    x: f64,
    y: f64,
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

pub struct PreviewState {
    bytes: Mutex<Vec<u8>>,
    mime_type: Mutex<String>,
    nonce: AtomicU64,
    bounds: Mutex<Option<BrowserBounds>>,
    zoom: Mutex<f64>,
    visible: AtomicBool,
    #[cfg(target_os = "macos")]
    context_menu_monitor_installed: AtomicBool,
}

impl PreviewState {
    #[cfg(test)]
    pub(crate) fn set_content_for_test(&self, bytes: Vec<u8>, mime_type: &str) {
        if let Ok(mut guard) = self.bytes.lock() {
            *guard = bytes;
        }
        if let Ok(mut guard) = self.mime_type.lock() {
            *guard = mime_type.to_string();
        }
    }
}

impl Default for PreviewState {
    fn default() -> Self {
        Self {
            bytes: Mutex::new(Vec::new()),
            mime_type: Mutex::new("text/html; charset=utf-8".to_string()),
            nonce: AtomicU64::new(0),
            bounds: Mutex::new(None),
            zoom: Mutex::new(1.0),
            visible: AtomicBool::new(false),
            #[cfg(target_os = "macos")]
            context_menu_monitor_installed: AtomicBool::new(false),
        }
    }
}

fn preview_url(nonce: u64, is_pdf: bool) -> Url {
    let ext = if is_pdf { "pdf" } else { "html" };
    #[cfg(any(target_os = "windows", target_os = "android"))]
    let raw = format!("http://{PREVIEW_SCHEME}.localhost/{nonce}.{ext}");
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    let raw = format!("{PREVIEW_SCHEME}://localhost/{nonce}.{ext}");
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

pub(crate) fn render_preview_protocol_response(
    webview_label: &str,
    state: &PreviewState,
) -> tauri::http::Response<Vec<u8>> {
    if webview_label != PREVIEW_WEBVIEW_LABEL {
        return tauri::http::Response::builder()
            .status(403)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(b"Forbidden".to_vec())
            .expect("valid forbidden response");
    }

    let bytes = state
        .bytes
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let mime = state
        .mime_type
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| "text/html; charset=utf-8".to_string());

    let mut builder = tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime.as_str())
        .header("Cache-Control", "no-store");

    if mime.starts_with("text/html") {
        builder = builder.header("Content-Security-Policy", HTML_SANDBOX_CSP);
    }

    builder.body(bytes).expect("valid preview response")
}

pub fn handle_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    _request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let state = ctx.app_handle().state::<PreviewState>();
    render_preview_protocol_response(ctx.webview_label(), &state)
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

    {
        let mut content = state
            .bytes
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        *content = bytes.clone();
    }
    {
        let mut mime_guard = state
            .mime_type
            .lock()
            .map_err(|_| "Preview state lock poisoned".to_string())?;
        *mime_guard = mime;
    }

    let nonce = state.nonce.fetch_add(1, Ordering::Relaxed) + 1;
    let url = preview_url(nonce, is_pdf);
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
    let is_pdf = state
        .mime_type
        .lock()
        .map(|m| m.starts_with("application/pdf"))
        .unwrap_or(false);
    let nonce = state.nonce.fetch_add(1, Ordering::Relaxed) + 1;
    let url = preview_url(nonce, is_pdf);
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

    #[test]
    fn restricts_preview_navigation_to_isolated_scheme_and_blank() {
        assert!(is_allowed_preview_navigation(
            &Url::parse("syrup-preview://localhost/1.html").unwrap()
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
    fn formats_platform_preview_urls() {
        let html_url = preview_url(7, false);
        let pdf_url = preview_url(9, true);
        assert!(is_allowed_preview_navigation(&html_url));
        assert!(is_allowed_preview_navigation(&pdf_url));
        assert!(html_url.as_str().ends_with("/7.html"));
        assert!(pdf_url.as_str().ends_with("/9.pdf"));
    }

    #[test]
    fn maps_appkit_window_points_inside_preview_bounds_only() {
        let bounds = BrowserBounds {
            x: 600.0,
            y: 80.0,
            width: 500.0,
            height: 700.0,
        };
        // Window height 900 -> AppKit y = 700 maps to top-left y = 200 (inside [80, 780]).
        assert_eq!(
            preview_point_in_bounds(750.0, 700.0, 900.0, bounds),
            Some((750.0, 200.0))
        );
        // Click in the left/chat area must NOT be intercepted.
        assert_eq!(preview_point_in_bounds(200.0, 700.0, 900.0, bounds), None);
        // Click in the preview header above bounds.y must NOT be intercepted.
        assert_eq!(preview_point_in_bounds(750.0, 860.0, 900.0, bounds), None);
        // Non-finite coordinates are ignored.
        assert_eq!(
            preview_point_in_bounds(f64::NAN, 700.0, 900.0, bounds),
            None
        );
    }
}
