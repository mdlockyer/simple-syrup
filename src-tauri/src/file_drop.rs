//! Native desktop drag-and-drop bridge and macOS Quick Look thumbnails.
//!
//! Tauri intercepts OS file drops whenever `dragDropEnabled` is on (needed for host working-folder
//! drops), which prevents macOS WKWebView from receiving standard DOM drag events. This module
//! forwards `Enter`, `Leave`, and `Drop` events with fast `fs::metadata` summaries to the main
//! webview, allowlists only OS-dropped paths for reading/thumbnailing, and generates native Quick
//! Look thumbnails on macOS.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{Emitter, Manager};

pub const FILE_DRAG_EVENT: &str = "app://file-drag";

/// Maximum size of a single dropped file read into the webview (matches `MAX_SIZE_MB = 64` in TS).
pub const MAX_DROPPED_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// Bounded capacity of recently dropped paths kept readable after drop.
const MAX_DROPPED_ALLOWLIST: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraggedPathEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileDragEvent {
    Enter { entries: Vec<DraggedPathEntry> },
    Leave,
    Drop { entries: Vec<DraggedPathEntry> },
}

#[derive(Default)]
struct Allowlist {
    active_drag: Vec<PathBuf>,
    dropped: VecDeque<PathBuf>,
}

/// Managed allowlist ensuring the webview can only read or thumbnail paths delivered by an OS drag.
#[derive(Default)]
pub struct FileDropState {
    inner: Mutex<Allowlist>,
}

fn normalize_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

impl FileDropState {
    pub fn record_enter(&self, paths: &[PathBuf]) {
        let normalized: Vec<PathBuf> = paths.iter().map(|p| normalize_path(p)).collect();
        if let Ok(mut guard) = self.inner.lock() {
            guard.active_drag = normalized;
        }
    }

    /// Clears the active drag set and reports whether a drag was active.
    pub fn record_leave(&self) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            let had_active = !guard.active_drag.is_empty();
            guard.active_drag.clear();
            had_active
        } else {
            false
        }
    }

    pub fn record_drop(&self, paths: &[PathBuf]) {
        let normalized: Vec<PathBuf> = paths.iter().map(|p| normalize_path(p)).collect();
        if let Ok(mut guard) = self.inner.lock() {
            guard.active_drag.clear();
            for path in normalized {
                if !guard.dropped.iter().any(|existing| existing == &path) {
                    if guard.dropped.len() >= MAX_DROPPED_ALLOWLIST {
                        guard.dropped.pop_front();
                    }
                    guard.dropped.push_back(path);
                }
            }
        }
    }

    pub fn has_active_drag(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| !guard.active_drag.is_empty())
            .unwrap_or(false)
    }

    pub fn is_allowed_for_thumbnail(&self, path: &Path) -> bool {
        let normalized = normalize_path(path);
        self.inner
            .lock()
            .map(|guard| {
                guard.active_drag.iter().any(|p| p == &normalized)
                    || guard.dropped.iter().any(|p| p == &normalized)
            })
            .unwrap_or(false)
    }

    pub fn is_allowed_for_read(&self, path: &Path) -> bool {
        let normalized = normalize_path(path);
        self.inner
            .lock()
            .map(|guard| guard.dropped.iter().any(|p| p == &normalized))
            .unwrap_or(false)
    }
}

