//! Native side of the Simple Syrup desktop app.
//!
//! The web UI stays the same as the browser build; this crate replaces the few
//! browser features that do not work, or are not safe enough, inside a desktop
//! webview:
//!
//! - The DeepSeek API key is stored in the app's private data directory
//!   (`api-key` with `0600` permissions on Unix) instead of the webview's
//!   `localStorage`, with one-time migration from any readable legacy macOS
//!   Keychain entry.
//! - Files the Python tool offers for download are saved through a native save
//!   dialog. WKWebView ignores `<a download>` links to `blob:` URLs
//!   (WebKit bug 216918), so the browser path does nothing there. The page never
//!   gets general file-system access: this one command shows the dialog and
//!   writes the bytes to the path the user picked.
//! - API requests go out through `tauri-plugin-http` (reqwest) instead of the
//!   webview's fetch, so CORS does not apply to the app's `tauri://` origin. The
//!   capability file allows only `https://api.deepseek.com/*`.
//! - Links that would open a new browser window (`target="_blank"`) open in the
//!   default browser through `tauri-plugin-opener`; the webview ignores them.

mod browser;
mod mcp;
mod mcp_http;
mod mcp_oauth;
mod mcp_secrets;
mod mcp_stdio;
mod mcp_types;
mod preview;
mod provider_secrets;
mod python;
mod python_runtime;
mod python_sandbox;
mod scraper;
mod settings_window;
#[cfg(target_os = "macos")]
mod updater;

use std::path::{Path, PathBuf};

use percent_encoding::percent_decode_str;
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::Manager;
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

/// Keychain service and account under which legacy API keys may be stored.
const KEYCHAIN_SERVICE: &str = "com.mlockyer.deepseekchat";
const API_KEY_ACCOUNT: &str = "deepseek-api-key";
const API_KEY_FILE_NAME: &str = "api-key";
const FIRECRAWL_API_KEY_FILE_NAME: &str = "firecrawl-api-key";
#[cfg(target_os = "macos")]
const CHECK_FOR_UPDATES_MENU_ID: &str = "check-for-updates";
#[cfg(target_os = "macos")]
const SETTINGS_MENU_ID: &str = "open-settings";
#[cfg(target_os = "macos")]
const MENU_ACTION_EVENT: &str = "app://menu-action";

const MENU_NEW_CHAT_ID: &str = "new-chat";
const MENU_SEARCH_CHATS_ID: &str = "search-chats";
const MENU_EXPORT_MARKDOWN_ID: &str = "export-markdown";
const MENU_FIND_IN_CHAT_ID: &str = "find-in-chat";
const MENU_FIND_NEXT_ID: &str = "find-next";
const MENU_FIND_PREVIOUS_ID: &str = "find-previous";
const MENU_TOGGLE_SIDEBAR_ID: &str = "toggle-sidebar";
const MENU_TOGGLE_ACTIVITY_ID: &str = "toggle-activity";
const MENU_TOGGLE_FILES_ID: &str = "toggle-files";
const MENU_TOGGLE_BROWSER_ID: &str = "toggle-browser";
const MENU_STOP_REPLY_ID: &str = "stop-reply";
const MENU_COPY_LAST_RESPONSE_ID: &str = "copy-last-response";

/// Maps a native menu item ID to the typed frontend action payload, if any.
fn parse_menu_action_id(id: &str) -> Option<&'static str> {
    match id {
        MENU_NEW_CHAT_ID => Some(MENU_NEW_CHAT_ID),
        MENU_SEARCH_CHATS_ID => Some(MENU_SEARCH_CHATS_ID),
        MENU_EXPORT_MARKDOWN_ID => Some(MENU_EXPORT_MARKDOWN_ID),
        MENU_FIND_IN_CHAT_ID => Some(MENU_FIND_IN_CHAT_ID),
        MENU_FIND_NEXT_ID => Some(MENU_FIND_NEXT_ID),
        MENU_FIND_PREVIOUS_ID => Some(MENU_FIND_PREVIOUS_ID),
        MENU_TOGGLE_SIDEBAR_ID => Some(MENU_TOGGLE_SIDEBAR_ID),
        MENU_TOGGLE_ACTIVITY_ID => Some(MENU_TOGGLE_ACTIVITY_ID),
        MENU_TOGGLE_FILES_ID => Some(MENU_TOGGLE_FILES_ID),
        MENU_TOGGLE_BROWSER_ID => Some(MENU_TOGGLE_BROWSER_ID),
        MENU_STOP_REPLY_ID => Some(MENU_STOP_REPLY_ID),
        MENU_COPY_LAST_RESPONSE_ID => Some(MENU_COPY_LAST_RESPONSE_ID),
        _ => None,
    }
}

fn api_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, API_KEY_ACCOUNT).map_err(|e| e.to_string())
}

pub const MAIN_WEBVIEW_LABEL: &str = browser::MAIN_WEBVIEW_LABEL;
pub const PREVIEW_WEBVIEW_LABEL: &str = preview::PREVIEW_WEBVIEW_LABEL;
pub const SETTINGS_WEBVIEW_LABEL: &str = settings_window::SETTINGS_WEBVIEW_LABEL;

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MacosAutoresizingFlags {
    pub width_sizable: bool,
    pub height_sizable: bool,
    pub min_x_margin: bool,
    pub min_y_margin: bool,
}

