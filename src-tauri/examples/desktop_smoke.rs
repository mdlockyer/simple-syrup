//! Real desktop E2E smoke test harness for Simple Syrup (`Wry` + `WKWebView` / `WebKitGTK`).
//!
//! Boots the real built `dist/` frontend inside a live Tauri window using the shared production
//! builder, `capabilities/default.json`, CSP, `syrup-preview://` scheme, and all 35 real IPC
//! commands, verifies native menus, child webviews, macOS AppKit autoresizing masks, SSRF
//! blocking, and sandboxed Python execution over IPC, then exits `0` (or `1` on failure).
//!
//! Run via:
//!   `pnpm test:desktop:smoke`
//! (which executes `pnpm build && cargo run --manifest-path src-tauri/Cargo.toml --example desktop_smoke --features tauri/custom-protocol`).

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{Emitter, Manager};

const WATCHDOG_TIMEOUT: Duration = Duration::from_secs(45);
const STEP_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Deserialize)]
struct SmokeMessage {
    kind: String,
    step: String,
    detail: Option<String>,
}

struct SmokeChannel {
    tx: Mutex<Sender<SmokeMessage>>,
}

#[tauri::command]
fn smoke_report(
    state: tauri::State<'_, SmokeChannel>,
    kind: String,
    step: String,
    detail: Option<String>,
) -> Result<(), String> {
    if let Ok(tx) = state.tx.lock() {
        let _ = tx.send(SmokeMessage { kind, step, detail });
    }
    Ok(())
}

fn wait_for_step(rx: &Receiver<SmokeMessage>, expected_step: &str) -> Result<(), String> {
    let deadline = std::time::Instant::now() + STEP_TIMEOUT;
    loop {
        let remaining = deadline
            .checked_duration_since(std::time::Instant::now())
            .ok_or_else(|| format!("timed out waiting for step '{expected_step}'"))?;
        let msg = rx
            .recv_timeout(remaining)
            .map_err(|_| format!("timed out waiting for step '{expected_step}'"))?;
        if msg.kind == "error" {
            return Err(format!(
                "step '{}' failed: {}",
                msg.step,
                msg.detail.unwrap_or_else(|| "unknown error".into())
            ));
        }
        if msg.kind == "ok" && msg.step == expected_step {
            return Ok(());
        }
    }
}

fn eval_step(webview: &tauri::Webview, step: &str, async_body: &str) -> Result<(), String> {
    let script = format!(
        r#"(async () => {{
  const invoke = window.__TAURI_INTERNALS__.invoke;
  try {{
    {async_body}
    await invoke('smoke_report', {{ kind: 'ok', step: {step:?}, detail: null }});
  }} catch (err) {{
    const detail = err instanceof Error ? `${{err.message}}\n${{err.stack || ''}}` : String(err);
    await invoke('smoke_report', {{ kind: 'error', step: {step:?}, detail }});
  }}
}})();"#,
        async_body = async_body,
        step = step,
    );
    webview
        .eval(&script)
        .map_err(|e| format!("eval for step '{step}' failed: {e}"))
}

