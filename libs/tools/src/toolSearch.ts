import { defineMessages, type Locale } from '@deepseek-chat/spine/i18n'
import { createElement, type ReactNode } from 'react'
import type {
  ActivityStepDetailProps,
  DeferredToolMeta,
  ToolCallRecord,
  ToolCaller,
  ToolDefinition,
  ToolRunResult,
  ToolStepPresenter,
} from './types.js'

export const TOOL_SEARCH_TOOL_NAME = 'tool_search'
export const TOOL_SEARCH_CAPABILITY_ID = 'tool-search'
export const DEFAULT_TOOL_SEARCH_MAX_RESULTS = 8
export const MAX_TOOL_SEARCH_RESULTS = 15
export const MAX_GROUP_EXPANSION_RESULTS = 20
export const MAX_MANIFEST_FULL_TOOLS = 150
export const MAX_MANIFEST_PREVIEW_PER_GROUP = 15

export const EMPTY_DEFERRED_TOOLS_MANIFEST =
  '<available_deferred_tools>\nNo deferred tools are currently active.\n</available_deferred_tools>'

export type ToolSearchLoadedEntry = {
  readonly name: string
  readonly shortName: string
  readonly groupId: string
  readonly groupLabel: string
}

export type ToolSearchResultPayload = {
  readonly kind: 'tool_search'
  readonly query?: string
  readonly requestedNames?: readonly string[]
  readonly loaded: readonly ToolSearchLoadedEntry[]
  readonly alreadyEager?: readonly string[]
  readonly missing?: readonly string[]
}

const toolSearchMessages = defineMessages({
  'zh-CN': {
    running: '正在查找工具',
    noMatches: '未找到匹配工具',
    metaZero: '未找到',
    metaOne: '1 个工具',
    metaMany: '{count} 个工具',
    loadedOneFromGroup: '已从 {group} 加载 1 个工具',
    loadedManyFromGroup: '已从 {group} 加载 {count} 个工具',
    loadedManyFromTwoGroups: '已从 {first}、{second} 加载 {count} 个工具',
    loadedManyAcrossGroups: '已跨 {groups} 个分组加载 {count} 个工具',
    detailQuery: '查询',
    detailRequested: '请求加载',
    detailLoaded: '已加载工具',
    detailAlreadyAvailable: '已可用',
    detailNotFound: '未匹配',
  },
  'en-US': {
    running: 'Finding tools',
    noMatches: 'No matching tools found',
    metaZero: '0 found',
    metaOne: '1 tool',
    metaMany: '{count} tools',
    loadedOneFromGroup: 'Loaded 1 tool from {group}',
    loadedManyFromGroup: 'Loaded {count} tools from {group}',
    loadedManyFromTwoGroups: 'Loaded {count} tools from {first}, {second}',
    loadedManyAcrossGroups: 'Loaded {count} tools across {groups} groups',
    detailQuery: 'Query',
    detailRequested: 'Requested',
    detailLoaded: 'Loaded tools',
    detailAlreadyAvailable: 'Already loaded',
    detailNotFound: 'Not found',
  },
})

export const TOOL_SEARCH_TOOL: ToolDefinition = {
  name: TOOL_SEARCH_TOOL_NAME,
  description:
    'Load full input schemas for deferred tools listed in <available_deferred_tools> so you can call them. Pass exact tool names (or a group name or trailing `*` prefix wildcard) in `names` when you already know what you need, or pass descriptive keywords in `query` (prefix required words with `+`) to search by capability.',
  input_schema: {
    type: 'object',
    properties: {
      names: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Exact deferred tool names to load in one batch (for example ["group__read_item", "group__edit_item"]). Also accepts a group name or trailing `*` prefix wildcard.',
      },
      query: {
        type: 'string',
        description:
          'Keyword search across deferred tool names, groups, descriptions, and parameter names. Prefix a word with `+` to require it (for example "+billing invoice").',
      },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_TOOL_SEARCH_RESULTS,
        description: `Maximum tools to return for a keyword query (default ${DEFAULT_TOOL_SEARCH_MAX_RESULTS}, max ${MAX_TOOL_SEARCH_RESULTS}).`,
      },
    },
  },
}

