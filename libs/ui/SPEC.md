# SPEC: `libs/ui` (Sealed Domain-Blind Component Kit)

## Purpose

Zero-dependency, domain-blind React component kit implementing the semantic token system in
`spine/design/tokens.css`. Every slice, UI library, and the App Shell consumes `@simple-syrup/lib-ui`
through its single `.` export. Zero domain nouns, zero slice imports, and zero global mutable UI
singletons; designed for clean-slate regeneration from this `SPEC.md`, `spine/`, and `libs/ui/tests/`.

## Public Entrypoint (`@simple-syrup/lib-ui`)

| Category                | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Runtime & Provider**  | `UiProvider`, `createOverlayCoordinator`, `createNoticeBus`, `createContextMenuCoordinator`, `useOverlayPort`, `useOverlayLock`, `useUiNotice`, `useContextMenu`, `useContextMenuCoordinator`, `useEditAction`, `useIsMobile`, `usePresence`, `copyText`, `copyImageFromSrc`, `runDomEditAction`, `computeAnchoredPosition`, `computeContextMenuPosition`, `resolveEditableMenuState`, `findEditableTarget`, `describeEditableTarget`, `getSelectionWithin`, `normalizeContextMenuOptions`, `useAnchoredPosition`, `useDismiss`, `useDelayedOpen`, `VIEWPORT_PADDING` |
| **Actions**             | `Button`, `LinkButton`, `IconButton`, `Chip`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Inputs & Selection**  | `TextField`, `PasswordField`, `TextAreaField`, `Select`, `Switch`, `DetentSlider`, `SegmentedControl`, `RadioCardGroup`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Overlays & Floating** | `Dialog`, `Popover`, `MorphMenu`, `MenuRow`, `focusMenuRow`, `handleMenuRowKey`, `Menu`, `ContextMenuHost`, `PanelTitleMenu`, `Tooltip`, `HoverCard`, `ToastViewport`                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Navigation & Motion** | `Minimap`, `readingLineY`, `sectionAt`, `measureSectionTops`, `sectionAtReadingLine`, `createReaderScroll`, `createAutoFollowScroll`, `createScrollGlide`, `onScrollIntent`, `Tabs`, `TabList`, `Tab`, `TabPanel`, `HoverGlide`, `useHoverGlide`, `hoverGlideItem`                                                                                                                                                                                                                                                                                                    |
| **Feedback & Layout**   | `Badge`, `Banner`, `EmptyState`, `Spinner`, `SettingGroup`, `SettingRow`, `SettingInlineConfirm`, `PanelHeader`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Icons & Glyphs**      | Domain-blind `Icon*` SVG components and `FileGlyph` (`document \| pdf \| spreadsheet \| presentation \| image`)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Behavioural & Accessibility Invariants

1. **Strict token consumption.** All colours, borders, shadows, radii, spacing, z-index, typography,
   and motion come from semantic `--ui-*` tokens inside `@layer components` — never private `--_p-*`
   primitives, raw colour literals, or `[data-theme="dark"]` selectors.
2. **WCAG 2.2 AA contrast & targets.** Text/surface token pairs meet `>= 4.5:1` and UI/border/focus
   pairs meet `>= 3:1` in light and dark themes. Interactive targets maintain `>= 24 × 24 CSS px`
   (fine pointer) and `>= 44 × 44 CSS px` (`pointer: coarse`).
3. **Focus visibility.** Every interactive control styles `:focus-visible` with visible `outline` +
   `outline-offset` (Forced Colors Mode compatible); outlines are never stripped without replacement.
4. **Native modal dialogs (`Dialog`).** Native `<dialog>` opened via `showModal()` (no redundant
   `role="dialog"` / `aria-modal`), `<h1>` linked via `aria-labelledby`, acquires `OverlayPort`
   while mounted, dismisses on `Escape` or outside click only when `dismissible`, and requires both
   `pointerdown` and `pointerup` outside the box so selection drags never dismiss.