/// Inspects a live macOS `WKWebView`'s native `NSAutoresizingMaskOptions` flags.
#[cfg(target_os = "macos")]
pub fn inspect_macos_webview_autoresizing(
    webview: &tauri::Webview,
) -> Result<MacosAutoresizingFlags, String> {
    use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
    use objc2_web_kit::WKWebView;
    use std::sync::mpsc;

    let (tx, rx) = mpsc::channel();
    webview
        .with_webview(move |platform| unsafe {
            let wk: &WKWebView = &*platform.inner().cast();
            let view: &NSView = wk;
            let mask = view.autoresizingMask();
            let _ = tx.send(MacosAutoresizingFlags {
                width_sizable: mask.contains(NSAutoresizingMaskOptions::ViewWidthSizable),
                height_sizable: mask.contains(NSAutoresizingMaskOptions::ViewHeightSizable),
                min_x_margin: mask.contains(NSAutoresizingMaskOptions::ViewMinXMargin),
                min_y_margin: mask.contains(NSAutoresizingMaskOptions::ViewMinYMargin),
            });
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| format!("failed to inspect webview autoresizing mask: {e}"))
}

fn key_file_path<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    name: &str,
) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(name))
        .map_err(|e| e.to_string())
}

fn api_key_path<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    key_file_path(app, API_KEY_FILE_NAME)
}