const LEAD_TOOL_SEARCH_INSTRUCTIONS = [
  'Deferred Tool Loading (`tool_search`):',
  "Some tools are declared with deferred schemas to keep your context fast and cached. Whenever deferred tools are active, a compact `<available_deferred_tools>` block appears on the user message when it first becomes available or changes, showing each group and its tool names without full schemas. Before calling any deferred tool, load it with `tool_search`: pass exact names in `names` when you already see the tools you want (batching all related tools for your task in one call, or passing a group name to inspect a small group), or pass `query` with descriptive keywords (optionally `+word` for required words) to search larger catalogs. Once loaded, a tool's full schema stays available for the rest of the conversation until compaction, so do not call `tool_search` again for tools you already loaded.",
].join('\n')

const AGENT_TOOL_SEARCH_INSTRUCTIONS = [
  '**Deferred Read Tools (`tool_search`).**',
  'Your read-only deferred tools are listed in `<available_deferred_tools>` at the start of your task without full schemas. Load the ones you need in one batched `tool_search` call (using exact `names` or keyword `query`) before calling them. Tool search calls do not consume your tool-call budget.',
].join('\n\n')

export const getToolSearchInstructions = (audience: ToolCaller['kind']): string =>
  audience === 'agent' ? AGENT_TOOL_SEARCH_INSTRUCTIONS : LEAD_TOOL_SEARCH_INSTRUCTIONS

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const sanitizeEmDash = (text: string): string => text.replace(/\s*—\s*/g, ' - ')

const fallbackMetaFor = (tool: ToolDefinition): DeferredToolMeta => ({
  groupId: 'other',
  groupLabel: 'Other tools',
  shortName: tool.name,
})

const resolveMeta = (
  tool: ToolDefinition,
  getMeta: (name: string) => DeferredToolMeta | null
): DeferredToolMeta => {
  const custom = getMeta(tool.name)
  if (!custom) {
    return fallbackMetaFor(tool)
  }
  return {
    groupId: custom.groupId.trim() || 'other',
    groupLabel: custom.groupLabel.trim() || custom.groupId.trim() || 'Other tools',
    shortName: custom.shortName?.trim() || tool.name,
    ...(custom.keywords ? { keywords: custom.keywords } : {}),
    ...(custom.groupNote ? { groupNote: custom.groupNote } : {}),
  }
}

/** Splits camelCase, snake_case, kebab-case, and punctuation into normalized lowercase tokens. */
export const tokenizeForSearch = (raw: string): string[] => {
  if (!raw) {
    return []
  }
  const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  const parts = splitCamel.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/g)
  const out: string[] = []
  for (const part of parts) {
    if (part.length >= 2 || /^\d+$/.test(part) || /[\u4e00-\u9fff]/.test(part)) {
      out.push(part)
    }
  }
  return out
}

const collectSchemaText = (schema: Record<string, unknown>): string => {
  const props = schema.properties
  if (!isRecord(props)) {
    return ''
  }
  const pieces: string[] = []
  for (const [key, value] of Object.entries(props)) {
    if (key === 'summary') {
      continue
    }
    pieces.push(key)
    if (isRecord(value) && typeof value.description === 'string') {
      pieces.push(value.description)
    }
  }
  return pieces.join(' ')
}

type IndexedDeferredTool = {
  readonly tool: ToolDefinition
  readonly meta: DeferredToolMeta
  readonly shortName: string
  readonly lowerName: string
  readonly lowerShortName: string
  readonly lowerGroupLabel: string
  readonly lowerGroupId: string
  readonly nameTokens: ReadonlySet<string>
  readonly groupTokens: ReadonlySet<string>
  readonly keywordTokens: ReadonlySet<string>
  readonly descTokens: ReadonlySet<string>
  readonly paramTokens: ReadonlySet<string>
  readonly combinedText: string
}

