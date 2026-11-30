import type {
  ActivityStepEntry,
  ArchiveFragment,
  CompactionLedgerSection,
  ToolCallRecord,
  ToolResultRecord,
} from '@deepseek-chat/lib-tools'
import {
  MAX_MCP_TOOL_OUTPUT_BYTES,
  type McpPromptSpec,
  type McpResourceSpec,
  type McpResourceTemplateSpec,
  type McpToolAnnotations,
  type McpToolResultPayload,
  type McpToolSpec,
} from './types.js'

const MODEL_OUTPUT_CHAR_BUDGET = 48_000

const escapeAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Wraps untrusted external MCP text output inside `<mcp_tool_output>` tags, truncating
 * strictly inside the closing tag so prompt framing is never broken.
 */
export const wrapUntrustedMcpOutput = (
  serverName: string,
  toolName: string,
  body: string,
  maxChars = MODEL_OUTPUT_CHAR_BUDGET
): string => {
  const safeBody = body.replace(/<\/mcp_tool_output>/gi, '<\\/mcp_tool_output>')
  const trimmed =
    safeBody.length > maxChars
      ? `${safeBody.slice(0, maxChars)}\n[output truncated to ${maxChars} characters]`
      : safeBody
  return `<mcp_tool_output server="${escapeAttr(serverName)}" tool="${escapeAttr(toolName)}">\n${trimmed}\n</mcp_tool_output>`
}

export type ExtractedMcpContent = {
  readonly textForModel: string
  readonly rawText: string
  readonly images: string[]
  readonly binaryAttachments: {
    readonly name: string
    readonly mimeType: string
    readonly dataBase64?: string
    readonly text?: string
  }[]
  readonly uiResourceUri?: string
}

const extractUiResourceUri = (
  meta: Record<string, unknown> | null | undefined
): string | undefined => {
  if (!meta) {
    return undefined
  }
  const ui = meta.ui
  if (
    ui &&
    typeof ui === 'object' &&
    typeof (ui as { resourceUri?: unknown }).resourceUri === 'string'
  ) {
    const uri = (ui as { resourceUri: string }).resourceUri.trim()
    return uri.startsWith('ui://') ? uri : undefined
  }
  if (typeof meta['io.modelcontextprotocol/ui'] === 'string') {
    const uri = meta['io.modelcontextprotocol/ui'].trim()
    return uri.startsWith('ui://') ? uri : undefined
  }
  return undefined
}

/** Extracts text, structured JSON, images, embedded resources, and optional `ui://` resource URI. */
export const extractMcpCallContent = (params: {
  readonly serverName: string
  readonly toolName: string
  readonly content: readonly Record<string, unknown>[]
  readonly structuredContent?: unknown
  readonly meta?: Record<string, unknown> | null
  readonly toolUiResourceUri?: string
}): ExtractedMcpContent => {
  const textParts: string[] = []
  const images: string[] = []
  const binaryAttachments: ExtractedMcpContent['binaryAttachments'] = []
  let uiResourceUri = extractUiResourceUri(params.meta) ?? params.toolUiResourceUri

  for (const item of params.content) {
    const type = typeof item.type === 'string' ? item.type : ''
    if (type === 'text' && typeof item.text === 'string') {
      textParts.push(item.text)
    } else if (type === 'image' && typeof item.data === 'string') {
      const mime =
        typeof item.mimeType === 'string' && item.mimeType.startsWith('image/')
          ? item.mimeType
          : 'image/png'
      images.push(`data:${mime};base64,${item.data}`)
    } else if (type === 'audio' && typeof item.data === 'string') {
      const mime = typeof item.mimeType === 'string' ? item.mimeType : 'audio/mpeg'
      binaryAttachments.push({
        name: `${params.toolName}-audio.${mime.split('/')[1] ?? 'bin'}`,
        mimeType: mime,
        dataBase64: item.data,
      })
    } else if (type === 'resource' && item.resource && typeof item.resource === 'object') {
      const res = item.resource as Record<string, unknown>
      const uri = typeof res.uri === 'string' ? res.uri : 'resource'
      const mime = typeof res.mimeType === 'string' ? res.mimeType : 'text/plain'
      if (uri.startsWith('ui://') && !uiResourceUri) {
        uiResourceUri = uri
      } else if (typeof res.text === 'string') {
        textParts.push(`[Resource: ${uri}]\n${res.text}`)
      } else if (typeof res.blob === 'string') {
        const name = uri.split('/').at(-1) || `${params.toolName}-resource.bin`
        binaryAttachments.push({ name, mimeType: mime, dataBase64: res.blob })
      }
    } else if (type === 'resource_link' && typeof item.uri === 'string') {
      const label = typeof item.name === 'string' && item.name ? item.name : item.uri
      textParts.push(`[Resource link: ${label} (${item.uri})]`)
    }
  }

  if (params.structuredContent !== undefined && textParts.length === 0) {
    try {
      textParts.push(JSON.stringify(params.structuredContent, null, 2))
    } catch {
      textParts.push(String(params.structuredContent))
    }
  }

  const rawText = textParts.join('\n\n').slice(0, MAX_MCP_TOOL_OUTPUT_BYTES)
  const textForModel = rawText
    ? wrapUntrustedMcpOutput(params.serverName, params.toolName, rawText)
    : wrapUntrustedMcpOutput(
        params.serverName,
        params.toolName,
        images.length > 0 || binaryAttachments.length > 0
          ? 'Tool completed and returned media output.'
          : 'Tool completed with empty output.'
      )

  return {
    textForModel,
    rawText,
    images,
    binaryAttachments,
    ...(uiResourceUri ? { uiResourceUri } : {}),
  }
}