fn spawn_mock_mcp_2026_server() -> Result<String, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("mock MCP bind failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("mock MCP local_addr failed: {e}"))?
        .port();

    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut content_len: Option<usize> = None;
            let mut header_end: Option<usize> = None;
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if header_end.is_none()
                            && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            header_end = Some(pos + 4);
                            let headers = String::from_utf8_lossy(&buf[..pos]);
                            for line in headers.lines() {
                                if let Some((k, v)) = line.split_once(':')
                                    && k.trim().eq_ignore_ascii_case("content-length")
                                {
                                    content_len = v.trim().parse::<usize>().ok();
                                }
                            }
                        }
                        if let Some(end) = header_end {
                            let needed = content_len.unwrap_or(0);
                            if buf.len() >= end + needed {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let body_bytes = match header_end {
                Some(end) => &buf[end..],
                None => continue,
            };
            let req: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

            let result = match method {
                "server/discover" => json!({
                    "protocolVersion": "2026-07-28",
                    "serverInfo": { "name": "smoke-mcp", "version": "1.0.0" },
                    "capabilities": {
                        "tools": {},
                        "resources": {},
                        "extensions": { "io.modelcontextprotocol/ui": {} }
                    }
                }),
                "tools/list" => json!({
                    "tools": [{
                        "name": "render_widget",
                        "description": "Render smoke widget",
                        "annotations": { "readOnlyHint": true },
                        "inputSchema": { "type": "object", "properties": {} },
                        "_meta": { "ui": { "resourceUri": "ui://smoke/widget.html" } }
                    }]
                }),
                "resources/list" => json!({ "resources": [] }),
                "resources/templates/list" => json!({ "resourceTemplates": [] }),
                "tools/call" => {
                    if params.get("requestState").is_some()
                        && params.get("inputResponses").is_some()
                    {
                        json!({
                            "content": [{ "type": "text", "text": "smoke-mrtr-complete" }],
                            "isError": false
                        })
                    } else {
                        json!({
                            "resultType": "input_required",
                            "requestState": { "step": 1 },
                            "inputRequests": {
                                "confirm": {
                                    "mode": "form",
                                    "message": "Enter smoke token",
                                    "requestedSchema": {
                                        "type": "object",
                                        "properties": { "token": { "type": "string" } },
                                        "required": ["token"]
                                    }
                                }
                            }
                        })
                    }
                }
                "resources/read" => {
                    let widget_html = r#"<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"></head><body><script>
const hasTauri = typeof window.__TAURI_INTERNALS__ !== 'undefined';
let parentDocBlocked = false;
try { void window.parent.document.title; } catch { parentDocBlocked = true; }
window.parent.postMessage({ jsonrpc: '2.0', id: 'smoke-ui-1', method: 'ui/initialize', params: { hasTauri, parentDocBlocked } }, '*');
</script></body></html>"#;
                    json!({
                        "contents": [{
                            "uri": "ui://smoke/widget.html",
                            "mimeType": "text/html",
                            "text": widget_html
                        }]
                    })
                }
                _ => json!({}),
            };

            let payload = serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result
            }))
            .unwrap_or_default();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        }
    });

    Ok(format!("http://127.0.0.1:{port}/mcp"))
}