const indexDeferredTool = (
  tool: ToolDefinition,
  getMeta: (name: string) => DeferredToolMeta | null
): IndexedDeferredTool => {
  const meta = resolveMeta(tool, getMeta)
  const shortName = meta.shortName ?? tool.name
  const paramText = collectSchemaText(tool.input_schema)
  const keywordText = (meta.keywords ?? []).join(' ')
  const nameTokens = new Set([...tokenizeForSearch(tool.name), ...tokenizeForSearch(shortName)])
  const groupTokens = new Set([
    ...tokenizeForSearch(meta.groupLabel),
    ...tokenizeForSearch(meta.groupId),
  ])
  const keywordTokens = new Set(tokenizeForSearch(keywordText))
  const descTokens = new Set(tokenizeForSearch(tool.description))
  const paramTokens = new Set(tokenizeForSearch(paramText))
  const combinedText = [
    tool.name,
    shortName,
    meta.groupLabel,
    meta.groupId,
    keywordText,
    tool.description,
    paramText,
  ]
    .join(' ')
    .toLowerCase()

  return {
    tool,
    meta,
    shortName,
    lowerName: tool.name.toLowerCase(),
    lowerShortName: shortName.toLowerCase(),
    lowerGroupLabel: meta.groupLabel.toLowerCase(),
    lowerGroupId: meta.groupId.toLowerCase(),
    nameTokens,
    groupTokens,
    keywordTokens,
    descTokens,
    paramTokens,
    combinedText,
  }
}

const scoreIndexedTool = (
  item: IndexedDeferredTool,
  fullQuery: string,
  requiredTokens: readonly string[],
  allQueryTokens: readonly string[]
): number => {
  for (const req of requiredTokens) {
    const matchedRequired =
      item.nameTokens.has(req) ||
      item.groupTokens.has(req) ||
      item.keywordTokens.has(req) ||
      item.descTokens.has(req) ||
      item.paramTokens.has(req) ||
      item.combinedText.includes(req)
    if (!matchedRequired) {
      return 0
    }
  }

  let score = 0
  if (fullQuery && (item.lowerName === fullQuery || item.lowerShortName === fullQuery)) {
    score += 25
  } else if (fullQuery && (item.lowerGroupLabel === fullQuery || item.lowerGroupId === fullQuery)) {
    score += 16
  }

  let matchedCount = 0
  for (const token of allQueryTokens) {
    let tokenScore = 0
    if (item.nameTokens.has(token)) {
      tokenScore += 8
    } else if (item.lowerName.includes(token) || item.lowerShortName.includes(token)) {
      tokenScore += 4
    }
    if (item.groupTokens.has(token)) {
      tokenScore += 6
    } else if (item.lowerGroupLabel.includes(token)) {
      tokenScore += 3
    }
    if (item.keywordTokens.has(token)) {
      tokenScore += 5
    }
    if (item.descTokens.has(token)) {
      tokenScore += 2.5
    } else if (item.tool.description.toLowerCase().includes(token)) {
      tokenScore += 1
    }
    if (item.paramTokens.has(token)) {
      tokenScore += 2
    }
    if (tokenScore > 0) {
      matchedCount += 1
      score += tokenScore
    }
  }

  if (matchedCount > 0 && allQueryTokens.length > 0) {
    score += (4 * matchedCount) / allQueryTokens.length
  }

  return score
}

const parseSearchInput = (
  rawInput: unknown
): {
  readonly requestedNames: string[]
  readonly query: string
  readonly maxResults: number
} => {
  const input = isRecord(rawInput) ? rawInput : {}
  const requestedNames: string[] = []
  if (Array.isArray(input.names)) {
    for (const item of input.names) {
      if (typeof item === 'string' && item.trim()) {
        requestedNames.push(item.trim())
      }
    }
  } else if (typeof input.names === 'string' && input.names.trim()) {
    for (const part of input.names.split(',')) {
      if (part.trim()) {
        requestedNames.push(part.trim())
      }
    }
  }

  let query = typeof input.query === 'string' ? input.query.trim() : ''
  // Gracefully accept Anthropic-style `select:a,b` if a model emits it in `query`.
  if (query.toLowerCase().startsWith('select:')) {
    const rest = query.slice('select:'.length)
    for (const part of rest.split(',')) {
      if (part.trim()) {
        requestedNames.push(part.trim())
      }
    }
    query = ''
  }

  const rawMax =
    typeof input.max_results === 'number' && Number.isFinite(input.max_results)
      ? Math.floor(input.max_results)
      : DEFAULT_TOOL_SEARCH_MAX_RESULTS
  const maxResults = Math.max(1, Math.min(MAX_TOOL_SEARCH_RESULTS, rawMax))

  return { requestedNames, query, maxResults }
}