5. **Anchored overlays (`Popover`, `Menu`, `Select`, `Tooltip`, `HoverCard`, `MorphMenu`, `PanelTitleMenu`).**
   - `computeAnchoredPosition` clamps inside the viewport with `VIEWPORT_PADDING` clearance and flips
     sides when preferred space is insufficient.
   - `Menu`/`Select` use native `<button type="button">` items, `ArrowUp`/`ArrowDown`/`Home`/`End`/
     `Escape`, `<hr>` separators, and `OverlayPort` locks.
   - `Tooltip` satisfies WCAG 1.4.13 (hover + focus, hoverable content, `Escape` dismissal).
   - `MorphMenu` sits beside its trigger, never over it (`MORPH_GAP` away, one pair of edges
     lined up), so the trigger stays visible and toggles the menu closed. Its background unfolds
     with clipped content from a seed the size and radius of the trigger resting on the trigger's
     near edge, folds back toward that seed on close and is fully transparent before reaching
     it, continues seamlessly from in-flight shapes, fades at full size under reduced motion, and
     requires triggers not to scale on press.
     A `page` key change while open re-forms the background from the old page's box to the new
     page's around the corner nearest the trigger (continuing from any in-flight shape), clips a static,
     `inert`, `aria-hidden` copy of the old page (keeping its hover/pressed fills) to it while that
     copy fades and drifts away as the new page fades in from the same instant (no blank frame), and
     slides the new page's rows in from the side of travel (deeper pages from the right); under
     reduced motion the new page only fades in. The menu is re-placed before the new page paints.
   - `MenuRow` rows are native buttons marked `data-menu-row`; `handleMenuRowKey` moves focus
     between a container's enabled `data-menu-row` buttons with `ArrowUp`/`ArrowDown`/`Home`/`End`
     (wrapping), leaving every arrow key to a focused range input and `Home`/`End` to a focused
     text field. A `selected` row carries `aria-current="true"` and a check.
   - `PanelTitleMenu` renders a chevron `Menu` for `>= 2` options and identical-box plain text for
     `< 2` options so headers never shift.
6. **Form controls.** `TextField`/`PasswordField`/`TextAreaField` link visible `<label htmlFor>` and
   above-input hints (`aria-describedby`), set `aria-invalid="true"` only on error, and never block
   paste or password managers (WCAG 3.3.8). `DetentSlider` is a native range input whose levels
   are integers only, never stop names: one track segment per step (the gaps are the detents),
   accent fill up to the value, the `Switch` thumb's colour and lift, and an optional tabular-nums
   readout.
   `Switch` (`role="switch"`), `SegmentedControl`
   (`aria-pressed`), `RadioCardGroup` (`role="radiogroup"`), and `Tabs` (`tablist`/roving arrows)
   use native buttons.
7. **Hermetic coordinators.** `createOverlayCoordinator()` emits `true` only on `0 -> 1` and `false`
   only on `1 -> 0` with idempotent release; `createNoticeBus()` holds at most one active notice,
   translates lazily in the current locale, cancels stale timers, and extends duration for links;
   `createContextMenuCoordinator()` holds at most one active context menu, strips redundant or
   dangling separators (closing on empty option lists), places via `computeContextMenuPosition` with
   `VIEWPORT_PADDING` clamping and left/top edge flipping, preserves input focus on mouse right-click,
   disables Cut/Copy on unrevealed `type="password"` inputs while allowing Paste (WCAG 3.3.8),
   acquires `OverlayPort` while mounted, and portals into the nearest open `<dialog>`.
8. **Hover glide.** Isolates stacking context, elevates `[data-hover-glide-item]` above the
   indicator, suppresses duplicate `:hover` backgrounds while active, snaps cold / glides warm,
   holds `cooling` across small gaps, tracks muted items invisibly, ignores disabled items, clamps
   radii via `normalizeGlideRadius`, and re-targets on ancestor scroll/resize.
