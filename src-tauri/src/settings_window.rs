//! Dedicated native OS Settings window (`"settings"`) and its isolated bridge to `"main"`.
//!
//! Security boundaries:
//! - Only `"main"` may open or navigate the Settings window (`open_settings_window`).
//! - Only `"settings"` may reveal itself after first paint (`show_settings_window`).
//! - `settings_bridge_send` relays messages strictly between `"main"` and `"settings"`; untrusted
//!   child webviews (`browser-tab-*`, `file-preview`) are rejected.

use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, Webview, WebviewUrl, WebviewWindowBuilder};

use crate::browser::{MAIN_WEBVIEW_LABEL, ensure_main_webview};

pub const SETTINGS_WEBVIEW_LABEL: &str = "settings";
const SETTINGS_BRIDGE_EVENT: &str = "settings://bridge";
const SETTINGS_NAVIGATE_EVENT: &str = "settings://navigate";

const DEFAULT_WIDTH: f64 = 760.0;
const DEFAULT_HEIGHT: f64 = 600.0;
const MIN_WIDTH: f64 = 640.0;
const MIN_HEIGHT: f64 = 480.0;

/// Matches macOS System Settings unified toolbar traffic light geometry (`close.x = 19pt`,
/// `top = 19pt`, `centerY = 26pt` in tao's `title_bar_height = close_h + y` formula).
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_X: f64 = 19.0;
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_Y: f64 = 28.0;

/// Last appearance synced by `"main"` so newly opened secondary windows inherit the active theme
/// and canvas color before first paint (preventing a white flash in dark mode).
#[derive(Debug, Default, Clone, Copy)]
struct CachedAppearance {
    theme: Option<tauri::Theme>,
    background_color: Option<[u8; 4]>,
}

#[derive(Debug, Default)]
pub struct WindowAppearanceState(Mutex<CachedAppearance>);

impl WindowAppearanceState {
    pub fn update(&self, theme: Option<tauri::Theme>, background_color: Option<[u8; 4]>) {
        if let Ok(mut guard) = self.0.lock() {
            guard.theme = theme;
            if background_color.is_some() {
                guard.background_color = background_color;
            }
        }
    }

    pub fn snapshot(&self) -> (Option<tauri::Theme>, Option<[u8; 4]>) {
        self.0
            .lock()
            .map(|guard| (guard.theme, guard.background_color))
            .unwrap_or((None, None))
    }
}

/// Ensures a command was invoked strictly from one of our two trusted UI webviews (`"main"` or `"settings"`).
pub fn ensure_trusted_ui_webview<R: tauri::Runtime>(webview: &Webview<R>) -> Result<(), String> {
    let label = webview.label();
    if label != MAIN_WEBVIEW_LABEL && label != SETTINGS_WEBVIEW_LABEL {
        return Err("Unauthorized webview caller".into());
    }
    Ok(())
}

/// Normalizes a requested settings section to one of the known identifiers.
pub(crate) fn normalize_section(section: Option<&str>) -> &'static str {
    match section {
        Some("apiKey") => "apiKey",
        Some("mcp") => "mcp",
        Some("data") => "data",
        _ => "general",
    }
}

fn build_init_script(section: &'static str) -> String {
    let section_json = serde_json::to_string(section).unwrap_or_else(|_| "\"general\"".into());
    format!(
        "window.__SIMPLE_SYRUP_WINDOW__='settings';window.__SIMPLE_SYRUP_SETTINGS_SECTION__={section_json};"
    )
}

/// Computes a logical `(x, y)` that centers the Settings window over `"main"`, when available.
fn centered_over_main<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<(f64, f64)> {
    let main = app.get_webview_window(MAIN_WEBVIEW_LABEL)?;
    let scale = main.scale_factor().ok().filter(|s| *s > 0.0)?;
    let pos = main.outer_position().ok()?;
    let size = main.outer_size().ok()?;
    let main_x = f64::from(pos.x) / scale;
    let main_y = f64::from(pos.y) / scale;
    let main_w = f64::from(size.width) / scale;
    let main_h = f64::from(size.height) / scale;
    let x = main_x + (main_w - DEFAULT_WIDTH) / 2.0;
    let y = main_y + (main_h - DEFAULT_HEIGHT) / 2.0;
    Some((x.max(0.0), y.max(24.0)))
}