/**
 * Formats a deterministic, KV-cache-friendly `<available_deferred_tools>` manifest for all tools
 * marked `defer_loading: true`, or returns `null` when no tools are deferred.
 */
export const formatDeferredToolsManifest = (
  declaredTools: readonly ToolDefinition[],
  getMeta: (name: string) => DeferredToolMeta | null
): string | null => {
  const deferred = declaredTools.filter((tool) => tool.defer_loading === true)
  if (deferred.length === 0) {
    return null
  }

  const groups = new Map<
    string,
    { readonly groupId: string; readonly groupLabel: string; readonly names: string[] }
  >()
  for (const tool of deferred) {
    const meta = resolveMeta(tool, getMeta)
    const existing = groups.get(meta.groupId)
    if (existing) {
      existing.names.push(tool.name)
    } else {
      groups.set(meta.groupId, {
        groupId: meta.groupId,
        groupLabel: meta.groupLabel,
        names: [tool.name],
      })
    }
  }

  const sortedGroups = [...groups.values()].sort(
    (a, b) =>
      a.groupLabel.toLowerCase().localeCompare(b.groupLabel.toLowerCase()) ||
      a.groupId.localeCompare(b.groupId)
  )

  const compactMode = deferred.length > MAX_MANIFEST_FULL_TOOLS
  const lines: string[] = [
    '<available_deferred_tools>',
    'Deferred tools (load schemas with `tool_search` before calling):',
  ]

  for (const group of sortedGroups) {
    const names = [...group.names].sort((a, b) => a.localeCompare(b))
    const countLabel = names.length === 1 ? '1 tool' : `${names.length} tools`
    if (compactMode && names.length > MAX_MANIFEST_PREVIEW_PER_GROUP) {
      const shown = names.slice(0, MAX_MANIFEST_PREVIEW_PER_GROUP)
      const omitted = names.length - shown.length
      lines.push(
        `- ${group.groupLabel} (${countLabel}): ${shown.join(', ')} (+${omitted} more; search with \`tool_search\`)`
      )
    } else {
      lines.push(`- ${group.groupLabel} (${countLabel}): ${names.join(', ')}`)
    }
  }

  lines.push('</available_deferred_tools>')
  return lines.join('\n')
}