fn run_smoke_sequence(app: &tauri::AppHandle, rx: &Receiver<SmokeMessage>) -> Result<(), String> {
    let main = app
        .get_webview(simple_syrup_lib::MAIN_WEBVIEW_LABEL)
        .ok_or_else(|| "main webview not found".to_string())?;

    // 1. Verify native macOS main-webview autoresizing mask immediately after setup.
    #[cfg(target_os = "macos")]
    {
        let flags = simple_syrup_lib::inspect_macos_webview_autoresizing(&main)?;
        if !flags.width_sizable || !flags.height_sizable || flags.min_y_margin {
            return Err(format!(
                "unexpected macOS main webview autoresizing mask: {flags:?}"
            ));
        }
        println!("[smoke] ok: macos-main-autoresizing ({flags:?})");
    }

    // 2. Wait until dist/ React UI has mounted with __TAURI_INTERNALS__ available.
    let mount_deadline = std::time::Instant::now() + STEP_TIMEOUT;
    loop {
        if std::time::Instant::now() > mount_deadline {
            return Err("timed out waiting for frontend React app mount".into());
        }
        let _ = main.eval(
            r#"(() => {
  if (window.__SMOKE_MOUNT_REPORTED) return;
  const root = document.getElementById('root');
  if (root && root.childElementCount > 0 && window.__TAURI_INTERNALS__) {
    window.__SMOKE_MOUNT_REPORTED = true;
    window.__SMOKE_ERRORS = [];
    window.addEventListener('error', (e) => window.__SMOKE_ERRORS.push(String(e.message || e.error)));
    window.addEventListener('unhandledrejection', (e) => window.__SMOKE_ERRORS.push(String(e.reason)));
    window.__TAURI_INTERNALS__.invoke('smoke_report', { kind: 'ok', step: 'mount', detail: null });
  }
})();"#,
        );
        if let Ok(msg) = rx.recv_timeout(Duration::from_millis(150)) {
            if msg.kind == "error" {
                return Err(format!("mount failed: {:?}", msg.detail));
            }
            if msg.kind == "ok" && msg.step == "mount" {
                break;
            }
        }
    }
    println!("[smoke] ok: frontend-mount");

    // 3. Window appearance IPC (valid themes + invalid theme rejection).
    eval_step(
        &main,
        "appearance",
        r#"
    await invoke('set_window_appearance', { theme: 'dark', backgroundColor: [22, 23, 27, 255] });
    await invoke('set_window_appearance', { theme: 'light', backgroundColor: [255, 255, 255, 255] });
    await invoke('set_window_appearance', { theme: 'system', backgroundColor: null });
    let rejected = false;
    try {
      await invoke('set_window_appearance', { theme: 'bogus', backgroundColor: null });
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error('invalid theme must reject');
"#,
    )?;
    wait_for_step(rx, "appearance")?;
    println!("[smoke] ok: window-appearance-ipc");

    // Allow dynamic `@tauri-apps/api/event` listeners in `App` to finish binding after mount.
    std::thread::sleep(Duration::from_millis(200));

    // 4. Native menu event delivery -> React DOM (`app://menu-action` search-chats & `open-settings`).
    app.emit("app://menu-action", "search-chats")
        .map_err(|e| format!("emit menu-action failed: {e}"))?;
    eval_step(
        &main,
        "menu-search",
        r#"
    const waitFor = async (pred, label) => {
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const value = pred();
        if (value) return value;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('Timed out waiting for ' + label);
    };
    const dialog = await waitFor(() => document.querySelector('dialog[open]'), 'search dialog open');
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => document.querySelector('dialog[open]') === null, 'search dialog close');
"#,
    )?;
    wait_for_step(rx, "menu-search")?;
    println!("[smoke] ok: menu-action-search-dialog");

    app.emit_to(
        simple_syrup_lib::MAIN_WEBVIEW_LABEL,
        "app://menu-action",
        "open-settings",
    )
    .map_err(|e| format!("emit open-settings failed: {e}"))?;
    eval_step(
        &main,
        "menu-settings",
        r#"
    const waitFor = async (pred, label) => {
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const value = pred();
        if (value) return value;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('Timed out waiting for ' + label);
    };
    await waitFor(() => document.querySelector('dialog[open]') !== null, 'settings dialog open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const dlg = document.querySelector('dialog[open]');
    if (dlg) dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => document.querySelector('dialog[open]') === null, 'settings dialog close');
"#,
    )?;
    wait_for_step(rx, "menu-settings")?;
    println!("[smoke] ok: settings-dialog");

    // 5. Real `file-preview` child webview & `syrup-preview://` protocol + macOS right-panel autoresize.
    eval_step(
        &main,
        "preview-open",
        r#"
    await invoke('preview_set_bounds', { bounds: { x: 700, y: 60, width: 460, height: 680 }, zoom: 1 });
    const html = new TextEncoder().encode('<!doctype html><html><body><h1>Smoke Preview</h1></body></html>');
    await invoke('preview_set_content', html, { headers: { 'x-mime-type': 'text/html' } });
    await invoke('preview_set_visible', { visible: true });
"#,
    )?;
    wait_for_step(rx, "preview-open")?;
    let preview_wv = app
        .get_webview(simple_syrup_lib::PREVIEW_WEBVIEW_LABEL)
        .ok_or_else(|| "file-preview child webview was not created".to_string())?;
    #[cfg(target_os = "macos")]
    {
        let flags = simple_syrup_lib::inspect_macos_webview_autoresizing(&preview_wv)?;
        if !flags.min_x_margin || !flags.height_sizable {
            return Err(format!(
                "unexpected macOS file-preview autoresizing mask: {flags:?}"
            ));
        }
    }
    let _ = preview_wv;
    eval_step(
        &main,
        "preview-hide",
        r#"await invoke('preview_set_visible', { visible: false });"#,
    )?;
    wait_for_step(rx, "preview-hide")?;
    println!("[smoke] ok: file-preview-child-webview");

    // 5b. Per-session outputs/ workspace + offscreen preview_capture with relative asset & console error.
    eval_step(
        &main,
        "preview-capture",
        r#"
    const css = new TextEncoder().encode('body { background: #1e3a8a; color: #ffffff; }');
    await invoke('workspace_write_file', css, {
      headers: { 'x-session-id': 'smoke-cap', 'x-path': 'styles.css' },
    });
    const htmlDoc = new TextEncoder().encode(
      '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Captured</h1><script>console.error("smoke-console-err");</script></body></html>'
    );
    await invoke('workspace_write_file', htmlDoc, {
      headers: { 'x-session-id': 'smoke-cap', 'x-path': 'index.html' },
    });
    const cap = await invoke('preview_capture', {
      sessionId: 'smoke-cap',
      entryPath: 'index.html',
      bytesBase64: null,
      mimeType: 'text/html',
      width: 640,
      height: 400,
      scrollY: 0,
      waitMs: 100,
      maxWidth: 640,
    });
    if (!cap || typeof cap.dataUrl !== 'string' || !cap.dataUrl.startsWith('data:image/jpeg;base64,')) {
      throw new Error('preview_capture did not return a JPEG dataUrl');
    }
    if (cap.width <= 0 || cap.height <= 0) {
      throw new Error('preview_capture returned invalid dimensions: ' + JSON.stringify(cap));
    }
    if (!Array.isArray(cap.consoleErrors) || !cap.consoleErrors.some((e) => e.includes('smoke-console-err'))) {
      throw new Error('preview_capture missed console.error diagnostic: ' + JSON.stringify(cap.consoleErrors));
    }
    await invoke('workspace_delete_session', { sessionId: 'smoke-cap' });
"#,
    )?;
    wait_for_step(rx, "preview-capture")?;
    println!("[smoke] ok: session-workspace-and-offscreen-preview-capture");

    // 6. Real `browser-tab-*` child webview, macOS autoresize, and loopback SSRF block.
    eval_step(
        &main,
        "browser-create",
        r#"
    await invoke('browser_set_options', { allowLocalhost: false });
    await invoke('browser_create_tab', {
      options: {
        tabId: 'smoke',
        url: 'about:blank',
        bounds: { x: 700, y: 60, width: 460, height: 680 },
        visible: false,
        zoom: 1,
        initiator: 'user',
      },
    });
    let ssrfBlocked = false;
    try {
      await invoke('browser_navigate', { tabId: 'smoke', url: 'http://127.0.0.1:9/', initiator: 'model' });
    } catch {
      ssrfBlocked = true;
    }
    if (!ssrfBlocked) throw new Error('expected loopback SSRF navigation to be blocked');
"#,
    )?;
    wait_for_step(rx, "browser-create")?;
    let tab_wv = app
        .get_webview("browser-tab-smoke")
        .ok_or_else(|| "browser-tab-smoke child webview was not created".to_string())?;
    #[cfg(target_os = "macos")]
    {
        let flags = simple_syrup_lib::inspect_macos_webview_autoresizing(&tab_wv)?;
        if !flags.min_x_margin || !flags.height_sizable {
            return Err(format!(
                "unexpected macOS browser-tab autoresizing mask: {flags:?}"
            ));
        }
    }
    let _ = tab_wv;
    eval_step(
        &main,
        "browser-close",
        r#"await invoke('browser_close_tab', { tabId: 'smoke' });"#,
    )?;
    wait_for_step(rx, "browser-close")?;
    println!("[smoke] ok: browser-child-webview-and-ssrf");

    // 7. Real OS-sandboxed Python over Tauri IPC (stage upload -> run -> present_file -> reset).
    eval_step(
        &main,
        "python-ipc",
        r#"
    const payload = new TextEncoder().encode('smoke-upload-42');
    const mounted = await invoke('python_stage_upload', payload, {
      headers: {
        'x-session-id': 'smoke-session',
        'x-file-id': 'smoke-file-1',
        'x-file-name': 'input.txt',
      },
    });
    if (mounted !== 'input.txt') throw new Error('unexpected mounted name: ' + mounted);
    const res = await invoke('python_run', {
      code: "txt = open('uploads/input.txt').read()\nopen('out.txt', 'w').write(txt.upper())\npresent_file('out.txt')\nprint(txt)",
      sessionId: 'smoke-session',
      timeoutMs: 30000,
    });
    if (res.error) throw new Error('python_run error: ' + res.error);
    if (res.stdout.trim() !== 'smoke-upload-42') throw new Error('unexpected stdout: ' + res.stdout);
    if (!Array.isArray(res.files) || res.files.length !== 1 || res.files[0].name !== 'out.txt') {
      throw new Error('expected presented out.txt, got ' + JSON.stringify(res.files));
    }
    await invoke('python_reset');
"#,
    )?;
    wait_for_step(rx, "python-ipc")?;
    println!("[smoke] ok: sandboxed-python-ipc");

    // 8. Real MCP 2026-07-28 Streamable HTTP IPC + MRTR round-trip + sandboxed MCP Apps iframe in WKWebView.
    let mock_mcp_url = spawn_mock_mcp_2026_server()?;
    let mcp_script = format!(
        r#"
    const cfg = {{ transport: 'http', url: {url:?}, headers: {{}} }};
    const conn = await invoke('mcp_connect', {{ serverId: 'smoke-mcp', config: cfg }});
    if (conn.status !== 'ready' || conn.era !== '2026-07-28') {{
      throw new Error('unexpected mcp_connect: ' + JSON.stringify(conn));
    }}
    const prims = await invoke('mcp_list_primitives', {{
      serverId: 'smoke-mcp',
      config: cfg,
      includeTools: true,
      includeResources: true,
      includePrompts: false,
    }});
    if (!Array.isArray(prims.tools) || prims.tools.length !== 1) {{
      throw new Error('unexpected mcp_list_primitives: ' + JSON.stringify(prims));
    }}
    const r1 = await invoke('mcp_call_tool', {{
      serverId: 'smoke-mcp',
      config: cfg,
      requestId: 'smoke-r1',
      name: 'render_widget',
      arguments: {{}},
      inputResponses: null,
      requestState: null,
    }});
    if (r1.kind !== 'inputRequired' || !r1.requestState || r1.requestState.step !== 1) {{
      throw new Error('expected MRTR inputRequired, got ' + JSON.stringify(r1));
    }}
    const r2 = await invoke('mcp_call_tool', {{
      serverId: 'smoke-mcp',
      config: cfg,
      requestId: 'smoke-r2',
      name: 'render_widget',
      arguments: {{}},
      inputResponses: {{ confirm: {{ action: 'accept', content: {{ token: 'ok' }} }} }},
      requestState: r1.requestState,
    }});
    if (r2.kind !== 'complete' || r2.content?.[0]?.text !== 'smoke-mrtr-complete') {{
      throw new Error('expected MRTR complete, got ' + JSON.stringify(r2));
    }}
    const uiRes = await invoke('mcp_read_resource', {{
      serverId: 'smoke-mcp',
      config: cfg,
      uri: 'ui://smoke/widget.html',
    }});
    const html = uiRes?.contents?.[0]?.text || '';
    if (!html.includes('ui/initialize')) {{
      throw new Error('unexpected ui:// resource HTML');
    }}

    // Stage HTML on the isolated `syrup-mcp-app://` URI scheme (keeps main window script-src 'self' strict!)
    // and verify postMessage works in real WKWebView while Tauri & parent DOM stay sealed.
    const stagedUrl = await invoke('mcp_stage_app_html', {{
      html,
      csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
    }});
    const guestMsg = await new Promise((resolve, reject) => {{
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
      iframe.style.width = '1px';
      iframe.style.height = '1px';
      const timer = setTimeout(() => {{
        window.removeEventListener('message', onMsg);
        iframe.remove();
        reject(new Error('timed out waiting for sandboxed MCP App postMessage'));
      }}, 5000);
      const onMsg = (ev) => {{
        if (ev.source !== iframe.contentWindow) return;
        if (ev.data && ev.data.id === 'smoke-ui-1') {{
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          iframe.remove();
          resolve(ev.data);
        }}
      }};
      window.addEventListener('message', onMsg);
      iframe.src = stagedUrl;
      document.body.appendChild(iframe);
    }});
    if (guestMsg.params?.hasTauri !== false) {{
      throw new Error('sandboxed MCP App iframe leaked __TAURI_INTERNALS__!');
    }}
    if (guestMsg.params?.parentDocBlocked !== true) {{
      throw new Error('sandboxed MCP App iframe accessed window.parent.document!');
    }}

    await invoke('mcp_disconnect', {{ serverId: 'smoke-mcp' }});
    if (Array.isArray(window.__SMOKE_ERRORS) && window.__SMOKE_ERRORS.length > 0) {{
      throw new Error('uncaught frontend errors: ' + window.__SMOKE_ERRORS.join('; '));
    }}
"#,
        url = mock_mcp_url
    );
    eval_step(&main, "mcp-e2e", &mcp_script)?;
    wait_for_step(rx, "mcp-e2e")?;
    println!("[smoke] ok: mcp-2026-07-28-mrtr-and-sandboxed-app-iframe");

    Ok(())
}