pub fn inspect_paths(paths: &[PathBuf]) -> Vec<DraggedPathEntry> {
    paths
        .iter()
        .map(|raw| {
            let canonical = normalize_path(raw);
            let meta = std::fs::metadata(&canonical).ok();
            let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
            let size = if is_dir {
                0
            } else {
                meta.as_ref().map_or(0, |m| m.len())
            };
            let name = raw
                .file_name()
                .or_else(|| canonical.file_name())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| canonical.to_string_lossy().into_owned());
            DraggedPathEntry {
                path: canonical.to_string_lossy().into_owned(),
                name,
                size,
                is_dir,
            }
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn set_macos_drag_copy_cursor(active: bool) {
    if objc2_foundation::MainThreadMarker::new().is_none() {
        return;
    }
    if active {
        objc2_app_kit::NSCursor::dragCopyCursor().set();
    } else {
        objc2_app_kit::NSCursor::arrowCursor().set();
    }
}

#[cfg(not(target_os = "macos"))]
fn set_macos_drag_copy_cursor(_active: bool) {}

fn handle_drag_drop_for_label(app: &tauri::AppHandle, label: &str, event: &tauri::DragDropEvent) {
    if label != crate::MAIN_WEBVIEW_LABEL {
        return;
    }
    let state = app.state::<FileDropState>();
    match event {
        tauri::DragDropEvent::Enter { paths, .. } => {
            if paths.is_empty() {
                return;
            }
            state.record_enter(paths);
            set_macos_drag_copy_cursor(true);
            let entries = inspect_paths(paths);
            let _ = app.emit_to(
                crate::MAIN_WEBVIEW_LABEL,
                FILE_DRAG_EVENT,
                FileDragEvent::Enter { entries },
            );
        }
        tauri::DragDropEvent::Over { .. } => {
            if state.has_active_drag() {
                set_macos_drag_copy_cursor(true);
            }
        }
        tauri::DragDropEvent::Leave => {
            if state.record_leave() {
                set_macos_drag_copy_cursor(false);
                let _ = app.emit_to(
                    crate::MAIN_WEBVIEW_LABEL,
                    FILE_DRAG_EVENT,
                    FileDragEvent::Leave,
                );
            }
        }
        tauri::DragDropEvent::Drop { paths, .. } => {
            set_macos_drag_copy_cursor(false);
            if paths.is_empty() {
                state.record_leave();
                return;
            }
            state.record_drop(paths);
            let entries = inspect_paths(paths);
            let _ = app.emit_to(
                crate::MAIN_WEBVIEW_LABEL,
                FILE_DRAG_EVENT,
                FileDragEvent::Drop { entries },
            );
        }
        _ => {}
    }
}

pub fn handle_drag_drop_event(window: &tauri::Window, event: &tauri::DragDropEvent) {
    handle_drag_drop_for_label(window.app_handle(), window.label(), event);
}

pub fn handle_webview_drag_drop_event(webview: &tauri::Webview, event: &tauri::DragDropEvent) {
    handle_drag_drop_for_label(webview.app_handle(), webview.label(), event);
}

/// Reads the raw bytes of a file that was dropped onto the main window.
#[tauri::command]
pub async fn read_dropped_file(
    state: tauri::State<'_, FileDropState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let raw = PathBuf::from(&path);
    if !state.is_allowed_for_read(&raw) {
        return Err("File path was not dropped onto this window".into());
    }
    let canonical = normalize_path(&raw);
    let meta = tokio::fs::metadata(&canonical)
        .await
        .map_err(|err| format!("Failed to inspect dropped file: {err}"))?;
    if !meta.is_file() {
        return Err("Dropped path is not a regular file".into());
    }
    if meta.len() > MAX_DROPPED_FILE_BYTES {
        return Err("Dropped file exceeds the 64 MB size limit".into());
    }
    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|err| format!("Failed to read dropped file: {err}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Generates a content thumbnail (data URL) for a dragged or dropped path using macOS Quick Look.
/// Returns `Ok(None)` when Quick Look has no content thumbnail or on non-macOS platforms.
#[tauri::command]
pub async fn file_thumbnail(
    state: tauri::State<'_, FileDropState>,
    path: String,
    size: u32,
) -> Result<Option<String>, String> {
    let raw = PathBuf::from(&path);
    if !state.is_allowed_for_thumbnail(&raw) {
        return Err("File path is not in the active drag or drop set".into());
    }
    let canonical = normalize_path(&raw);
    let clamped = size.clamp(32, 512);
    generate_platform_thumbnail(canonical, clamped).await
}

#[cfg(target_os = "macos")]
async fn generate_platform_thumbnail(path: PathBuf, size: u32) -> Result<Option<String>, String> {
    use std::sync::Arc;
    use std::time::Duration;

    use base64::Engine;
    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::rc::{Allocated, Retained, autoreleasepool};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSSize, NSString, NSURL};
    use tokio::sync::oneshot;

    // QLThumbnailGenerationRequestRepresentationTypeThumbnail = 1 << 2 (content thumbnails only,
    // never generic Finder icons).
    const REPRESENTATION_TYPE_THUMBNAIL: usize = 4;

    let path_str = path.to_string_lossy().into_owned();
    let (tx, rx) = oneshot::channel::<Option<String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));

    let launched = autoreleasepool(|_| unsafe {
        let Some(req_cls) = AnyClass::get(c"QLThumbnailGenerationRequest") else {
            return false;
        };
        let Some(gen_cls) = AnyClass::get(c"QLThumbnailGenerator") else {
            return false;
        };

        let ns_path = NSString::from_str(&path_str);
        let url = NSURL::fileURLWithPath(&ns_path);
        let cg_size = NSSize::new(f64::from(size), f64::from(size));
        let scale: f64 = 2.0;

        let alloc: Allocated<AnyObject> = msg_send![req_cls, alloc];
        let request: Option<Retained<AnyObject>> = msg_send![
            alloc,
            initWithFileAtURL: &*url,
            size: cg_size,
            scale: scale,
            representationTypes: REPRESENTATION_TYPE_THUMBNAIL
        ];
        let Some(request) = request else {
            return false;
        };

        let generator: *mut AnyObject = msg_send![gen_cls, sharedGenerator];
        if generator.is_null() {
            return false;
        }

        let tx_cb = Arc::clone(&tx_slot);
        let handler = RcBlock::new(move |thumb: *mut AnyObject, err: *mut NSError| {
            let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) else {
                return;
            };
            if !err.is_null() || thumb.is_null() {
                let _ = tx.send(None);
                return;
            }
            let encoded = autoreleasepool(|_| {
                let ns_image: *mut NSImage = msg_send![thumb, NSImage];
                if ns_image.is_null() {
                    return None;
                }
                let tiff = (*ns_image).TIFFRepresentation()?;
                let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)?;
                let empty_props: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::new();
                let png_data = bitmap
                    .representationUsingType_properties(NSBitmapImageFileType::PNG, &empty_props)?;
                let b64 = base64::engine::general_purpose::STANDARD.encode(png_data.to_vec());
                Some(format!("data:image/png;base64,{b64}"))
            });
            let _ = tx.send(encoded);
        });

        let _: () = msg_send![
            generator,
            generateBestRepresentationForRequest: &*request,
            completionHandler: &*handler
        ];
        true
    });

    if !launched {
        return Ok(None);
    }

    match tokio::time::timeout(Duration::from_secs(3), rx).await {
        Ok(Ok(result)) => Ok(result),
        _ => Ok(None),
    }
}