export const runToolSearch = (params: {
  readonly input: unknown
  readonly declaredTools: readonly ToolDefinition[]
  readonly getMeta: (name: string) => DeferredToolMeta | null
  readonly alreadyLoadedToolNames?: ReadonlySet<string>
}): ToolRunResult => {
  const startedAt = Date.now()
  const { requestedNames, query, maxResults } = parseSearchInput(params.input)

  const deferredTools = params.declaredTools.filter((tool) => tool.defer_loading === true)
  const eagerNames = new Set(
    params.declaredTools
      .filter((tool) => !tool.defer_loading && tool.name !== TOOL_SEARCH_TOOL_NAME)
      .map((tool) => tool.name)
  )
  const eagerByLower = new Map<string, string>()
  for (const name of eagerNames) {
    eagerByLower.set(name.toLowerCase(), name)
  }

  const indexed = deferredTools
    .map((tool) => indexDeferredTool(tool, params.getMeta))
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name))

  const selected: IndexedDeferredTool[] = []
  const selectedSet = new Set<string>()
  const alreadyEager: string[] = []
  const alreadyEagerSet = new Set<string>()
  const missing: string[] = []
  const truncatedGroups: string[] = []

  const addSelected = (item: IndexedDeferredTool) => {
    if (!selectedSet.has(item.tool.name)) {
      selectedSet.add(item.tool.name)
      selected.push(item)
    }
  }

  const addAlreadyEager = (name: string) => {
    if (!alreadyEagerSet.has(name)) {
      alreadyEagerSet.add(name)
      alreadyEager.push(name)
    }
  }

  // 1. Exact names, short names, prefix wildcards, or group labels.
  for (const rawName of requestedNames) {
    const lower = rawName.toLowerCase()
    const exact = indexed.find((item) => item.tool.name === rawName || item.lowerName === lower)
    if (exact) {
      addSelected(exact)
      continue
    }

    const byShortName = indexed.filter((item) => item.lowerShortName === lower)
    if (byShortName.length > 0) {
      for (const item of byShortName) {
        addSelected(item)
      }
      continue
    }

    if (rawName.endsWith('*') && rawName.length > 1) {
      const prefix = lower.slice(0, -1)
      const matched = indexed.filter(
        (item) => item.lowerName.startsWith(prefix) || item.lowerShortName.startsWith(prefix)
      )
      if (matched.length > 0) {
        for (const item of matched.slice(0, MAX_GROUP_EXPANSION_RESULTS)) {
          addSelected(item)
        }
        if (matched.length > MAX_GROUP_EXPANSION_RESULTS) {
          truncatedGroups.push(
            `${rawName} (loaded ${MAX_GROUP_EXPANSION_RESULTS} of ${matched.length}; narrow with \`query\` or exact \`names\`)`
          )
        }
        continue
      }
    }

    const byGroup = indexed.filter(
      (item) => item.lowerGroupLabel === lower || item.lowerGroupId === lower
    )
    if (byGroup.length > 0) {
      for (const item of byGroup.slice(0, MAX_GROUP_EXPANSION_RESULTS)) {
        addSelected(item)
      }
      if (byGroup.length > MAX_GROUP_EXPANSION_RESULTS) {
        truncatedGroups.push(
          `${byGroup[0].meta.groupLabel} (loaded ${MAX_GROUP_EXPANSION_RESULTS} of ${byGroup.length}; narrow with \`query\` or exact \`names\`)`
        )
      }
      continue
    }

    const eagerMatch = eagerByLower.get(lower)
    if (eagerMatch) {
      addAlreadyEager(eagerMatch)
      continue
    }

    missing.push(rawName)
  }

  // 2. Keyword query search.
  if (query) {
    const rawParts = query.split(/\s+/g).filter(Boolean)
    const requiredTokens: string[] = []
    const optionalTokens: string[] = []
    for (const part of rawParts) {
      if (part.startsWith('+') && part.length > 1) {
        const toks = tokenizeForSearch(part.slice(1))
        if (toks.length > 0) {
          requiredTokens.push(...toks)
        } else {
          requiredTokens.push(part.slice(1).toLowerCase())
        }
      } else {
        const toks = tokenizeForSearch(part)
        if (toks.length > 0) {
          optionalTokens.push(...toks)
        } else {
          optionalTokens.push(part.toLowerCase())
        }
      }
    }
    const allQueryTokens = [...new Set([...requiredTokens, ...optionalTokens])]
    const normalizedFull = query.replace(/^\+/, '').toLowerCase()

    const ranked = indexed
      .map((item) => ({
        item,
        score: scoreIndexedTool(item, normalizedFull, requiredTokens, allQueryTokens),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.item.tool.name.localeCompare(b.item.tool.name))
      .slice(0, maxResults)

    for (const entry of ranked) {
      addSelected(entry.item)
    }
  }

  // 3. Empty input fallback: load everything if small, otherwise guide the model with group names.
  if (requestedNames.length === 0 && !query) {
    if (indexed.length > 0 && indexed.length <= DEFAULT_TOOL_SEARCH_MAX_RESULTS) {
      for (const item of indexed) {
        addSelected(item)
      }
    } else {
      const groupLabels = [...new Set(indexed.map((item) => item.meta.groupLabel))].sort((a, b) =>
        a.localeCompare(b)
      )
      const hint =
        groupLabels.length > 0
          ? `Pass exact tool names in \`names\` or keywords in \`query\`. Available groups: ${groupLabels.join(', ')}.`
          : 'No deferred tools are active right now.'
      return {
        status: 'ok',
        content: hint,
        durationMs: Date.now() - startedAt,
        payload: {
          kind: 'tool_search',
          loaded: [],
        } satisfies ToolSearchResultPayload,
      }
    }
  }

  // 4. Collect lazy group notes for groups that have not had any tool loaded yet in this context.
  const loadedGroupsBefore = new Set<string>()
  if (params.alreadyLoadedToolNames) {
    for (const priorName of params.alreadyLoadedToolNames) {
      const priorMeta = params.getMeta(priorName)
      if (priorMeta?.groupId) {
        loadedGroupsBefore.add(priorMeta.groupId)
      }
    }
  }
  const deliveredGroupNotes: string[] = []
  const seenNoteGroups = new Set<string>()
  for (const item of selected) {
    const note = item.meta.groupNote?.trim()
    if (!note) {
      continue
    }
    if (loadedGroupsBefore.has(item.meta.groupId) || seenNoteGroups.has(item.meta.groupId)) {
      continue
    }
    seenNoteGroups.add(item.meta.groupId)
    deliveredGroupNotes.push(`${item.meta.groupLabel} notes: ${sanitizeEmDash(note)}`)
  }

  const loadedEntries: ToolSearchLoadedEntry[] = selected.map((item) => ({
    name: item.tool.name,
    shortName: item.shortName,
    groupId: item.meta.groupId,
    groupLabel: item.meta.groupLabel,
  }))
  const loadedTools = loadedEntries.map((entry) => entry.name)

  const lines: string[] = []
  if (loadedTools.length > 0) {
    lines.push(
      `Loaded ${loadedTools.length} ${loadedTools.length === 1 ? 'tool' : 'tools'}: ${loadedTools.join(', ')}. Their full schemas are now available to call.`
    )
  } else if (alreadyEager.length > 0) {
    lines.push(`Already available to call directly: ${alreadyEager.join(', ')}.`)
  } else {
    const groupLabels = [...new Set(indexed.map((item) => item.meta.groupLabel))].sort((a, b) =>
      a.localeCompare(b)
    )
    lines.push(
      groupLabels.length > 0
        ? `No matching deferred tools found. Available groups: ${groupLabels.join(', ')}.`
        : 'No matching deferred tools found.'
    )
  }

  if (truncatedGroups.length > 0) {
    lines.push(`Truncated large match: ${truncatedGroups.join('; ')}.`)
  }
  if (loadedTools.length > 0 && alreadyEager.length > 0) {
    lines.push(`Already available directly: ${alreadyEager.join(', ')}.`)
  }
  if (missing.length > 0) {
    lines.push(`Not found in active deferred tools: ${missing.join(', ')}.`)
  }
  if (deliveredGroupNotes.length > 0) {
    lines.push(...deliveredGroupNotes)
  }

  const payload: ToolSearchResultPayload = {
    kind: 'tool_search',
    ...(query ? { query } : {}),
    ...(requestedNames.length > 0 ? { requestedNames } : {}),
    loaded: loadedEntries,
    ...(alreadyEager.length > 0 ? { alreadyEager } : {}),
    ...(missing.length > 0 ? { missing } : {}),
  }

  return {
    status: 'ok',
    content: lines.join('\n'),
    durationMs: Date.now() - startedAt,
    ...(loadedTools.length > 0 ? { loadedTools } : {}),
    payload,
  }
}

const isToolSearchPayload = (value: unknown): value is ToolSearchResultPayload =>
  isRecord(value) && value.kind === 'tool_search' && Array.isArray(value.loaded)

const summarizeLoadedHeadline = (
  loaded: readonly ToolSearchLoadedEntry[],
  locale?: Locale
): string => {
  if (loaded.length === 0) {
    return toolSearchMessages.translate(locale, 'noMatches')
  }
  const groupLabels = [...new Set(loaded.map((item) => item.groupLabel))]
  if (groupLabels.length === 1) {
    const group = groupLabels[0] ?? ''
    return toolSearchMessages.translate(
      locale,
      loaded.length === 1 ? 'loadedOneFromGroup' : 'loadedManyFromGroup',
      { count: loaded.length, group }
    )
  }
  if (groupLabels.length === 2) {
    return toolSearchMessages.translate(locale, 'loadedManyFromTwoGroups', {
      count: loaded.length,
      first: groupLabels[0] ?? '',
      second: groupLabels[1] ?? '',
    })
  }
  return toolSearchMessages.translate(locale, 'loadedManyAcrossGroups', {
    count: loaded.length,
    groups: groupLabels.length,
  })
}

const formatMetaCount = (count: number, locale?: Locale): string => {
  if (count === 0) {
    return toolSearchMessages.translate(locale, 'metaZero')
  }
  if (count === 1) {
    return toolSearchMessages.translate(locale, 'metaOne')
  }
  return toolSearchMessages.translate(locale, 'metaMany', { count })
}

const ToolSearchStepDetail = ({ entry, renderMarkdown }: ActivityStepDetailProps) => {
  const t = toolSearchMessages.useTranslate()
  const { call, result } = entry
  const payload = isToolSearchPayload(result?.payload) ? result.payload : null
  const lines: string[] = []

  if (payload?.query) {
    lines.push(`**${t('detailQuery')}:** \`${payload.query}\``)
  }
  if (payload?.requestedNames && payload.requestedNames.length > 0) {
    lines.push(
      `**${t('detailRequested')}:** ${payload.requestedNames.map((n) => `\`${n}\``).join(', ')}`
    )
  }
  if (payload && payload.loaded.length > 0) {
    const byGroup = new Map<string, string[]>()
    for (const item of payload.loaded) {
      const list = byGroup.get(item.groupLabel) ?? []
      list.push(item.shortName)
      byGroup.set(item.groupLabel, list)
    }
    const items = [...byGroup.entries()].map(
      ([group, names]) => `- **${group}:** ${names.map((n) => `\`${n}\``).join(', ')}`
    )
    lines.push(`**${t('detailLoaded')}:**\n${items.join('\n')}`)
  } else if (result?.content?.trim()) {
    lines.push(result.content.trim())
  }
  if (payload?.alreadyEager && payload.alreadyEager.length > 0) {
    lines.push(
      `**${t('detailAlreadyAvailable')}:** ${payload.alreadyEager.map((n) => `\`${n}\``).join(', ')}`
    )
  }
  if (payload?.missing && payload.missing.length > 0) {
    lines.push(`**${t('detailNotFound')}:** ${payload.missing.map((n) => `\`${n}\``).join(', ')}`)
  }

  return createElement(
    'div',
    null,
    renderMarkdown({
      content: lines.join('\n\n') || t('noMatches'),
      cacheKey: `tool-search:${call.id}:${result?.status ?? 'running'}`,
    })
  )
}

export const createToolSearchPresenter = (icon?: ReactNode): ToolStepPresenter => ({
  summarize: (_call: ToolCallRecord, result, { streaming, locale }) => {
    const running = !result || result.status === 'running'
    const payload = isToolSearchPayload(result?.payload) ? result.payload : null
    const loaded = payload?.loaded ?? []
    const detail = running
      ? toolSearchMessages.translate(locale, 'running')
      : summarizeLoadedHeadline(loaded, locale)
    const meta = running ? undefined : formatMetaCount(loaded.length, locale)
    return {
      lane: TOOL_SEARCH_CAPABILITY_ID,
      ...(icon !== undefined ? { icon } : {}),
      liveVerb: toolSearchMessages.translate(locale, 'running'),
      detail,
      ...(meta ? { meta } : {}),
      hasDetail: Boolean(payload || result?.content?.trim()),
      stillRunning: running && streaming,
      failed: !running && result.status !== 'ok',
    }
  },
  renderStepDetail: ToolSearchStepDetail,
})
