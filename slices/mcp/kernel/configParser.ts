import type {
  McpApprovalPolicy,
  McpSecretPatch,
  McpServerRecord,
  McpTransportConfig,
} from './types.js'

const SECRET_KEY_PATTERN =
  /(?:token|key|secret|password|passwd|auth|bearer|cookie|credential|private)/i

export const isLikelySecretKey = (name: string): boolean => SECRET_KEY_PATTERN.test(name.trim())

export type ParseCommandResult =
  | { readonly ok: true; readonly command: string; readonly args: string[] }
  | { readonly ok: false; readonly reason: 'empty' | 'unterminatedQuote' }

/**
 * Quote-aware argv tokenizer (single quotes, double quotes, backslash escapes).
 * Never executes a shell.
 */
export const parseCommandLine = (raw: string): ParseCommandResult => {
  const input = raw.trim()
  if (!input) {
    return { ok: false, reason: 'empty' }
  }
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let hasToken = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inSingle) {
      if (ch === "'") {
        inSingle = false
      } else {
        current += ch
      }
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '\\' && i + 1 < input.length) {
        i += 1
        current += input[i]
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 1
      current += input[i]
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (inSingle || inDouble) {
    return { ok: false, reason: 'unterminatedQuote' }
  }
  if (hasToken) {
    tokens.push(current)
  }
  if (tokens.length === 0) {
    return { ok: false, reason: 'empty' }
  }
  return { ok: true, command: tokens[0], args: tokens.slice(1) }
}

export const validateRemoteUrl = (
  raw: string
):
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: 'empty' | 'invalidUrl' | 'insecureUrl' } => {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, reason: 'empty' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'invalidUrl' }
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString() }
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]')
  ) {
    return { ok: true, url: parsed.toString() }
  }
  return { ok: false, reason: 'insecureUrl' }
}

export const deriveServerNameFromUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^www\./i, '').replace(/^mcp\./i, '')
    const stem = host.split('.')[0] ?? host
    return stem ? stem.charAt(0).toUpperCase() + stem.slice(1) : 'Remote MCP'
  } catch {
    return 'Remote MCP'
  }
}

export const deriveServerNameFromCommand = (command: string, args: readonly string[]): string => {
  for (const arg of args) {
    if (arg.startsWith('-')) {
      continue
    }
    const clean = arg
      .replace(/^@[^/]+\//, '')
      .replace(/^server-/, '')
      .replace(/^mcp-/, '')
      .replace(/@[\d.a-z-]+$/i, '')
    if (clean) {
      return clean
    }
  }
  const base = command.split(/[\\/]/).at(-1) ?? command
  return base || 'Local MCP'
}

export type ParsedServerDraft = {
  readonly server: Omit<McpServerRecord, 'id'>
  readonly secrets: McpSecretPatch
}

export type ParseJsonImportResult =
  | { readonly ok: true; readonly items: readonly ParsedServerDraft[] }
  | {
      readonly ok: false
      readonly reason: 'empty' | 'invalidJson' | 'noServers' | 'invalidEntry'
      readonly detail?: string
    }

const splitKeyValues = (
  raw: unknown
): { readonly plain: Record<string, string>; readonly secret: Record<string, string> } => {
  const plain: Record<string, string> = {}
  const secret: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { plain, secret }
  }
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (!key || typeof rawVal !== 'string') {
      continue
    }
    if (isLikelySecretKey(key)) {
      secret[key] = rawVal
    } else {
      plain[key] = rawVal
    }
  }
  return { plain, secret }
}

const parseSingleEntry = (fallbackName: string, entry: unknown): ParsedServerDraft | string => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return `Server "${fallbackName}" must be a JSON object`
  }
  const obj = entry as Record<string, unknown>
  const name =
    typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : fallbackName.trim()
  const approvalPolicy: McpApprovalPolicy =
    obj.approvalPolicy === 'ask-always' ||
    obj.approvalPolicy === 'ask-changes' ||
    obj.approvalPolicy === 'allow-all'
      ? obj.approvalPolicy
      : 'ask-changes'

  const urlValue =
    typeof obj.url === 'string' ? obj.url : typeof obj.serverUrl === 'string' ? obj.serverUrl : null
  if (urlValue !== null) {
    const checked = validateRemoteUrl(urlValue)
    if (!checked.ok) {
      return `Server "${name || fallbackName}" has an unsupported URL`
    }
    const { plain, secret } = splitKeyValues(obj.headers)
    const config: McpTransportConfig = {
      transport: 'http',
      url: checked.url,
      headers: plain,
    }
    return {
      server: {
        name: name || deriveServerNameFromUrl(checked.url),
        enabled: obj.disabled === true ? false : true,
        approvalPolicy,
        config,
        disabledTools: [],
        ...(typeof obj.oauthClientId === 'string' && obj.oauthClientId.trim()
          ? { oauthClientId: obj.oauthClientId.trim() }
          : {}),
        ...(typeof obj.oauthScopes === 'string' && obj.oauthScopes.trim()
          ? { oauthScopes: obj.oauthScopes.trim() }
          : {}),
      },
      secrets: Object.keys(secret).length > 0 ? { setHeaders: secret } : {},
    }
  }

  if (typeof obj.command === 'string' && obj.command.trim()) {
    const rawArgs = Array.isArray(obj.args)
      ? obj.args.filter((item): item is string => typeof item === 'string')
      : []
    const { plain, secret } = splitKeyValues(obj.env)
    const config: McpTransportConfig = {
      transport: 'stdio',
      command: obj.command.trim(),
      args: rawArgs,
      env: plain,
      ...(typeof obj.cwd === 'string' && obj.cwd.trim() ? { cwd: obj.cwd.trim() } : {}),
    }
    return {
      server: {
        name: name || deriveServerNameFromCommand(config.command, config.args),
        enabled: obj.disabled === true ? false : true,
        approvalPolicy,
        config,
        disabledTools: [],
      },
      secrets: Object.keys(secret).length > 0 ? { setEnv: secret } : {},
    }
  }

  return `Server "${name || fallbackName}" needs either a "url" or a "command"`
}

/**
 * Forgiving parser for Claude Desktop / Cursor `mcpServers` JSON snippets or single server objects.
 */
export const parseMcpJsonImport = (raw: string): ParseJsonImportResult => {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, reason: 'empty' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, reason: 'invalidJson' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalidJson' }
  }
  const root = parsed as Record<string, unknown>

  // Direct single-server object: `{ "command": "...", "args": [...] }` or `{ "url": "..." }`
  if (
    typeof root.command === 'string' ||
    typeof root.url === 'string' ||
    typeof root.serverUrl === 'string'
  ) {
    const single = parseSingleEntry('MCP server', root)
    if (typeof single === 'string') {
      return { ok: false, reason: 'invalidEntry', detail: single }
    }
    return { ok: true, items: [single] }
  }

  // Standard `{ "mcpServers": { ... } }` or `{ "servers": { ... } }` or flat map `{ "github": { ... } }`
  const mapCandidate =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)
        ? (root.servers as Record<string, unknown>)
        : root

  const entries = Object.entries(mapCandidate)
  if (entries.length === 0) {
    return { ok: false, reason: 'noServers' }
  }
  const items: ParsedServerDraft[] = []
  for (const [key, value] of entries) {
    const parsedEntry = parseSingleEntry(key, value)
    if (typeof parsedEntry === 'string') {
      return { ok: false, reason: 'invalidEntry', detail: parsedEntry }
    }
    items.push(parsedEntry)
  }
  return { ok: true, items }
}