9. **Buttons & presence (`usePresence`).** `Button` defaults to `type="button"`, keeps label width
   during `loading` (`aria-busy="true"`), and `IconButton` always carries accessible text.
   `usePresence` mounts synchronously without render-phase state updates, holds `exiting: true` for
   `durationMs` on close, cancels exit timers on reopen, and unmounts immediately when
   `durationMs <= 0` or reduced motion matches.
10. **Minimap (`Minimap`).** Draws a theme-aware `aria-hidden` canvas of `[sectionSelector]`
    children with `[markerSelector]` highlights, inline image/canvas thumbnails (honouring
    `object-fit`, vertical `object-position`, and async `load` updates) and large diagram card fills,
    clipped-container culling, per-section incremental remeasurement, progressive LOD (lines →
    blocks → slabs, never mixing lines and slabs), a spring-following focus lens that keeps the
    window sized and fills the rail exactly, dashed `dividerBefore` rules, and a surface veil
    outside the viewport window. Clicks emit `onSeek(top, 'glide')`; window drags emit
    `onSeek(top, 'drag')` + `onDragEnd`. A sibling `<nav aria-label>` exposes roving-tabindex
    native buttons (`aria-current="location"`, `ArrowUp`/`ArrowDown`/`Home`/`End`/`Enter`). Keeps
    clear of scrollbars, hides below its gutter threshold via `onShownChange`, and jumps in place
    under reduced motion.
11. **Reading line, auto-follow & scroll glide.** `readingLineY` moves monotonically top → middle →
    bottom across scroll progress so every section is current somewhere (non-scrolling content reads
    at end). `createReaderScroll` distinguishes reader scrolling (drag or within
    `READER_SCROLL_WINDOW_MS` of input/prior reader scroll) from programmatic glides.
    `createAutoFollowScroll` keeps live/streaming containers pinned to the bottom only while
    following: any upward user input (wheel, touch, key, or upward scroll strictly above the bottom)
    disengages immediately even inside the bottom zone, bottom rubber-band bounce-back never falsely
    disengages, and re-attaching requires intentional downward arrival inside `AUTO_FOLLOW_REATTACH_PX`
    outside the upward-intent cooldown. `createScrollGlide` drives `scrollTop` via critically damped
    spring (zero overshoot, clamped, retargetable without velocity reset, fires `onDone` only on
    landing, jumps under reduced motion).

## Tunable Parameters

| Parameter                                   | Default                               | Meaning                                                        |
| :------------------------------------------ | :------------------------------------ | :------------------------------------------------------------- |
| `VIEWPORT_PADDING`                          | `8` px                                | Minimum clearance between floating overlays and viewport edges |
| Tooltip / Popover / Dialog-Toast            | `100` / `140` / `160` ms              | Hover delay and exit durations                                 |
| `MorphMenu` open / close                    | `180` / `120` ms (unmount `140` ms)   | Spring open (~1.5% overshoot, width `130 ms`) and fold close   |
| `MORPH_GAP`                                 | `6` px                                | Space between a `MorphMenu` and its trigger                    |
| `MorphMenu` page change                     | `240` ms, shift `20` px, blur `2` px  | Re-form spring (damping `0.9`); cross-fade `140` / `200` ms    |
| Notice plain / link duration                | `3000` / `5000` ms                    | Auto-dismiss timeouts                                          |
| Hover glide cooldown                        | `120` ms                              | Cooling window across inter-item gaps                          |
| Minimap full scale / lens                   | `0.1` / `1` & `3` vp (cap `0.6` rail) | Text-line scale threshold and focus-lens span                  |
| Minimap lens follow / highlight             | `0.5` vp / `90` / `120` ms            | Deadband, spring stiffness, highlight easing                   |
| Minimap window / veil / gutter              | `16` px / `0.35`–`0.5` / `48` px      | Min window height, veil strength, hide width                   |
| `READER_SCROLL_WINDOW_MS` / glide stiffness | `250` ms / `210` /s²                  | Reader-input attribution window and critically damped glide    |
