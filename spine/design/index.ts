/**
 * Minimal domain-blind design contract shared across all tiers:
 * - Semantic CSS tokens live in `./tokens.css` (`@simple-syrup/spine/tokens.css`)
 * - Root theme contract and cross-tier motion/breakpoint constants live in `./theme.ts`
 * - Translation mechanism and locale state live in `./i18n.ts` (`@simple-syrup/spine/i18n`)
 *
 * Interactive UI primitives live in `@simple-syrup/lib-ui`; viewport stage helpers live in
 * `@simple-syrup/lib-stage`.
 */
export {
  MOBILE_BREAKPOINT_PX,
  PANEL_DURATION_MS,
  THEME_ATTR,
  applyDocumentTheme,
  type ThemeMode,
  type ThemeRoot,
} from './theme.js'
