# Production Readiness Gap Report

Snapshot of what is verified and what remains for public distribution of `deepseek-chat` (`0.4.0+`).

## Verified baseline

- **Static, architectural, and unit checks**: `pnpm format:check`, `pnpm type`, `pnpm lint` (0 warnings/errors), `pnpm check:dag` (Clean-Slate Architecture DAG, Depth-2 kernel purity and cell isolation, Tier-`1c` contract scoping, and S1–S5 ownership across 12 slices and 6 libs), `pnpm check:ipc` (Rust ↔ TS command, event, and shared policy parity), `pnpm check:design` (142+ semantic tokens, 40+ WCAG 2.2 AA contrast pairs in light & dark), `pnpm test` (358+ tests across 109+ suites), `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test --manifest-path src-tauri/Cargo.toml`, and `plutil -lint` on `src-tauri/Info.plist` and `src-tauri/Entitlements.plist`.
- **Desktop packaging, signing, notarization, and auto-updates**: `src-tauri/tauri.conf.json` configures `productName: "DeepSeek"` (`DeepSeek.app`), `bundle.macOS.hardenedRuntime: true`, `src-tauri/Info.plist` (`NSMicrophoneUsageDescription`, `SUFeedURL`, `SUPublicEDKey`), and `src-tauri/Entitlements.plist`. `.github/workflows/release.yml` builds universal macOS `.app` and `.dmg` bundles, signs, notarizes, staples, generates Sparkle 2 EdDSA-signed `appcast.xml` + `.zip` archives, and publishes GitHub Releases. Live Sparkle auto-update continuity has been verified end-to-end (`v0.3.1` → `v0.4.0`).
- **Core hardening completed**: Private `0600` desktop API key storage (`api-key` and `firecrawl-api-key`) with legacy Keychain migration (`src-tauri/src/lib.rs`), WebView CSP (`src-tauri/tauri.conf.json`), native browser SSRF/localhost and IPv6/IPv4-mapped IPv6 guards (`src-tauri/src/browser.rs`, `slices/browser/`), local Rust web scraper with SSRF protection and offscreen WebView fallback (`src-tauri/src/scraper.rs`), isolated `ds-preview://` file preview webview (`src-tauri/src/preview.rs`), OS-sandboxed native CPython (`src-tauri/src/python_sandbox.rs`) and serialized Pyodide worker (`slices/python/`), custom context menus and native browser/system menu suppression across main UI and HTML/PDF preview (`libs/ui`, `app/contextMenu.ts`, `src-tauri/src/preview.rs`), ZIP entry/total size caps (`slices/history-backup/`), React error boundaries (`app/AppErrorBoundary.tsx`), and default non-streaming REST timeouts.

## Remaining gaps

### 1. End-to-end desktop coverage

- **No automated desktop E2E tests**: Tauri IPC commands, native menu events, Sparkle integration, and native browser/preview child webviews are verified via Rust unit tests, TS boundary tests over fakes, and manual desktop testing rather than automated WebDriver E2E tests.

### 2. Cross-platform release packaging

- **Windows & Linux CI bundles**: Signed universal macOS installers and Sparkle updates are automated in CI; Windows and Linux currently require building from source.