export const parseRawToolSpec = (raw: Record<string, unknown>): McpToolSpec | null => {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) {
    return null
  }
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined
  const description = typeof raw.description === 'string' ? raw.description : ''
  const inputSchema =
    raw.inputSchema && typeof raw.inputSchema === 'object' && !Array.isArray(raw.inputSchema)
      ? (raw.inputSchema as Record<string, unknown>)
      : { type: 'object', properties: {} }
  const outputSchema =
    raw.outputSchema && typeof raw.outputSchema === 'object' && !Array.isArray(raw.outputSchema)
      ? (raw.outputSchema as Record<string, unknown>)
      : undefined
  const rawAnn =
    raw.annotations && typeof raw.annotations === 'object' && !Array.isArray(raw.annotations)
      ? (raw.annotations as Record<string, unknown>)
      : null
  const annotations: McpToolAnnotations | undefined = rawAnn
    ? {
        ...(typeof rawAnn.title === 'string' ? { title: rawAnn.title } : {}),
        ...(typeof rawAnn.readOnlyHint === 'boolean' ? { readOnlyHint: rawAnn.readOnlyHint } : {}),
        ...(typeof rawAnn.destructiveHint === 'boolean'
          ? { destructiveHint: rawAnn.destructiveHint }
          : {}),
        ...(typeof rawAnn.idempotentHint === 'boolean'
          ? { idempotentHint: rawAnn.idempotentHint }
          : {}),
        ...(typeof rawAnn.openWorldHint === 'boolean'
          ? { openWorldHint: rawAnn.openWorldHint }
          : {}),
      }
    : undefined
  const uiResourceUri = extractUiResourceUri(
    raw._meta && typeof raw._meta === 'object' ? (raw._meta as Record<string, unknown>) : null
  )
  return {
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
    ...(uiResourceUri ? { uiResourceUri } : {}),
  }
}

export const parseRawResourceSpec = (raw: Record<string, unknown>): McpResourceSpec | null => {
  const uri = typeof raw.uri === 'string' ? raw.uri.trim() : ''
  if (!uri) {
    return null
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : uri
  return {
    uri,
    name,
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    ...(typeof raw.mimeType === 'string' && raw.mimeType.trim()
      ? { mimeType: raw.mimeType.trim() }
      : {}),
  }
}

export const parseRawResourceTemplateSpec = (
  raw: Record<string, unknown>
): McpResourceTemplateSpec | null => {
  const uriTemplate = typeof raw.uriTemplate === 'string' ? raw.uriTemplate.trim() : ''
  if (!uriTemplate) {
    return null
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : uriTemplate
  return {
    uriTemplate,
    name,
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    ...(typeof raw.mimeType === 'string' && raw.mimeType.trim()
      ? { mimeType: raw.mimeType.trim() }
      : {}),
  }
}

export const parseRawPromptSpec = (raw: Record<string, unknown>): McpPromptSpec | null => {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) {
    return null
  }
  const rawArgs = Array.isArray(raw.arguments) ? raw.arguments : []
  const args = rawArgs.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') {
      return []
    }
    const rec = entry as Record<string, unknown>
    if (typeof rec.name !== 'string' || !rec.name.trim()) {
      return []
    }
    return [
      {
        name: rec.name.trim(),
        ...(typeof rec.description === 'string' && rec.description.trim()
          ? { description: rec.description.trim() }
          : {}),
        ...(typeof rec.required === 'boolean' ? { required: rec.required } : {}),
      },
    ]
  })
  return {
    name,
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    arguments: args,
  }
}