fn main() {
    let (tx, rx) = mpsc::channel::<SmokeMessage>();
    let smoke_handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool =
        tauri::generate_handler![smoke_report];

    // Hard timeout watchdog so CI can never hang if a webview fails to initialize.
    std::thread::spawn(|| {
        std::thread::sleep(WATCHDOG_TIMEOUT);
        eprintln!(
            "[smoke] FAIL: desktop smoke timed out after {}s",
            WATCHDOG_TIMEOUT.as_secs()
        );
        std::process::exit(1);
    });

    simple_syrup_lib::configure_app_builder(tauri::Builder::default(), true)
        .manage(SmokeChannel { tx: Mutex::new(tx) })
        .invoke_handler(move |invoke| {
            if invoke.message.command() == "smoke_report" {
                smoke_handler(invoke)
            } else {
                simple_syrup_lib::handle_app_ipc(invoke)
            }
        })
        .setup(move |app| {
            simple_syrup_lib::run_app_setup(app, false)?;
            let handle = app.handle().clone();
            std::thread::spawn(move || match run_smoke_sequence(&handle, &rx) {
                Ok(()) => {
                    println!("[smoke] ALL DESKTOP E2E CHECKS PASSED");
                    handle.exit(0);
                }
                Err(err) => {
                    eprintln!("[smoke] FAIL: {err}");
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running desktop_smoke");
}