fn read_key_file(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(contents) => Ok(Some(contents.trim().to_string())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn write_key_file(path: &Path, key: Option<&str>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let value = key.map(str::trim).unwrap_or("");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| e.to_string())?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        file.write_all(value.as_bytes())
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, value.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Returns the stored API key, or `None` when none has been saved.
///
/// Reads from the app's private data directory first so ad-hoc signed dev and
/// release builds do not lose access across rebuilds due to macOS Keychain ACLs.
/// If no local file exists yet, migrates any readable legacy Keychain entry.
#[tauri::command]
async fn get_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
) -> Result<Option<String>, String> {
    browser::ensure_main_webview(&webview)?;
    let path = api_key_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(stored) = read_key_file(&path)? {
            return Ok((!stored.is_empty()).then_some(stored));
        }
        let migrated = match api_key_entry()
            .and_then(|entry| entry.get_password().map_err(|e| e.to_string()))
        {
            Ok(key) => {
                let trimmed = key.trim().to_string();
                (!trimmed.is_empty()).then_some(trimmed)
            }
            Err(error) => {
                log::warn!("Skipping keychain API key lookup: {error}");
                None
            }
        };
        if let Some(ref key) = migrated
            && let Err(error) = write_key_file(&path, Some(key))
        {
            log::warn!("Failed to cache migrated API key: {error}");
        }
        Ok(migrated)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stores the API key; `None` or an empty string clears it.
#[tauri::command]
async fn set_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    key: Option<String>,
) -> Result<(), String> {
    browser::ensure_main_webview(&webview)?;
    let path = api_key_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cleaned = key
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        write_key_file(&path, cleaned)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Returns the stored Firecrawl API key, or `None` when none has been saved.
#[tauri::command]
async fn get_firecrawl_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
) -> Result<Option<String>, String> {
    browser::ensure_main_webview(&webview)?;
    let path = key_file_path(&app, FIRECRAWL_API_KEY_FILE_NAME)?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(read_key_file(&path)?.filter(|stored| !stored.is_empty()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stores the Firecrawl API key; `None` or an empty string clears it.
#[tauri::command]
async fn set_firecrawl_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    key: Option<String>,
) -> Result<(), String> {
    browser::ensure_main_webview(&webview)?;
    let path = key_file_path(&app, FIRECRAWL_API_KEY_FILE_NAME)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cleaned = key
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        write_key_file(&path, cleaned)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Returns the stored BYOK API key for `provider_id`, or `None` when unset.
#[tauri::command]
async fn get_provider_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    provider_id: String,
) -> Result<Option<String>, String> {
    browser::ensure_main_webview(&webview)?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_secrets::read_provider_key(&dir, &provider_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stores or clears (`None`/empty) the BYOK API key for `provider_id`.
#[tauri::command]
async fn set_provider_api_key<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    provider_id: String,
    key: Option<String>,
) -> Result<(), String> {
    browser::ensure_main_webview(&webview)?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_secrets::write_provider_key(&dir, &provider_id, key.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Lists provider IDs that currently have a stored BYOK API key on disk.
#[tauri::command]
async fn list_provider_api_key_ids<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
) -> Result<Vec<String>, String> {
    browser::ensure_main_webview(&webview)?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || provider_secrets::list_provider_key_ids(&dir))
        .await
        .map_err(|e| e.to_string())?
}

/// Validates the requested native window theme preference (`"system"`, `"light"`, or `"dark"`).
fn parse_window_theme(theme: &str) -> Result<Option<tauri::Theme>, String> {
    match theme {
        "system" => Ok(None),
        "light" => Ok(Some(tauri::Theme::Light)),
        "dark" => Ok(Some(tauri::Theme::Dark)),
        _ => Err(format!("Unsupported window theme: {theme}")),
    }
}

/// Syncs the native window appearance and canvas backdrop with the active frontend theme.
///
/// Passing `"system"` resets `NSApp.appearance` to `nil` on macOS so OS dark-mode changes continue
/// flowing into `prefers-color-scheme`, while `background_color` keeps both `NSWindow` and
/// `WKWebView.underPageBackgroundColor` matched to the active canvas during fast resizes.
#[tauri::command]
fn set_window_appearance<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    theme: String,
    background_color: Option<[u8; 4]>,
) -> Result<(), String> {
    browser::ensure_main_webview(&webview)?;
    let parsed_theme = parse_window_theme(&theme)?;
    if let Some(state) = app.try_state::<settings_window::WindowAppearanceState>() {
        state.update(parsed_theme, background_color);
    }
    let window = webview.window();
    window.set_theme(parsed_theme).map_err(|e| e.to_string())?;
    if let Some([r, g, b, a]) = background_color {
        let color = tauri::window::Color(r, g, b, a);
        window
            .set_background_color(Some(color))
            .map_err(|e| e.to_string())?;
        webview
            .set_background_color(Some(color))
            .map_err(|e| e.to_string())?;
    }
    settings_window::apply_appearance(&app, parsed_theme, background_color);
    Ok(())
}

#[cfg(target_os = "macos")]
fn main_webview_autoresizing_mask() -> objc2_app_kit::NSAutoresizingMaskOptions {
    use objc2_app_kit::NSAutoresizingMaskOptions;
    NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable
}

/// Hands top-level webview resizing back to AppKit on macOS.
///
/// With Tauri's `unstable` multi-webview feature enabled, `wry` mounts even top-level webviews as
/// fixed-size child views (`ViewMinYMargin`) and relies on delayed `TaoWindowEvent::Resized` events
/// that do not flush until `NSWindow::zoom:` animations finish. Native width+height autoresizing
/// keeps the webview resizing continuously on every frame of zoom, tile, and live-drag events.
#[cfg(target_os = "macos")]
pub(crate) fn configure_macos_webview_autoresize(app: &tauri::AppHandle, label: &str) {
    use objc2_app_kit::NSView;
    use objc2_web_kit::WKWebView;

    let Some(target_webview) = app.get_webview(label) else {
        return;
    };
    if let Err(error) = target_webview.set_auto_resize(false) {
        log::warn!("Failed to disable delayed auto-resize on webview {label}: {error}");
    }
    if let Err(error) = target_webview.with_webview(|platform| unsafe {
        let wk: &WKWebView = &*platform.inner().cast();
        let view: &NSView = wk;
        if let Some(superview) = view.superview() {
            view.setFrame(superview.bounds());
        }
        view.setAutoresizingMask(main_webview_autoresizing_mask());
    }) {
        log::warn!("Failed to configure autoresizing mask on webview {label}: {error}");
    }
}

/// Validates the requested native clipboard/selection edit action.
fn parse_edit_action(action: &str) -> Result<&'static str, String> {
    match action {
        "cut" => Ok("cut"),
        "copy" => Ok("copy"),
        "paste" => Ok("paste"),
        "selectAll" => Ok("selectAll"),
        _ => Err(format!("Unsupported edit action: {action}")),
    }
}

/// Dispatches a standard native edit responder action (`cut`, `copy`, `paste`, `selectAll`)
/// to the currently focused control in a trusted UI webview. Returns `true` when handled natively.
#[tauri::command]
fn edit_action(webview: tauri::Webview, action: String) -> Result<bool, String> {
    settings_window::ensure_trusted_ui_webview(&webview)?;
    let action = parse_edit_action(&action)?;
    #[cfg(target_os = "macos")]
    {
        use objc2::sel;
        use objc2_app_kit::NSApplication;
        use objc2_foundation::MainThreadMarker;

        let selector = match action {
            "cut" => sel!(cut:),
            "copy" => sel!(copy:),
            "paste" => sel!(paste:),
            "selectAll" => sel!(selectAll:),
            _ => return Ok(false),
        };
        webview
            .with_webview(move |_platform| {
                let Some(mtm) = MainThreadMarker::new() else {
                    return;
                };
                let app = NSApplication::sharedApplication(mtm);
                unsafe {
                    let _ = app.sendAction_to_from(selector, None, None);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = action;
        Ok(false)
    }
}

/// Shows a save dialog and writes the request body to the chosen path.
///
/// The body is the raw file bytes. The suggested file name arrives in the
/// `x-file-name` header, percent-encoded because header values must be ASCII.
/// Returns `false` when the user cancels the dialog.
#[tauri::command]
async fn save_file(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    request: Request<'_>,
) -> Result<bool, String> {
    browser::ensure_main_webview(&webview)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("save_file expects the file bytes as a raw request body".into());
    };
    let bytes = bytes.clone();
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|value| value.to_str().ok())
        .map(|value| percent_decode_str(value).decode_utf8_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "download".to_string());

    // The dialog call blocks until the user answers, so keep it off the async workers.
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(&name)
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, &bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, SubmenuBuilder};

    let menu = Menu::default(app)?;
    let top_items = menu.items()?;

    if let Some(MenuItemKind::Submenu(app_submenu)) = top_items.first() {
        let check_updates_item = MenuItem::with_id(
            app,
            CHECK_FOR_UPDATES_MENU_ID,
            "Check for Updates...",
            updater::is_available(),
            None::<&str>,
        )?;
        app_submenu.insert(&check_updates_item, 1)?;

        let settings_item = MenuItem::with_id(
            app,
            SETTINGS_MENU_ID,
            "Settings...",
            true,
            Some("CmdOrCtrl+,"),
        )?;
        let separator = PredefinedMenuItem::separator(app)?;
        app_submenu.insert_items(&[&settings_item, &separator], 3)?;
    }

    let find_submenu = |title: &str| {
        top_items.iter().find_map(|item| match item {
            MenuItemKind::Submenu(sub) if sub.text().ok().as_deref() == Some(title) => Some(sub),
            _ => None,
        })
    };

    if let Some(file_submenu) = find_submenu("File") {
        let new_chat =
            MenuItem::with_id(app, MENU_NEW_CHAT_ID, "New Chat", true, Some("CmdOrCtrl+N"))?;
        let search_chats = MenuItem::with_id(
            app,
            MENU_SEARCH_CHATS_ID,
            "Find Chats...",
            true,
            Some("CmdOrCtrl+K"),
        )?;
        let sep_a = PredefinedMenuItem::separator(app)?;
        let export_md = MenuItem::with_id(
            app,
            MENU_EXPORT_MARKDOWN_ID,
            "Export Chat as Markdown...",
            true,
            Some("CmdOrCtrl+Shift+E"),
        )?;
        let sep_b = PredefinedMenuItem::separator(app)?;
        file_submenu.insert_items(&[&new_chat, &search_chats, &sep_a, &export_md, &sep_b], 0)?;
    }

    if let Some(edit_submenu) = find_submenu("Edit") {
        let sep = PredefinedMenuItem::separator(app)?;
        let find_in_chat = MenuItem::with_id(
            app,
            MENU_FIND_IN_CHAT_ID,
            "Find in Chat...",
            true,
            Some("CmdOrCtrl+F"),
        )?;
        let find_next = MenuItem::with_id(
            app,
            MENU_FIND_NEXT_ID,
            "Find Next",
            true,
            Some("CmdOrCtrl+G"),
        )?;
        let find_prev = MenuItem::with_id(
            app,
            MENU_FIND_PREVIOUS_ID,
            "Find Previous",
            true,
            Some("CmdOrCtrl+Shift+G"),
        )?;
        edit_submenu.append_items(&[&sep, &find_in_chat, &find_next, &find_prev])?;
    }

    if let Some(view_submenu) = find_submenu("View") {
        let toggle_sidebar = MenuItem::with_id(
            app,
            MENU_TOGGLE_SIDEBAR_ID,
            "Toggle Sidebar",
            true,
            Some("CmdOrCtrl+Backslash"),
        )?;
        let sep_a = PredefinedMenuItem::separator(app)?;
        let toggle_activity = MenuItem::with_id(
            app,
            MENU_TOGGLE_ACTIVITY_ID,
            "Activity",
            true,
            Some("CmdOrCtrl+Alt+1"),
        )?;
        let toggle_files = MenuItem::with_id(
            app,
            MENU_TOGGLE_FILES_ID,
            "Files",
            true,
            Some("CmdOrCtrl+Alt+2"),
        )?;
        let toggle_browser = MenuItem::with_id(
            app,
            MENU_TOGGLE_BROWSER_ID,
            "Browser",
            true,
            Some("CmdOrCtrl+Alt+3"),
        )?;
        let sep_b = PredefinedMenuItem::separator(app)?;
        view_submenu.insert_items(
            &[
                &toggle_sidebar,
                &sep_a,
                &toggle_activity,
                &toggle_files,
                &toggle_browser,
                &sep_b,
            ],
            0,
        )?;
    }

    let copy_last = MenuItem::with_id(
        app,
        MENU_COPY_LAST_RESPONSE_ID,
        "Copy Last Response",
        true,
        Some("CmdOrCtrl+Shift+C"),
    )?;
    let stop_reply = MenuItem::with_id(
        app,
        MENU_STOP_REPLY_ID,
        "Stop Generating",
        true,
        Some("CmdOrCtrl+."),
    )?;
    let chat_submenu = SubmenuBuilder::new(app, "Chat")
        .item(&copy_last)
        .separator()
        .item(&stop_reply)
        .build()?;
    let window_pos = top_items
        .iter()
        .position(|item| {
            matches!(item, MenuItemKind::Submenu(sub) if sub.text().ok().as_deref() == Some("Window"))
        })
        .unwrap_or(top_items.len());
    menu.insert(&chat_submenu, window_pos)?;

    Ok(menu)
}

/// Production IPC dispatcher for all 35 desktop commands.
pub fn handle_app_ipc(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        get_api_key,
        set_api_key,
        get_firecrawl_api_key,
        set_firecrawl_api_key,
        get_provider_api_key,
        set_provider_api_key,
        list_provider_api_key_ids,
        edit_action,
        set_window_appearance,
        save_file,
        settings_window::open_settings_window,
        settings_window::show_settings_window,
        settings_window::settings_bridge_send,
        settings_window::focus_main_window,
        browser::browser_set_options,
        browser::browser_create_tab,
        browser::browser_close_tab,
        browser::browser_set_active_tab,
        browser::browser_set_bounds,
        browser::browser_set_zoom,
        browser::browser_set_visible,
        browser::browser_navigate,
        browser::browser_history,
        browser::browser_get_state,
        browser::browser_eval_js,
        browser::browser_take_snapshot,
        browser::browser_clear_data,
        browser::browser_open_devtools,
        preview::preview_set_content,
        preview::preview_set_bounds,
        preview::preview_set_visible,
        preview::preview_reload,
        preview::preview_take_snapshot,
        preview::preview_open_devtools,
        python::python_run,
        python::python_interrupt,
        python::python_reset,
        python::python_stage_upload,
        python::python_runtime_status,
        python::python_runtime_reset,
        scraper::web_scrape_local,
        scraper::web_scrape_cancel,
        mcp::mcp_connect,
        mcp::mcp_disconnect,
        mcp::mcp_list_primitives,
        mcp::mcp_call_tool,
        mcp::mcp_cancel_request,
        mcp::mcp_read_resource,
        mcp::mcp_get_prompt,
        mcp::mcp_complete,
        mcp::mcp_task_action,
        mcp::mcp_respond_legacy_elicitation,
        mcp::mcp_set_secrets,
        mcp::mcp_clear_secrets,
        mcp::mcp_oauth_start,
        mcp::mcp_oauth_cancel,
        mcp::mcp_get_diagnostics,
        mcp::mcp_stage_app_html
    ];
    handler(invoke)
}

/// Configures states, `ds-preview://`, plugins, and macOS menu/event wiring on a Tauri builder.
///
/// Shared by production `run()` and the `desktop_smoke` harness (which passes `smoke_mode = true`
/// to disable Sparkle auto-update startup and skip managed-Python network downloads).
pub fn configure_app_builder(
    builder: tauri::Builder<tauri::Wry>,
    smoke_mode: bool,
) -> tauri::Builder<tauri::Wry> {
    let python_state = if smoke_mode {
        python::PythonState::without_managed_download()
    } else {
        python::PythonState::default()
    };

    let builder = builder
        .manage(browser::BrowserState::default())
        .manage(mcp::McpState::default())
        .manage(preview::PreviewState::default())
        .manage(python_state)
        .manage(scraper::ScraperState::default())
        .manage(settings_window::WindowAppearanceState::default())
        .register_uri_scheme_protocol("ds-preview", preview::handle_protocol)
        .register_uri_scheme_protocol("ds-mcp-app", mcp::handle_app_protocol)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            if window.label() == MAIN_WEBVIEW_LABEL
                && matches!(event, tauri::WindowEvent::Destroyed)
                && let Some(settings) = window
                    .app_handle()
                    .get_webview_window(SETTINGS_WEBVIEW_LABEL)
            {
                let _ = settings.close();
            }
        });

    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_macos_menu).on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if id == SETTINGS_MENU_ID {
            let _ = settings_window::open_or_focus_wry(app, None);
        } else if id == CHECK_FOR_UPDATES_MENU_ID {
            updater::check_for_updates(app);
        } else if let Some(action) = parse_menu_action_id(id) {
            let _ = app.emit_to(MAIN_WEBVIEW_LABEL, MENU_ACTION_EVENT, action);
        }
    });

    builder
}