export const expandUriTemplate = (
  template: string,
  values: Readonly<Record<string, string>>
): string =>
  template.replace(/\{([^}]+)\}/g, (_match, rawKey: string) => {
    const key = rawKey.trim()
    return encodeURIComponent(values[key] ?? '')
  })

export const extractUriTemplateParams = (template: string): string[] => {
  const params: string[] = []
  for (const match of template.matchAll(/\{([^}]+)\}/g)) {
    const key = match[1]?.trim()
    if (key && !params.includes(key)) {
      params.push(key)
    }
  }
  return params
}

/** Converts `prompts/get` message arrays into plain draft text + optional attached resources. */
export const formatPromptResultForDraft = (
  messages: readonly Record<string, unknown>[]
): {
  readonly text: string
  readonly attachments: {
    readonly name: string
    readonly mimeType: string
    readonly text?: string
    readonly blobBase64?: string
  }[]
} => {
  const parts: string[] = []
  const attachments: {
    readonly name: string
    readonly mimeType: string
    readonly text?: string
    readonly blobBase64?: string
  }[] = []

  for (const msg of messages) {
    const content = msg.content
    const items = Array.isArray(content) ? content : content ? [content] : []
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const rec = item as Record<string, unknown>
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text.trim())
      } else if (rec.type === 'resource' && rec.resource && typeof rec.resource === 'object') {
        const res = rec.resource as Record<string, unknown>
        const uri = typeof res.uri === 'string' ? res.uri : 'resource.txt'
        const name = uri.split('/').at(-1) || 'resource.txt'
        const mimeType = typeof res.mimeType === 'string' ? res.mimeType : 'text/plain'
        if (typeof res.text === 'string') {
          attachments.push({ name, mimeType, text: res.text })
        } else if (typeof res.blob === 'string') {
          attachments.push({ name, mimeType, blobBase64: res.blob })
        }
      }
    }
  }
  return { text: parts.join('\n\n'), attachments }
}

export const serializeMcpForArchive = (
  call: ToolCallRecord,
  result: ToolResultRecord | undefined
): readonly ArchiveFragment[] => {
  const payload = result?.payload as McpToolResultPayload | undefined
  const heading = payload
    ? `**${payload.serverName}: ${payload.toolTitle || payload.toolName}**`
    : `**MCP tool: \`${call.name}\`**`
  const fragments: ArchiveFragment[] = [{ type: 'MARKDOWN', content: heading, separate: true }]
  if (result && result.status !== 'running' && result.content.trim()) {
    const clean = result.content
      .replace(/^<mcp_tool_output[^>]*>\s*/i, '')
      .replace(/\s*<\/mcp_tool_output>$/i, '')
      .trim()
    if (clean) {
      fragments.push({
        type: 'MARKDOWN',
        content: `\`\`\`text\n${clean.slice(0, 4000)}\n\`\`\``,
        separate: true,
      })
    }
  }
  return fragments
}

export const buildMcpCompactionLedger = (
  entries: readonly ActivityStepEntry[]
): CompactionLedgerSection | null => {
  if (entries.length === 0) {
    return null
  }
  const lines = entries.slice(-20).map(({ call, result }) => {
    const payload = result?.payload as McpToolResultPayload | undefined
    const label = payload ? `${payload.serverName}/${payload.toolName}` : call.name
    const status = result?.status ?? 'running'
    const summary =
      call.input &&
      typeof call.input === 'object' &&
      typeof (call.input as { summary?: unknown }).summary === 'string'
        ? (call.input as { summary: string }).summary.trim()
        : ''
    return summary ? `- ${label} (${status}): ${summary}` : `- ${label} (${status})`
  })
  return { title: 'MCP tool calls', lines }
}
