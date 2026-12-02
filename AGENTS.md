# Architecture: Clean-Slate Architecture (CSA) — TypeScript, React + Tauri

Standard: [`docs/clean-slate-architecture/README.md`](docs/clean-slate-architecture/README.md)
(pinned submodule; upstream kernel:
[`docs/clean-slate-architecture/AGENTS.md`](docs/clean-slate-architecture/AGENTS.md)). Tiers, top to
bottom: `app/` → `slices/*` → `libs/*` (including Tier-`1c` opt-in contracts) → `spine/`.
`src-tauri/` is the native OS host adapted into ports in `app/`. See
[`docs/ssa-architecture.md`](docs/ssa-architecture.md) for the full 11-slice Human Engineering
Standard, capability contracts, and CI gate matrix.

## Commands

- Populate the CSA spec submodule on fresh clones/worktrees:
  `git submodule update --init docs/clean-slate-architecture`
- Sync upstream CSA authoring rules into `AGENTS.md` after bumping the submodule: `pnpm sync:agents`
- Verify `AGENTS.md` / `CLAUDE.md` sync with the pinned CSA submodule: `pnpm check:agents`
- Test one slice: `node --import ./scripts/test-loader.mjs --test 'slices/<target>/tests/**/*.test.ts'`
- Test one library: `node --import ./scripts/test-loader.mjs --test 'libs/<target>/tests/**/*.test.ts'`
- Test the spine: `node --import ./scripts/test-loader.mjs --test 'spine/tests/**/*.test.ts'`
- Test app wiring & CSA proofs: `node --import ./scripts/test-loader.mjs --test 'app/tests/**/*.test.ts'`
- Verify DAG, Depth-2 purity/cells, `[ENTRY-HYGIENE]`, & S1–S5: `pnpm check:dag`
- Verify Rust ↔ TS IPC commands, events, & shared policy parity: `pnpm check:ipc`
- Verify design tokens, `@layer` boundaries, & WCAG AA contrast: `pnpm check:design`
- Live dev workbench: `pnpm dev:ssa`
- Format: `pnpm -s oxfmt --write <paths>` (no semicolons, single quotes, width 100)
- Full pre-commit gate:
  `pnpm -s type && pnpm -s test && pnpm -s lint && pnpm -s check:agents && pnpm -s check:dag && pnpm -s check:ipc && pnpm -s check:design && pnpm -s format:check && pnpm -s build`