/// Runs the shared app setup hooks (dev logging, macOS main-webview autoresizing, optional Sparkle).
pub fn run_app_setup(
    app: &mut tauri::App<tauri::Wry>,
    enable_updater: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if cfg!(debug_assertions) {
        app.handle().plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )?;
    }
    #[cfg(target_os = "macos")]
    configure_macos_webview_autoresize(app.handle(), MAIN_WEBVIEW_LABEL);
    #[cfg(target_os = "macos")]
    if enable_updater {
        updater::start(app.handle());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = enable_updater;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = configure_app_builder(tauri::Builder::default(), false)
        .invoke_handler(handle_app_ipc)
        .setup(|app| run_app_setup(app, true))
        .build(tauri::generate_context!())
        .expect("error while building the Simple Syrup app");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            handle.state::<mcp::McpState>().shutdown_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_file_round_trip() {
        let dir = std::env::temp_dir().join(format!("deepseek-chat-test-{}", std::process::id()));
        let path = dir.join(API_KEY_FILE_NAME);
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(read_key_file(&path).unwrap(), None);

        write_key_file(&path, Some("  sk-test-123  ")).unwrap();
        assert_eq!(
            read_key_file(&path).unwrap().as_deref(),
            Some("sk-test-123")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            // Overwriting an existing overly permissive file must tighten permissions back to 0600.
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            write_key_file(&path, Some("sk-tightened")).unwrap();
            let tightened = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(tightened, 0o600);
        }

        write_key_file(&path, None).unwrap();
        assert_eq!(read_key_file(&path).unwrap().as_deref(), Some(""));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_allowed_edit_actions_only() {
        assert_eq!(parse_edit_action("cut").unwrap(), "cut");
        assert_eq!(parse_edit_action("copy").unwrap(), "copy");
        assert_eq!(parse_edit_action("paste").unwrap(), "paste");
        assert_eq!(parse_edit_action("selectAll").unwrap(), "selectAll");
        assert!(parse_edit_action("delete").is_err());
        assert!(parse_edit_action("").is_err());
    }

    #[test]
    fn parses_window_themes_only() {
        assert_eq!(parse_window_theme("system").unwrap(), None);
        assert_eq!(
            parse_window_theme("light").unwrap(),
            Some(tauri::Theme::Light)
        );
        assert_eq!(
            parse_window_theme("dark").unwrap(),
            Some(tauri::Theme::Dark)
        );
        assert!(parse_window_theme("").is_err());
        assert!(parse_window_theme("auto").is_err());
        assert!(parse_window_theme("DARK").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn main_webview_uses_width_and_height_autoresizing() {
        use objc2_app_kit::NSAutoresizingMaskOptions;
        let mask = main_webview_autoresizing_mask();
        assert!(mask.contains(NSAutoresizingMaskOptions::ViewWidthSizable));
        assert!(mask.contains(NSAutoresizingMaskOptions::ViewHeightSizable));
        assert!(!mask.contains(NSAutoresizingMaskOptions::ViewMinYMargin));
    }

    #[test]
    fn maps_menu_item_ids_to_actions() {
        for expected in [
            MENU_NEW_CHAT_ID,
            MENU_SEARCH_CHATS_ID,
            MENU_EXPORT_MARKDOWN_ID,
            MENU_FIND_IN_CHAT_ID,
            MENU_FIND_NEXT_ID,
            MENU_FIND_PREVIOUS_ID,
            MENU_TOGGLE_SIDEBAR_ID,
            MENU_TOGGLE_ACTIVITY_ID,
            MENU_TOGGLE_FILES_ID,
            MENU_TOGGLE_BROWSER_ID,
            MENU_STOP_REPLY_ID,
            MENU_COPY_LAST_RESPONSE_ID,
        ] {
            assert_eq!(parse_menu_action_id(expected), Some(expected));
        }
        assert_eq!(parse_menu_action_id("unknown-menu-id"), None);
    }

    #[test]
    fn preview_protocol_serves_csp_html_only_to_file_preview_webview() {
        let state = preview::PreviewState::default();
        state.set_content_for_test(b"<h1>Hi</h1>".to_vec(), "text/html; charset=utf-8");

        let denied_main = preview::render_preview_protocol_response(MAIN_WEBVIEW_LABEL, &state);
        assert_eq!(denied_main.status(), 403);
        let denied_tab = preview::render_preview_protocol_response("browser-tab-1", &state);
        assert_eq!(denied_tab.status(), 403);

        let allowed_html = preview::render_preview_protocol_response(PREVIEW_WEBVIEW_LABEL, &state);
        assert_eq!(allowed_html.status(), 200);
        assert_eq!(
            allowed_html
                .headers()
                .get("Cache-Control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert!(
            allowed_html
                .headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|csp| csp.contains("default-src 'none'")),
            "HTML preview response must carry strict sandbox CSP"
        );
        assert_eq!(allowed_html.body().as_slice(), b"<h1>Hi</h1>");

        state.set_content_for_test(b"%PDF-1.4".to_vec(), "application/pdf");
        let allowed_pdf = preview::render_preview_protocol_response(PREVIEW_WEBVIEW_LABEL, &state);
        assert_eq!(allowed_pdf.status(), 200);
        assert!(
            allowed_pdf
                .headers()
                .get("Content-Security-Policy")
                .is_none()
        );
        assert_eq!(allowed_pdf.body().as_slice(), b"%PDF-1.4");
    }
}

#[cfg(test)]
mod ipc_tests {
    use super::*;
    use tauri::http::HeaderMap;
    use tauri::ipc::InvokeBody;
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;

    fn ipc_origin_url() -> url::Url {
        if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap()
    }

    fn build_mock_app() -> tauri::App<tauri::test::MockRuntime> {
        mock_builder()
            .manage(python::PythonState::without_managed_download())
            .manage(mcp::McpState::default())
            .manage(settings_window::WindowAppearanceState::default())
            .invoke_handler(tauri::generate_handler![
                get_api_key,
                set_api_key,
                get_firecrawl_api_key,
                set_firecrawl_api_key,
                get_provider_api_key,
                set_provider_api_key,
                list_provider_api_key_ids,
                set_window_appearance,
                settings_window::show_settings_window,
                settings_window::settings_bridge_send,
                settings_window::focus_main_window,
                python::python_run,
                python::python_interrupt,
                python::python_reset,
                python::python_stage_upload,
                python::python_runtime_status,
                python::python_runtime_reset,
                mcp::mcp_connect,
                mcp::mcp_disconnect,
                mcp::mcp_list_primitives,
                mcp::mcp_call_tool,
                mcp::mcp_cancel_request,
                mcp::mcp_read_resource,
                mcp::mcp_get_prompt,
                mcp::mcp_complete,
                mcp::mcp_task_action,
                mcp::mcp_respond_legacy_elicitation,
                mcp::mcp_set_secrets,
                mcp::mcp_clear_secrets,
                mcp::mcp_oauth_start,
                mcp::mcp_oauth_cancel,
                mcp::mcp_get_diagnostics,
                mcp::mcp_stage_app_html
            ])
            .build(mock_context(noop_assets()))
            .expect("mock tauri app should build")
    }

    fn json_request(cmd: &str, body: serde_json::Value) -> InvokeRequest {
        InvokeRequest {
            cmd: cmd.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: ipc_origin_url(),
            body: InvokeBody::Json(body),
            headers: HeaderMap::new(),
            invoke_key: INVOKE_KEY.to_string(),
        }
    }

    fn raw_request(cmd: &str, bytes: Vec<u8>, headers: &[(&str, &str)]) -> InvokeRequest {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.insert(
                tauri::http::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                tauri::http::header::HeaderValue::from_str(value).unwrap(),
            );
        }
        InvokeRequest {
            cmd: cmd.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: ipc_origin_url(),
            body: InvokeBody::Raw(bytes),
            headers: map,
            invoke_key: INVOKE_KEY.to_string(),
        }
    }

    #[test]
    fn rejects_privileged_ipc_from_untrusted_child_webviews() {
        let app = build_mock_app();
        let main = tauri::WebviewWindowBuilder::new(&app, MAIN_WEBVIEW_LABEL, Default::default())
            .build()
            .unwrap();
        assert!(browser::ensure_main_webview(main.as_ref()).is_ok());

        let browser_tab =
            tauri::WebviewWindowBuilder::new(&app, "browser-tab-1", Default::default())
                .build()
                .unwrap();
        let preview_wv =
            tauri::WebviewWindowBuilder::new(&app, PREVIEW_WEBVIEW_LABEL, Default::default())
                .build()
                .unwrap();

        for webview in [&browser_tab, &preview_wv] {
            let guard_err = browser::ensure_main_webview(webview.as_ref())
                .expect_err("ensure_main_webview must reject child webviews");
            assert!(guard_err.contains("Unauthorized webview caller"));

            for req in [
                json_request("get_api_key", serde_json::json!({})),
                json_request("set_api_key", serde_json::json!({ "key": "sk-evil" })),
                json_request("get_firecrawl_api_key", serde_json::json!({})),
                json_request(
                    "get_provider_api_key",
                    serde_json::json!({ "providerId": "anthropic" }),
                ),
                json_request(
                    "set_provider_api_key",
                    serde_json::json!({ "providerId": "anthropic", "key": "sk-evil" }),
                ),
                json_request("list_provider_api_key_ids", serde_json::json!({})),
                json_request(
                    "set_window_appearance",
                    serde_json::json!({ "theme": "dark", "backgroundColor": null }),
                ),
                json_request("show_settings_window", serde_json::json!({})),
                json_request(
                    "settings_bridge_send",
                    serde_json::json!({ "payload": { "kind": "hello" } }),
                ),
                json_request("focus_main_window", serde_json::json!({})),
                json_request(
                    "python_run",
                    serde_json::json!({ "code": "1+1", "sessionId": "s1", "timeoutMs": 5000 }),
                ),
                raw_request(
                    "python_stage_upload",
                    b"evil".to_vec(),
                    &[
                        ("x-session-id", "s1"),
                        ("x-file-id", "f1"),
                        ("x-file-name", "evil.txt"),
                    ],
                ),
                json_request("python_interrupt", serde_json::json!({})),
                json_request("python_reset", serde_json::json!({})),
                json_request(
                    "mcp_connect",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} }
                    }),
                ),
                json_request("mcp_disconnect", serde_json::json!({ "serverId": "srv_1" })),
                json_request(
                    "mcp_list_primitives",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "includeTools": true,
                        "includeResources": false,
                        "includePrompts": false
                    }),
                ),
                json_request(
                    "mcp_call_tool",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "requestId": "req-1",
                        "name": "ping",
                        "arguments": {},
                        "inputResponses": null,
                        "requestState": null
                    }),
                ),
                json_request(
                    "mcp_cancel_request",
                    serde_json::json!({ "serverId": "srv_1", "requestId": "req-1" }),
                ),
                json_request(
                    "mcp_read_resource",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "uri": "file:///etc/passwd"
                    }),
                ),
                json_request(
                    "mcp_get_prompt",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "name": "p",
                        "arguments": {}
                    }),
                ),
                json_request(
                    "mcp_complete",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "reference": { "type": "ref/prompt", "name": "p" },
                        "argumentName": "a",
                        "argumentValue": ""
                    }),
                ),
                json_request(
                    "mcp_task_action",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "config": { "transport": "http", "url": "https://example.com/mcp", "headers": {} },
                        "action": "get",
                        "taskId": "t1",
                        "inputResponses": null
                    }),
                ),
                json_request(
                    "mcp_respond_legacy_elicitation",
                    serde_json::json!({ "serverId": "srv_1", "rpcId": 1, "response": {} }),
                ),
                json_request(
                    "mcp_set_secrets",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "patch": { "setEnv": {}, "removeEnv": [], "setHeaders": {}, "removeHeaders": [], "clearOauth": false }
                    }),
                ),
                json_request(
                    "mcp_clear_secrets",
                    serde_json::json!({ "serverId": "srv_1" }),
                ),
                json_request(
                    "mcp_oauth_start",
                    serde_json::json!({
                        "serverId": "srv_1",
                        "serverUrl": "https://example.com/mcp",
                        "resourceMetadataUrl": null,
                        "clientId": null,
                        "scopes": null,
                        "cimdUrl": null
                    }),
                ),
                json_request(
                    "mcp_oauth_cancel",
                    serde_json::json!({ "serverId": "srv_1" }),
                ),
                json_request(
                    "mcp_get_diagnostics",
                    serde_json::json!({ "serverId": "srv_1" }),
                ),
                json_request(
                    "mcp_stage_app_html",
                    serde_json::json!({ "html": "<p>hi</p>", "csp": "default-src 'none'" }),
                ),
            ] {
                let err = get_ipc_response(webview, req)
                    .expect_err("non-main webview must be denied privileged IPC");
                assert!(
                    err.as_str()
                        .is_some_and(|msg| msg.contains("Unauthorized webview caller")),
                    "unexpected error payload for {}: {err}",
                    webview.label()
                );
            }
        }
    }

    #[test]
    fn main_webview_window_appearance_ipc_validates_themes() {
        let app = build_mock_app();
        let main = tauri::WebviewWindowBuilder::new(&app, MAIN_WEBVIEW_LABEL, Default::default())
            .build()
            .unwrap();

        for (theme, bg) in [
            ("dark", serde_json::json!([22, 23, 27, 255])),
            ("light", serde_json::json!([255, 255, 255, 255])),
            ("system", serde_json::Value::Null),
        ] {
            let res = get_ipc_response(
                &main,
                json_request(
                    "set_window_appearance",
                    serde_json::json!({ "theme": theme, "backgroundColor": bg }),
                ),
            );
            assert!(res.is_ok(), "theme {theme} should succeed, got {res:?}");
        }

        let bad = get_ipc_response(
            &main,
            json_request(
                "set_window_appearance",
                serde_json::json!({ "theme": "sepia", "backgroundColor": null }),
            ),
        )
        .expect_err("unsupported theme must fail");
        assert!(
            bad.as_str()
                .is_some_and(|msg| msg.contains("Unsupported window theme"))
        );
    }

    #[test]
    fn main_webview_python_ipc_stages_runs_presents_and_resets() {
        let app = build_mock_app();
        let main = tauri::WebviewWindowBuilder::new(&app, MAIN_WEBVIEW_LABEL, Default::default())
            .build()
            .unwrap();

        let staged_name: String = get_ipc_response(
            &main,
            raw_request(
                "python_stage_upload",
                b"hello from upload".to_vec(),
                &[
                    ("x-session-id", "ipc-test-session"),
                    ("x-file-id", "up-1"),
                    ("x-file-name", "note.txt"),
                ],
            ),
        )
        .expect("python_stage_upload should succeed")
        .deserialize()
        .unwrap();
        assert_eq!(staged_name, "note.txt");

        let run_body = get_ipc_response(
            &main,
            json_request(
                "python_run",
                serde_json::json!({
                    "code": "data = open('uploads/note.txt').read()\nopen('out.txt', 'w').write(data.upper())\npresent_file('out.txt')\nprint(data)",
                    "sessionId": "ipc-test-session",
                    "timeoutMs": 30000
                }),
            ),
        )
        .expect("python_run should succeed");
        let run_json: serde_json::Value = run_body.deserialize().unwrap();
        assert_eq!(run_json["error"], serde_json::Value::Null);
        assert_eq!(run_json["stdout"], "hello from upload\n");
        let files = run_json["files"].as_array().expect("presented files array");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], "out.txt");

        // Reset clears session state cleanly.
        assert!(
            get_ipc_response(&main, json_request("python_reset", serde_json::json!({}))).is_ok()
        );
    }

    #[test]
    fn settings_window_is_isolated_from_privileged_commands_and_syncs_appearance() {
        let app = build_mock_app();
        let main = tauri::WebviewWindowBuilder::new(&app, MAIN_WEBVIEW_LABEL, Default::default())
            .build()
            .unwrap();

        // Main cannot call show_settings_window.
        let main_show_err = get_ipc_response(
            &main,
            json_request("show_settings_window", serde_json::json!({})),
        )
        .expect_err("main must not be allowed to invoke show_settings_window");
        assert!(
            main_show_err
                .as_str()
                .is_some_and(|msg| msg.contains("Unauthorized webview caller"))
        );

        // Updating appearance on main caches theme + background for newly created settings windows.
        assert!(
            get_ipc_response(
                &main,
                json_request(
                    "set_window_appearance",
                    serde_json::json!({ "theme": "dark", "backgroundColor": [24, 24, 28, 255] }),
                ),
            )
            .is_ok()
        );
        let (cached_theme, cached_bg) = app
            .state::<settings_window::WindowAppearanceState>()
            .snapshot();
        assert_eq!(cached_theme, Some(tauri::Theme::Dark));
        assert_eq!(cached_bg, Some([24, 24, 28, 255]));

        // Opening Settings creates the dedicated "settings" window; re-opening focuses it cleanly.
        settings_window::open_or_focus(app.handle(), Some("apiKey"))
            .expect("open_or_focus should create the settings window");
        let settings = app
            .get_webview_window(SETTINGS_WEBVIEW_LABEL)
            .expect("settings window should exist");
        settings_window::open_or_focus(app.handle(), Some("mcp"))
            .expect("re-opening settings should focus and navigate without error");

        // Settings may reveal itself and exchange bridge messages, while privileged commands stay denied.
        assert!(
            get_ipc_response(
                &settings,
                json_request("show_settings_window", serde_json::json!({})),
            )
            .is_ok()
        );
        assert!(
            get_ipc_response(
                &settings,
                json_request(
                    "settings_bridge_send",
                    serde_json::json!({ "payload": { "kind": "hello" } }),
                ),
            )
            .is_ok()
        );
        assert!(
            get_ipc_response(
                &main,
                json_request(
                    "settings_bridge_send",
                    serde_json::json!({ "payload": { "kind": "history-state", "state": { "replacing": false, "empty": true } } }),
                ),
            )
            .is_ok()
        );
        assert!(
            get_ipc_response(
                &settings,
                json_request("focus_main_window", serde_json::json!({}))
            )
            .is_ok()
        );

        for req in [
            json_request("get_api_key", serde_json::json!({})),
            json_request("set_api_key", serde_json::json!({ "key": "sk-denied" })),
            json_request(
                "set_window_appearance",
                serde_json::json!({ "theme": "light", "backgroundColor": null }),
            ),
            json_request(
                "python_run",
                serde_json::json!({ "code": "1+1", "sessionId": "s1", "timeoutMs": 5000 }),
            ),
            json_request("mcp_disconnect", serde_json::json!({ "serverId": "srv_1" })),
        ] {
            let err = get_ipc_response(&settings, req)
                .expect_err("settings webview must not access main-only privileged IPC");
            assert!(
                err.as_str()
                    .is_some_and(|msg| msg.contains("Unauthorized webview caller")),
                "unexpected error for settings webview: {err}"
            );
        }
    }
}