/// Opens the native Settings window or focuses it if already open, navigating to `section` when given.
pub fn open_or_focus<R: tauri::Runtime>(
    app: &AppHandle<R>,
    section: Option<&str>,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(SETTINGS_WEBVIEW_LABEL) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        if let Some(requested) = section {
            let normalized = normalize_section(Some(requested));
            let _ = app.emit_to(SETTINGS_WEBVIEW_LABEL, SETTINGS_NAVIGATE_EVENT, normalized);
        }
        return Ok(());
    }

    let initial_section = normalize_section(section);
    let init_script = build_init_script(initial_section);
    let (cached_theme, cached_bg) = app
        .try_state::<WindowAppearanceState>()
        .map(|state| state.snapshot())
        .unwrap_or((None, None));

    let mut builder = WebviewWindowBuilder::new(
        app,
        SETTINGS_WEBVIEW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title("Settings")
    .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
    .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
    .resizable(true)
    .fullscreen(false)
    .visible(false)
    .initialization_script(&init_script);

    if let Some((x, y)) = centered_over_main(app) {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }

    if let Some(theme) = cached_theme {
        builder = builder.theme(Some(theme));
    }
    if let Some([r, g, b, a]) = cached_bg {
        builder = builder.background_color(tauri::window::Color(r, g, b, a));
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(
                TRAFFIC_LIGHT_X,
                TRAFFIC_LIGHT_Y,
            ));
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    if let Some([r, g, b, a]) = cached_bg {
        let color = tauri::window::Color(r, g, b, a);
        let _ = window.set_background_color(Some(color));
        let _ = window.as_ref().set_background_color(Some(color));
    }

    // Fallback reveal so the window never remains invisible if frontend boot stalls.
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(350)).await;
        if let Some(win) = app_handle.get_webview_window(SETTINGS_WEBVIEW_LABEL)
            && !win.is_visible().unwrap_or(true)
        {
            let _ = win.show();
            let _ = win.set_focus();
        }
    });

    Ok(())
}

/// Directly positions the macOS traffic light buttons on `NSWindow`.
///
/// Needed because `WebviewWindowBuilder::traffic_light_position` in Tauri 2.12 only configures the
/// child webview builder (not `TaoView`), leaving programmatically created windows at AppKit's
/// default `(9, 9)` overlay position.
#[cfg(target_os = "macos")]
fn apply_macos_traffic_light_inset(window: &tauri::WebviewWindow<tauri::Wry>) {
    use objc2_app_kit::{NSView, NSWindow, NSWindowButton};

    let win_clone = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(raw_win) = win_clone.ns_window() else {
            return;
        };
        unsafe {
            let ns_win: &NSWindow = &*raw_win.cast();
            let (Some(close), Some(mini), Some(zoom)) = (
                ns_win.standardWindowButton(NSWindowButton::CloseButton),
                ns_win.standardWindowButton(NSWindowButton::MiniaturizeButton),
                ns_win.standardWindowButton(NSWindowButton::ZoomButton),
            ) else {
                return;
            };
            let Some(titlebar) = close.superview() else {
                return;
            };
            let Some(container) = titlebar.superview() else {
                return;
            };
            let close_rect = NSView::frame(&close);
            let title_bar_height = close_rect.size.height + TRAFFIC_LIGHT_Y;
            let mut container_rect = NSView::frame(&container);
            container_rect.size.height = title_bar_height;
            container_rect.origin.y = ns_win.frame().size.height - title_bar_height;
            container.setFrame(container_rect);

            let space = NSView::frame(&mini).origin.x - close_rect.origin.x;
            for (i, button) in [&*close, &*mini, &*zoom].into_iter().enumerate() {
                let mut rect = NSView::frame(button);
                rect.origin.x = TRAFFIC_LIGHT_X + (i as f64 * space);
                button.setFrameOrigin(rect.origin);
            }
        }
    });
}