#[cfg(not(target_os = "macos"))]
async fn generate_platform_thumbnail(_path: PathBuf, _size: u32) -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        dir.push(format!("simple-syrup-file-drop-{label}-{nonce}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn allowlist_separates_enter_preview_from_drop_read() {
        let dir = temp_dir("allowlist");
        let file = dir.join("note.txt");
        std::fs::write(&file, b"hello").expect("write temp file");

        let state = FileDropState::default();
        assert!(!state.is_allowed_for_thumbnail(&file));
        assert!(!state.is_allowed_for_read(&file));

        state.record_enter(std::slice::from_ref(&file));
        assert!(state.is_allowed_for_thumbnail(&file));
        assert!(!state.is_allowed_for_read(&file));

        assert!(state.record_leave());
        assert!(!state.record_leave());
        assert!(!state.is_allowed_for_thumbnail(&file));

        state.record_drop(std::slice::from_ref(&file));
        assert!(state.is_allowed_for_thumbnail(&file));
        assert!(state.is_allowed_for_read(&file));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_paths_reports_files_and_directories() {
        let dir = temp_dir("inspect");
        let sub = dir.join("project");
        let file = dir.join("report.pdf");
        std::fs::create_dir_all(&sub).expect("create subdir");
        std::fs::write(&file, vec![0_u8; 42]).expect("write file");

        let entries = inspect_paths(&[sub.clone(), file.clone()]);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "project");
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].size, 0);

        assert_eq!(entries[1].name, "report.pdf");
        assert!(!entries[1].is_dir);
        assert_eq!(entries[1].size, 42);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_quick_look_generates_png_thumbnail_for_image() {
        // Minimal valid 1x1 red PNG.
        const TINY_PNG: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D,
            0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        let dir = temp_dir("ql");
        let png = dir.join("pixel.png");
        std::fs::write(&png, TINY_PNG).expect("write png");

        let result = generate_platform_thumbnail(normalize_path(&png), 64)
            .await
            .expect("thumbnail call should not error");
        let data_url = result.expect("macOS Quick Look should generate a thumbnail for a PNG");
        assert!(data_url.starts_with("data:image/png;base64,"));
        assert!(data_url.len() > 40);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
