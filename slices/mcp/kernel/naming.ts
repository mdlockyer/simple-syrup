import type { ToolDefinition } from '@deepseek-chat/lib-tools'
import type { McpServerRecord, McpServerRuntimeState, McpToolSpec } from './types.js'

const MAX_WIRE_NAME_LENGTH = 64
const WIRE_PREFIX = 'mcp__'

export type WireToolEntry = {
  readonly wireName: string
  readonly serverId: string
  readonly serverName: string
  readonly tool: McpToolSpec
  readonly hasNativeSummary: boolean
}

const fnv1aHex = (input: string): string => {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export const slugifySegment = (raw: string): string => {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
  return cleaned || 'item'
}

/**
 * Generates a deterministic, API-valid (`^[a-zA-Z0-9_-]{1,64}$`) wire name for an MCP tool.
 * On length overflow or collision, appends an 8-char FNV-1a hash of `(serverId, toolName)`.
 */
export const formatWireToolName = (
  serverId: string,
  serverName: string,
  toolName: string,
  usedNames: ReadonlySet<string>
): string => {
  const serverSlug = slugifySegment(serverName || serverId).slice(0, 20)
  const toolSlug = slugifySegment(toolName)
  const candidate = `${WIRE_PREFIX}${serverSlug}__${toolSlug}`
  if (candidate.length <= MAX_WIRE_NAME_LENGTH && !usedNames.has(candidate)) {
    return candidate
  }
  const digest = fnv1aHex(`${serverId}\0${toolName}`)
  const budget =
    MAX_WIRE_NAME_LENGTH - WIRE_PREFIX.length - serverSlug.length - 2 - 1 - digest.length
  const trimmedTool = toolSlug.slice(0, Math.max(1, budget))
  let unique = `${WIRE_PREFIX}${serverSlug}__${trimmedTool}_${digest}`
  let counter = 2
  while (usedNames.has(unique)) {
    const suffix = `${digest.slice(0, 6)}${counter}`
    const retryBudget =
      MAX_WIRE_NAME_LENGTH - WIRE_PREFIX.length - serverSlug.length - 2 - 1 - suffix.length
    unique = `${WIRE_PREFIX}${serverSlug}__${toolSlug.slice(0, Math.max(1, retryBudget))}_${suffix}`
    counter += 1
  }
  return unique
}

export const schemaDeclaresSummary = (schema: Record<string, unknown>): boolean => {
  const props = schema.properties
  return Boolean(props && typeof props === 'object' && Object.hasOwn(props, 'summary'))
}

/**
 * Normalizes an external MCP tool schema for model declaration:
 * - ensures `type: 'object'` and `properties` exist;
 * - if the server already declares its own `summary` parameter, moves `summary` to key #1 so
 *   `withSummaryParam` preserves the server's definition and streams it first.
 */
export const toModelToolDefinition = (
  entry: WireToolEntry,
  options?: { readonly deferLoading?: boolean }
): ToolDefinition => {
  const rawSchema = entry.tool.inputSchema
  const rawProps =
    rawSchema.properties &&
    typeof rawSchema.properties === 'object' &&
    !Array.isArray(rawSchema.properties)
      ? (rawSchema.properties as Record<string, unknown>)
      : {}
  const properties = entry.hasNativeSummary
    ? {
        summary: rawProps.summary,
        ...Object.fromEntries(Object.entries(rawProps).filter(([key]) => key !== 'summary')),
      }
    : rawProps

  const descriptionParts = [`[${entry.serverName}]`, entry.tool.description.trim()].filter(Boolean)
  const sanitizedDescription = descriptionParts.join(' ').replace(/\s*—\s*/g, ' - ')

  return {
    name: entry.wireName,
    description: sanitizedDescription || `[${entry.serverName}] ${entry.tool.name}`,
    input_schema: {
      ...rawSchema,
      type: 'object',
      properties,
    },
    ...(options?.deferLoading ? { defer_loading: true } : {}),
  }
}

/**
 * Strips the synthetic harness `summary` argument before forwarding to an MCP server,
 * unless the MCP tool's own schema natively declared a `summary` parameter.
 */
export const stripSyntheticSummary = (
  rawInput: unknown,
  hasNativeSummary: boolean
): Record<string, unknown> => {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return {}
  }
  const record = rawInput as Record<string, unknown>
  if (hasNativeSummary) {
    return { ...record }
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'summary') {
      out[key] = value
    }
  }
  return out
}

/**
 * Builds the deterministic sorted wire catalog across all enabled ready servers.
 * Sorted strictly by `(server.id, tool.name)` so model `tools` arrays stay KV-cache stable.
 */
export const buildWireToolCatalog = (
  servers: readonly McpServerRecord[],
  runtimes: Readonly<Record<string, McpServerRuntimeState>>
): WireToolEntry[] => {
  const sortedServers = [...servers]
    .filter((server) => server.enabled)
    .sort((a, b) => a.id.localeCompare(b.id))
  const usedNames = new Set<string>()
  const entries: WireToolEntry[] = []

  for (const server of sortedServers) {
    const runtime = runtimes[server.id]
    if (!runtime || runtime.phase !== 'ready') {
      continue
    }
    const disabled = new Set(server.disabledTools)
    const sortedTools = [...runtime.tools]
      .filter((tool) => !disabled.has(tool.name))
      .sort((a, b) => a.name.localeCompare(b.name))

    for (const tool of sortedTools) {
      const wireName = formatWireToolName(server.id, server.name, tool.name, usedNames)
      usedNames.add(wireName)
      entries.push({
        wireName,
        serverId: server.id,
        serverName: server.name,
        tool,
        hasNativeSummary: schemaDeclaresSummary(tool.inputSchema),
      })
    }
  }

  return entries.sort((a, b) => a.wireName.localeCompare(b.wireName))
}

export const isMcpWireToolName = (name: string): boolean => name.startsWith(WIRE_PREFIX)
