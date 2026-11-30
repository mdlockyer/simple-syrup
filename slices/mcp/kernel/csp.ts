import type { McpAppCspSpec } from './types.js'

const isAllowedCspOrigin = (raw: string): string | null => {
  const trimmed = raw.trim()
  if (!trimmed || /[\s;,'"`<>]/.test(trimmed) || trimmed.includes('*')) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') {
      return parsed.origin
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    ) {
      return parsed.origin
    }
    return null
  } catch {
    return null
  }
}

const sanitizeOrigins = (list?: readonly string[]): string[] => {
  if (!list?.length) {
    return []
  }
  const unique = new Set<string>()
  for (const item of list) {
    const origin = isAllowedCspOrigin(item)
    if (origin) {
      unique.add(origin)
    }
  }
  return [...unique]
}

/**
 * Builds an authoritative deny-by-default CSP directive string for sandboxed MCP Apps (`ui://`).
 * Only validated `https://` (or loopback `http://`) origins declared in `_meta.ui.csp` are allowed.
 */
export const buildMcpAppCsp = (csp?: McpAppCspSpec): string => {
  const connect = sanitizeOrigins(csp?.connectDomains)
  const resources = sanitizeOrigins(csp?.resourceDomains)
  const frames = sanitizeOrigins(csp?.frameDomains)
  const baseUris = sanitizeOrigins(csp?.baseUriDomains)

  const resTokens = resources.length > 0 ? ` ${resources.join(' ')}` : ''
  const directives = [
    `default-src 'none'`,
    `script-src 'unsafe-inline'${resTokens}`,
    `style-src 'unsafe-inline'${resTokens}`,
    `img-src data: blob:${resTokens}`,
    `font-src data:${resTokens}`,
    `media-src data: blob:${resTokens}`,
    `connect-src ${connect.length > 0 ? connect.join(' ') : "'none'"}`,
    `frame-src ${frames.length > 0 ? frames.join(' ') : "'none'"}`,
    `base-uri ${baseUris.length > 0 ? baseUris.join(' ') : "'none'"}`,
    `form-action 'none'`,
    `object-src 'none'`,
  ]
  return directives.join('; ')
}

const escapeHtmlAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Strips any server-supplied CSP `<meta>` or `<base>` tags and injects the host's authoritative
 * Content-Security-Policy at the very start of `<head>`.
 */
export const injectMcpAppCsp = (rawHtml: string, csp?: McpAppCspSpec): string => {
  const policy = buildMcpAppCsp(csp)
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(policy)}">`
  const stripped = rawHtml
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')

  if (/<head\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<head\b[^>]*>/i, (match) => `${match}${metaTag}`)
  }
  if (/<html\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${metaTag}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${metaTag}</head><body>${stripped}</body></html>`
}

/** Parses `_meta.ui.csp` safely from an MCP `resources/read` content record. */
export const parseMcpAppMeta = (
  contentItem: Record<string, unknown> | undefined
): { readonly csp?: McpAppCspSpec; readonly prefersBorder?: boolean } => {
  const meta =
    contentItem?._meta && typeof contentItem._meta === 'object'
      ? (contentItem._meta as Record<string, unknown>)
      : null
  const ui = meta?.ui && typeof meta.ui === 'object' ? (meta.ui as Record<string, unknown>) : null
  if (!ui) {
    return {}
  }
  const rawCsp = ui.csp && typeof ui.csp === 'object' ? (ui.csp as Record<string, unknown>) : null
  const strArr = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : undefined
  const csp: McpAppCspSpec | undefined = rawCsp
    ? {
        connectDomains: strArr(rawCsp.connectDomains),
        resourceDomains: strArr(rawCsp.resourceDomains),
        frameDomains: strArr(rawCsp.frameDomains),
        baseUriDomains: strArr(rawCsp.baseUriDomains),
      }
    : undefined
  return {
    ...(csp ? { csp } : {}),
    ...(typeof ui.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {}),
  }
}

export const isSafeExternalLink = (raw: string): boolean => {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}