/// Wry-specific wrapper that installs smooth macOS native autoresizing and locks traffic light
/// coordinates to macOS System Settings geometry.
pub fn open_or_focus_wry(app: &AppHandle<tauri::Wry>, section: Option<&str>) -> Result<(), String> {
    let existed = app.get_webview_window(SETTINGS_WEBVIEW_LABEL).is_some();
    open_or_focus(app, section)?;
    #[cfg(target_os = "macos")]
    if let Some(win) = app.get_webview_window(SETTINGS_WEBVIEW_LABEL) {
        if !existed {
            crate::configure_macos_webview_autoresize(app, SETTINGS_WEBVIEW_LABEL);
            let win_for_events = win.clone();
            win.on_window_event(move |event| {
                if matches!(
                    event,
                    tauri::WindowEvent::Focused(_)
                        | tauri::WindowEvent::Resized(_)
                        | tauri::WindowEvent::ThemeChanged(_)
                ) {
                    apply_macos_traffic_light_inset(&win_for_events);
                }
            });
        }
        apply_macos_traffic_light_inset(&win);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = existed;
    Ok(())
}

/// Applies the synced native window theme and backdrop to the Settings window if it is open.
pub fn apply_appearance<R: tauri::Runtime>(
    app: &AppHandle<R>,
    theme: Option<tauri::Theme>,
    background_color: Option<[u8; 4]>,
) {
    let Some(window) = app.get_webview_window(SETTINGS_WEBVIEW_LABEL) else {
        return;
    };
    let _ = window.set_theme(theme);
    if let Some([r, g, b, a]) = background_color {
        let color = tauri::window::Color(r, g, b, a);
        let _ = window.set_background_color(Some(color));
        let _ = window.as_ref().set_background_color(Some(color));
    }
}

/// Opens (or focuses) the native Settings window from `"main"`, optionally switching tabs.
#[tauri::command]
pub fn open_settings_window(
    app: AppHandle<tauri::Wry>,
    webview: Webview<tauri::Wry>,
    section: Option<String>,
) -> Result<(), String> {
    ensure_main_webview(&webview)?;
    open_or_focus_wry(&app, section.as_deref())
}

/// Reveals and focuses the Settings window once its initial React tree has painted.
#[tauri::command]
pub fn show_settings_window<R: tauri::Runtime>(webview: Webview<R>) -> Result<(), String> {
    if webview.label() != SETTINGS_WEBVIEW_LABEL {
        return Err("Unauthorized webview caller".into());
    }
    let window = webview.window();
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

/// Relays one structured Settings bridge message strictly between `"main"` and `"settings"`.
#[tauri::command]
pub fn settings_bridge_send<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    payload: serde_json::Value,
) -> Result<(), String> {
    ensure_trusted_ui_webview(&webview)?;
    let target = if webview.label() == MAIN_WEBVIEW_LABEL {
        SETTINGS_WEBVIEW_LABEL
    } else {
        MAIN_WEBVIEW_LABEL
    };
    app.emit_to(target, SETTINGS_BRIDGE_EVENT, payload)
        .map_err(|e| e.to_string())
}

/// Brings `"main"` to the foreground (e.g. when opening an archived chat from Settings).
#[tauri::command]
pub fn focus_main_window<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), String> {
    ensure_trusted_ui_webview(&webview)?;
    if let Some(main) = app.get_webview_window(MAIN_WEBVIEW_LABEL) {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_known_sections_and_defaults_unknown_to_general() {
        assert_eq!(normalize_section(None), "general");
        assert_eq!(normalize_section(Some("general")), "general");
        assert_eq!(normalize_section(Some("apiKey")), "apiKey");
        assert_eq!(normalize_section(Some("mcp")), "mcp");
        assert_eq!(normalize_section(Some("data")), "data");
        assert_eq!(normalize_section(Some("'; alert(1)//")), "general");
        assert_eq!(normalize_section(Some("")), "general");
    }

    #[test]
    fn init_script_sets_window_kind_and_escaped_section() {
        let script = build_init_script("apiKey");
        assert!(script.contains("window.__SIMPLE_SYRUP_WINDOW__='settings'"));
        assert!(script.contains("window.__SIMPLE_SYRUP_SETTINGS_SECTION__=\"apiKey\""));
    }
}