<!-- csa-kernel:start -->
<!-- Synced from docs/clean-slate-architecture/AGENTS.md (CSA v1.1.0) — do not edit manually; run `python3 docs/clean-slate-architecture/scripts/sync-agents.py`. -->
## Authoring Rules
- Code isolation != feature isolation: Zero cross-slice imports controls code dependencies, never product collaboration. Default to top-down composition, typed ports, UI slot inversion, and open Capability registries in app/; use an EventLog only for genuine multi-surface fan-out (never polling loops, NotificationCenter domain buses, or static service locators). If peer slices sync duplicate models or trade back-and-forth callbacks through app/, merge them into one slice; never disguise a horizontal UI/engine layer or God-settings screen as a slice.
- Working set and Depth-2 cells: Scope tasks to spine/ + slices/<target>/ (SPEC.md, src/, tests/). Keep slices <= ~2.5k LOC flat in src/. Above ~2.5k LOC (or to isolate a heavy SDK), sub-seal once at Depth 2: kernel/ (shared pure types + state, zero I/O) <- cells/<cell>/ (direct kernel/ import, zero internal ports/DTOs/mini-EventLogs, zero peer-cell imports) <- thin src/ facade (sole target visible to app/). Touch app/ only for factory composition, routing, slots, or upstream policy/context gateways—never domain formatting, gating, or callback switchboards.
- Spine and opt-in libs: Keep spine/ports, spine/design (tokens, theme, and i18n only), and optional spine/runtime 100% domain-blind. Put shared UI kits, domain-free libraries, and host-only DTOs in opt-in libs/ packages forbidden to non-participating slices, and test fakes in dev-only test-support. If using spine/facts/, name facts in the producer's past-tense domain and compile only with >= 2 non-test modules. Duplicate small local helpers over growing spine/.
- Single state owner and runtime: Every piece of mutable truth has one owner—never maintain writable shadow copies across slices or processes. Use Profile 1 (optional KeyedStickyStore) for multi-surface reactive UI apps, and Profile 2 (synchronous ports + canonical host stream, or discrete facts + read-only disk projections) for embedded engines, harnesses, servers, and CLIs. Every slice is factory-scoped with dispose(), zero module-level singletons, and zero ambient OS globals.
- Kernels, specs, and loud errors: Separate behavioral invariants from tunable parameters in SPEC.md and prune superseded clauses. Model lifecycles and provenance with explicit sum types (zero boolean flag soup, string punctuation, or type escape hatches). Keep stateless work as plain functions; for stateful/async slices, put 100% of mutable state in a private(set) synchronous kernel (step for refusable commands, record for events) with zero discarded results (try? / _ =), zero shadow caches or re-entrancy booleans in runners/views, mid-stack UI callbacks only reporting into the kernel, and zero bare catch {} blocks.
- Verification and escalation: Test only outer slice boundaries in slices/<target>/tests/ (public package entrypoint + test-support fakes; zero per-cell harnesses, zero internal mocks, zero ../src or @testable imports) and cross-slice guarantees + multi-instance isolation in app/tests/. Write assertions and randomized invariants from SPEC.md + spine/ + entrypoint types and confirm they fail on a stub or bug before editing src/. If SPEC.md, spine/, and tests/ conflict, STOP and escalate; never weaken assertions.
- Subtraction-first refactoring (no compliance theater): Never wrap tangled code in pass-through callbacks or move domain glue into app/ just to pass check-dag, and never leave a legacy store alive beside a new slice behind a two-way sync bridge. Every refactor or port cutover must delete duplicate state owners, shadow flags, or legacy modules—or wipe src/* (and cells/*) to regenerate cleanly from locked SPEC.md + tests/.
<!-- csa-kernel:end -->

## Repo-Specific Rules

- **TypeScript + Tauri CSA mapping:** Collaborate through `app/runtime.ts`, `ToolCapability` / `ToolRegistry` (`libs/tools`), and `EventLog` (`spine/runtime`). Larger stateful slices (`browser`, `conversations`) use Depth-2 pure `kernel/` (zero React/Zustand/IDB/CSS/I/O) ← `cells/<name>/` (direct `kernel/index.js` import) ← thin `src/` facade; opt-in Tier-`1c` contracts (`libs/chat-archive-contract`) stay strictly allowlisted, test fakes live in `@deepseek-chat/test-support`, and slices export factory-scoped `create*Slice` with `dispose()` (zero module-level Zustand stores, IndexedDB handles, `lateBindings`, or shadow `panelOpen`, and never advancing sync caches before host IPC succeeds) `[why: maps the upstream CSA kernel onto deepseek-chat's pnpm/React/Tauri workspace and boundary test harness (fake-indexeddb + t=0 invariants)]`.
- **No middot (`·`) separators in UI copy** `[why: middots mask missing hierarchy or low-value telemetry; drop noise, write one natural phrase, or use distinct layout slots]`.
- **Static prompt layers & `docs/prompting-harness.md` (zero em dashes)** `[why: preserves Anthropic/DeepSeek KV-cache prefix reuse and consistent human-voiced tool prompts; update matching prompt layers whenever tools, surfaces, or sandbox rules change]`.
- **Slice-owned `chat-demo:*` storage keys & settings** `[why: keeps optional slices 1-line removable with zero orphaned keys or settings rows; production app/ never renders SettingRow directly and owns only chat-demo:browser-panel-width]`.
- **Rust ↔ TS IPC & policy parity (`pnpm check:ipc`)** `[why: catches drifted Tauri command names, event payloads, or shared tab/sandbox caps across the Rust/TS boundary before runtime]`.
- **Zero type or hook escape hatches (`any`, `as unknown as`, skipped hooks, broad `eslint-disable`)** `[why: blocks silent type and React-hook rot across multi-commit agent maintenance]`.
