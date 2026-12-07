import {
  EDIT_FILE_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  PRESENT_FILE_TOOL_NAME,
  PREVIEW_SCREENSHOT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  classifyPreviewKind,
  collectWorkspaceArtifacts,
  createMemorySessionWorkspace,
  findWorkspaceFile,
  formatSize,
  getBasename,
  inferMimeType,
  isTextPreviewKind,
  makeArtifactKey,
  normalizeWorkspacePath,
  type FileRecord,
  type PresentedFile,
  type PreviewCaptureRequest,
  type PreviewCaptureResult,
  type SessionWorkspaceHost,
  type WorkspaceDiskEntry,
} from '../../kernel/index.js'

/** Model-visible client tool definition (client tools carry no `type` field). */
export type FileToolDefinition = {
  readonly name: string
  readonly description: string
  readonly input_schema: Record<string, unknown>
}

const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024
const MAX_PRESENTED_FILE_BYTES = 50 * 1024 * 1024
const MAX_READ_CHARS = 40_000

export type FileTextEdit = {
  old_text: string
  new_text: string
}

export type FileToolActionName =
  | 'write_file'
  | 'present_file'
  | 'edit_file'
  | 'read_file'
  | 'list_files'
  | 'preview_screenshot'

export const PREVIEW_TOOLS: FileToolDefinition[] = [
  {
    name: WRITE_FILE_TOOL_NAME,
    description:
      'Create or overwrite a UTF-8 text file inside this chat session’s outputs/ workspace without opening the user’s File Preview panel yet. Use this to draft HTML, CSS, JS, SVG, Mermaid, or companion data files before visually inspecting them with preview_screenshot and publishing the finished file with present_file.',
    input_schema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: {
          type: 'string',
          description:
            'Relative path inside outputs/ (e.g. "dashboard.html", "styles.css", "diagram.svg", "reports/q4.html").',
        },
        content: {
          type: 'string',
          description: 'Complete UTF-8 text content of the file.',
        },
      },
    },
  },
  {
    name: PRESENT_FILE_TOOL_NAME,
    description:
      'Publish and display a file to the user in the right-side File Preview panel and attach it as a deliverable card in chat. Omit content to present a file already written to outputs/ (by write_file or Python, including binary images, PDFs, or multi-file HTML referencing sibling assets in outputs/); or pass content directly as a one-shot shorthand for standalone text documents. Calling present_file on an existing path increments its version (v2, v3, ...) across replies, or revises the current reply’s version in place.',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description:
            'Relative path in outputs/ (or active host folder when Sandbox is off), e.g. "dashboard.html", "chart.svg", "report.md", "chart.png".',
        },
        content: {
          type: 'string',
          description:
            'Optional full UTF-8 text content. Omit when presenting an existing file already in outputs/.',
        },
        title: {
          type: 'string',
          description: 'Optional concise display title for the file tab and card.',
        },
        mime_type: {
          type: 'string',
          description: 'Optional MIME type (inferred from extension if omitted).',
        },
      },
    },
  },
  {
    name: EDIT_FILE_TOOL_NAME,
    description:
      'Apply targeted search-and-replace edits to a UTF-8 text file in outputs/ (whether an unpresented draft or a previously presented file). Editing a draft updates outputs/ silently without churning presented versions; editing an already-presented file updates outputs/ and refreshes the File Preview panel.',
    input_schema: {
      type: 'object',
      required: ['path', 'edits'],
      properties: {
        path: {
          type: 'string',
          description: 'Path or filename of the text file in outputs/ to update.',
        },
        edits: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['old_text', 'new_text'],
            properties: {
              old_text: {
                type: 'string',
                description: 'Exact existing text snippet to replace (must match uniquely).',
              },
              new_text: {
                type: 'string',
                description: 'Replacement text.',
              },
            },
          },
          description: 'Ordered list of exact text replacements to apply.',
        },
        title: {
          type: 'string',
          description: 'Optional updated display title (used when updating a presented file).',
        },
      },
    },
  },
  {
    name: READ_FILE_TOOL_NAME,
    description:
      'Read the current UTF-8 text content of a file in outputs/, a presented file, or a text-based user attachment in this conversation.',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Path or filename of the file to read.',
        },
      },
    },
  },
  {
    name: LIST_FILES_TOOL_NAME,
    description:
      'List all presented artifacts, unpresented draft files in outputs/ (including files saved by Python), and user attachments available in this conversation.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: PREVIEW_SCREENSHOT_TOOL_NAME,
    description:
      'Render a file from outputs/ (or an image attachment) in an isolated offscreen preview and return a screenshot so you can visually inspect your HTML, SVG, Mermaid diagram, PDF, or raster image before or after calling present_file. For HTML files, resolves sibling assets in outputs/ and also reports document scroll dimensions and any JavaScript console or runtime errors.',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description:
            'Path of the HTML, SVG, Mermaid (.mmd), PDF, or image file in outputs/ (or attachment) to inspect.',
        },
        width: {
          type: 'number',
          description: 'Optional viewport width in CSS pixels (320 to 1920, default 1280).',
        },
        height: {
          type: 'number',
          description: 'Optional viewport height in CSS pixels (240 to 1600, default 800).',
        },
        scroll_y: {
          type: 'number',
          description:
            'Optional vertical scroll offset in CSS pixels for checking lower sections of tall HTML pages (default 0).',
        },
        wait_ms: {
          type: 'number',
          description:
            'Optional extra settle delay in milliseconds after load for JS charts or layout (0 to 2000, default 150).',
        },
      },
    },
  },
]

export const AGENT_PREVIEW_TOOLS: FileToolDefinition[] = [
  {
    name: READ_FILE_TOOL_NAME,
    description:
      'Read the UTF-8 text content of a file in outputs/, a workspace artifact, or a text-based user attachment in this conversation (read-only, truncated after 40,000 characters).',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Path or filename of the file to read.',
        },
      },
    },
  },
  {
    name: LIST_FILES_TOOL_NAME,
    description:
      'List all presented workspace artifacts, draft files in outputs/, and user attachments available in this conversation with their paths, versions, MIME types, and sizes.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: PREVIEW_SCREENSHOT_TOOL_NAME,
    description:
      'Render an HTML, SVG, Mermaid, PDF, or image file from outputs/ (or an image attachment) in an isolated offscreen preview and return a screenshot plus any HTML console errors for visual verification.',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Path of the file in outputs/ or attachment to visually inspect.',
        },
        width: {
          type: 'number',
          description: 'Optional viewport width in CSS pixels (320 to 1920, default 1280).',
        },
        height: {
          type: 'number',
          description: 'Optional viewport height in CSS pixels (240 to 1600, default 800).',
        },
        scroll_y: {
          type: 'number',
          description: 'Optional vertical scroll offset in CSS pixels (default 0).',
        },
        wait_ms: {
          type: 'number',
          description: 'Optional extra settle delay in milliseconds (0 to 2000, default 150).',
        },
      },
    },
  },
]

export const PREVIEW_TOOL_NAMES = new Set(PREVIEW_TOOLS.map((tool) => tool.name))
export const AGENT_PREVIEW_TOOL_NAMES = new Set(AGENT_PREVIEW_TOOLS.map((tool) => tool.name))

export const PREVIEW_TOOL_INSTRUCTIONS = [
  'Workspace Files & File Preview (`write_file`, `edit_file`, `read_file`, `list_files`, `preview_screenshot`, `present_file`):',
  'Each chat has a private per-session `outputs/` workspace on disk. Relative assets in `outputs/` work together natively in the isolated File Preview webview (`<img src="chart.png">`, `<link href="styles.css">`, `<script src="app.js">`, `fetch("./data.json")`), so you do not need to base64-inline images or cram multi-file deliverables into a single blob.',
  'For visual artifacts (HTML pages/apps, SVGs, Mermaid diagrams, or reports embedding charts), use the draft, inspect, and publish loop: write files into `outputs/` with `write_file`, inspect the rendered result with `preview_screenshot` (which renders offscreen without disturbing the user’s panel and reports layout dimensions plus any JavaScript console errors), refine any visual issues with `edit_file`, and call `present_file({ path, title })` once the deliverable looks right. For straightforward standalone text artifacts such as Markdown reports, CSVs, or source files (~25+ lines), you can pass `content` directly to `present_file` in one call. Keep short snippets and conversational explanations inline in chat.',
  'When writing a Markdown report, memo, or doc, write it so a cold reader can follow it on its own: clear actor-verb sentences, plain punctuation, no decorative emojis on headings, and every number, link, and caveat intact. Plan files briefly in your thinking rather than drafting the entire file inside thinking, and summarize what you built or changed in your chat reply instead of pasting the full file back. Helper assets in `outputs/` persist locally with this chat; call `present_file` on any companion file you also want individually downloadable or included in exported chat backups.',
].join('\n')

export const AGENT_PREVIEW_TOOL_INSTRUCTIONS = [
  '**Workspace Files (`list_files`, `read_file`, `preview_screenshot`).**',
  'You have read-only access to the conversation’s `outputs/` workspace (both presented artifacts and unpresented drafts) and user attachments. Call `list_files` to discover available paths, versions, MIME types, and sizes; call `read_file` to inspect UTF-8 text files (truncated after 40,000 characters); and call `preview_screenshot` to visually inspect rendered HTML, SVG, Mermaid, PDF, or image files. You cannot create or edit files; return exact filenames, visual findings, section headings, or line excerpts so the lead can make edits.',
].join('\n\n')

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const bytesToBase64 = (bytes: Uint8Array): string => {
  const chunkSize = 0x2000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

const countOccurrences = (haystack: string, needle: string): number => {
  if (!needle) {
    return 0
  }
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) {
      break
    }
    count++
    pos = idx + needle.length
  }
  return count
}

/** 依次应用精确文本替换；未找到或命中多处时抛出明确错误 */
export const applyTextEdits = (
  original: string,
  edits: FileTextEdit[],
  pathLabel: string
): string => {
  let next = original
  for (let i = 0; i < edits.length; i++) {
    const { old_text: oldText, new_text: newText } = edits[i]
    if (!oldText) {
      throw new Error(`Edit #${i + 1} has empty old_text.`)
    }
    const matches = countOccurrences(next, oldText)
    if (matches === 0) {
      throw new Error(
        `Edit #${i + 1} old_text not found in "${pathLabel}". Call read_file to inspect the current contents.`
      )
    }
    if (matches > 1) {
      throw new Error(
        `Edit #${i + 1} old_text matched ${matches} places in "${pathLabel}". Include more surrounding lines so it matches once.`
      )
    }
    const idx = next.indexOf(oldText)
    next = next.slice(0, idx) + newText + next.slice(idx + oldText.length)
  }
  return next
}

const findDiskEntry = (
  entries: readonly WorkspaceDiskEntry[],
  queryPath: string
): WorkspaceDiskEntry | null => {
  const normalized = normalizeWorkspacePath(queryPath)
  if (!normalized) {
    return null
  }
  const exact = entries.find((entry) => entry.path === normalized)
  if (exact) {
    return exact
  }
  const lower = normalized.toLowerCase()
  return (
    entries.find(
      (entry) =>
        entry.path.toLowerCase() === lower || getBasename(entry.path).toLowerCase() === lower
    ) ?? null
  )
}

const clampNumber = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

export type PreviewToolRunResult = {
  status: 'ok' | 'error'
  text: string
  images?: string[]
  previewImages?: string[]
  file?: {
    ref: PresentedFile
    blob: Blob
    artifactKey: string
  }
  fileAction: {
    tool: FileToolActionName
    path: string
    title?: string
    version?: number
  }
  durationMs: number
}

export const runPreviewTool = async (
  toolName: string,
  rawInput: unknown,
  context: {
    records: readonly FileRecord[]
    /** The reply this call belongs to: saves within one reply form one version. */
    replyId: string
    sessionId?: string
    workspace?: SessionWorkspaceHost
    hostDirs?: readonly string[]
    capture?: (request: PreviewCaptureRequest) => Promise<PreviewCaptureResult>
    renderMermaidSvg?: (code: string) => Promise<string>
    loadFile: (id: string) => Promise<Blob | undefined>
    newId: () => string
    /** Present only when upstream JSON parsing failed (e.g. truncated tool_use arguments). */
    inputJson?: string
  }
): Promise<PreviewToolRunResult> => {
  const startedAt = Date.now()
  const sessionId = context.sessionId ?? 'default'
  const workspace = context.workspace ?? createMemorySessionWorkspace()
  /** 同一条回复内再次保存沿用最新版本号，否则加一 */
  const versionAfter = (latest: { version: number; messageId: string } | undefined) =>
    latest === undefined
      ? { version: 1, revised: false }
      : latest.messageId === context.replyId
        ? { version: latest.version, revised: true }
        : { version: latest.version + 1, revised: false }
  const input =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {}
  const rawPath = typeof input.path === 'string' ? input.path : ''
  const cleanPath = normalizeWorkspacePath(rawPath)
  const fallbackTool: FileToolActionName =
    toolName === WRITE_FILE_TOOL_NAME
      ? 'write_file'
      : toolName === EDIT_FILE_TOOL_NAME
        ? 'edit_file'
        : toolName === READ_FILE_TOOL_NAME
          ? 'read_file'
          : toolName === LIST_FILES_TOOL_NAME
            ? 'list_files'
            : toolName === PREVIEW_SCREENSHOT_TOOL_NAME
              ? 'preview_screenshot'
              : 'present_file'

  try {
    if (typeof context.inputJson === 'string' && context.inputJson.trim().length > 0) {
      throw new Error(
        `${fallbackTool} received incomplete or invalid JSON arguments and could not be parsed. Retry with valid JSON or a smaller update.`
      )
    }

    if (toolName === LIST_FILES_TOOL_NAME) {
      const artifacts = collectWorkspaceArtifacts(context.records)
      const presentedPaths = new Set(artifacts.map((item) => item.path.toLowerCase()))
      const diskEntries = await workspace.list(sessionId).catch(() => [] as WorkspaceDiskEntry[])
      const drafts = diskEntries.filter((entry) => !presentedPaths.has(entry.path.toLowerCase()))
      const uploadsSeen = new Set<string>()
      const uploads = context.records.filter((record) => {
        if (record.kind !== 'upload' || uploadsSeen.has(record.fileId)) {
          return false
        }
        uploadsSeen.add(record.fileId)
        return true
      })
      if (artifacts.length === 0 && drafts.length === 0 && uploads.length === 0) {
        return {
          status: 'ok',
          text: 'No workspace files, drafts, or user attachments exist in this conversation yet.',
          fileAction: { tool: 'list_files', path: '' },
          durationMs: Date.now() - startedAt,
        }
      }
      const lines: string[] = []
      if (artifacts.length > 0) {
        lines.push('Presented workspace artifacts:')
        for (const item of artifacts) {
          const latest = item.latest
          const kind = classifyPreviewKind(latest.name, latest.mimeType)
          const readable = isTextPreviewKind(kind) ? 'readable via read_file' : 'binary'
          const titlePart = item.title ? `, title: "${item.title}"` : ''
          lines.push(
            `- ${item.path} (v${latest.version}, ${latest.mimeType}, ${formatSize(latest.size)}, ${readable}${titlePart})`
          )
        }
      }
      if (drafts.length > 0) {
        if (lines.length > 0) {
          lines.push('')
        }
        lines.push('Draft files in outputs/ (not yet presented):')
        for (const draft of drafts) {
          const mimeType = inferMimeType(draft.path, draft.mimeType)
          const kind = classifyPreviewKind(draft.path, mimeType)
          const readable = isTextPreviewKind(kind) ? 'readable via read_file' : 'binary'
          lines.push(`- ${draft.path} (${mimeType}, ${formatSize(draft.size)}, ${readable})`)
        }
      }
      if (uploads.length > 0) {
        if (lines.length > 0) {
          lines.push('')
        }
        lines.push('User attachments:')
        for (const upload of uploads) {
          const kind = classifyPreviewKind(upload.name, upload.mimeType)
          const readable = isTextPreviewKind(kind)
            ? 'readable via read_file'
            : 'binary/non-text (not readable via read_file)'
          lines.push(
            `- ${upload.name} (${upload.mimeType}, ${formatSize(upload.size)}, ${readable})`
          )
        }
      }
      return {
        status: 'ok',
        text: lines.join('\n'),
        fileAction: { tool: 'list_files', path: '' },
        durationMs: Date.now() - startedAt,
      }
    }

    if (!cleanPath) {
      throw new Error('path must be a non-empty relative file path (e.g. "report.md").')
    }

    if (toolName === WRITE_FILE_TOOL_NAME) {
      if (typeof input.content !== 'string') {
        throw new Error('write_file requires the file text in `content`.')
      }
      const bytes = utf8Encoder.encode(input.content)
      if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
        throw new Error(
          `File "${cleanPath}" (${formatSize(bytes.byteLength)}) exceeds the ${formatSize(MAX_TEXT_FILE_BYTES)} text file limit.`
        )
      }
      const saved = await workspace.write(sessionId, cleanPath, bytes)
      const mimeType = inferMimeType(saved.path, saved.mimeType)
      return {
        status: 'ok',
        text: `Wrote "${saved.path}" (${mimeType}, ${formatSize(saved.size)}) to outputs/. Use preview_screenshot to visually inspect visual files, or present_file to publish it to the user.`,
        fileAction: {
          tool: 'write_file',
          path: saved.path,
        },
        durationMs: Date.now() - startedAt,
      }
    }

    if (toolName === PRESENT_FILE_TOOL_NAME) {
      const hasContent = input.content !== undefined
      if (hasContent && typeof input.content !== 'string') {
        throw new Error('present_file `content` must be a string when provided.')
      }

      let resolvedPath = cleanPath
      let bytes: Uint8Array
      let mimeType: string

      if (typeof input.content === 'string') {
        bytes = utf8Encoder.encode(input.content)
        if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
          throw new Error(
            `File "${cleanPath}" (${formatSize(bytes.byteLength)}) exceeds the ${formatSize(MAX_TEXT_FILE_BYTES)} text preview limit.`
          )
        }
        mimeType = inferMimeType(
          cleanPath,
          typeof input.mime_type === 'string' ? input.mime_type : null
        )
        const saved = await workspace.write(sessionId, cleanPath, bytes)
        resolvedPath = saved.path
      } else {
        const diskEntries = await workspace.list(sessionId).catch(() => [] as WorkspaceDiskEntry[])
        const diskMatch = findDiskEntry(diskEntries, cleanPath)
        const lookupPath = diskMatch?.path ?? cleanPath
        let diskBytes = await workspace.read(sessionId, lookupPath)
        let fromHostFallback = false

        if (!diskBytes && context.hostDirs && context.hostDirs.length > 0) {
          diskBytes = await workspace.read(sessionId, rawPath.trim() || cleanPath, context.hostDirs)
          fromHostFallback = diskBytes !== null
        }

        if (!diskBytes) {
          const existingRecord = findWorkspaceFile(context.records, cleanPath, {
            includeUploads: false,
          })
          if (existingRecord) {
            const existingBlob = await context.loadFile(existingRecord.fileId)
            if (existingBlob) {
              diskBytes = new Uint8Array(await existingBlob.arrayBuffer())
              resolvedPath = existingRecord.path
            }
          }
        } else {
          resolvedPath = lookupPath
        }

        if (!diskBytes) {
          throw new Error(
            `File "${cleanPath}" was not found in outputs/. Write it first with write_file or Python, or pass content directly to present_file.`
          )
        }
        if (diskBytes.byteLength > MAX_PRESENTED_FILE_BYTES) {
          throw new Error(
            `File "${resolvedPath}" (${formatSize(diskBytes.byteLength)}) exceeds the ${formatSize(MAX_PRESENTED_FILE_BYTES)} file size limit.`
          )
        }
        bytes = diskBytes
        if (fromHostFallback) {
          const mirrored = await workspace.write(sessionId, resolvedPath, bytes)
          resolvedPath = mirrored.path
        }
        mimeType = inferMimeType(
          resolvedPath,
          typeof input.mime_type === 'string' ? input.mime_type : null
        )
      }

      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType })
      const existing = collectWorkspaceArtifacts(context.records).find(
        (item) => item.path.toLowerCase() === resolvedPath.toLowerCase()
      )
      const canonicalPath = existing?.path ?? resolvedPath
      const { version, revised } = versionAfter(existing?.latest)
      const title =
        typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined
      const name = getBasename(canonicalPath)
      const ref: PresentedFile = {
        id: context.newId(),
        name,
        path: canonicalPath,
        ...(title ? { title } : {}),
        size: blob.size,
        mimeType,
        version,
        source: 'model',
      }
      return {
        status: 'ok',
        text: `Presented "${canonicalPath}" (v${version}${revised ? ', revised in this reply' : ''}, ${mimeType}, ${formatSize(blob.size)}) in the user's File Preview panel.`,
        file: {
          ref,
          blob,
          artifactKey: makeArtifactKey(canonicalPath),
        },
        fileAction: {
          tool: 'present_file',
          path: canonicalPath,
          ...(title ? { title } : {}),
          version,
        },
        durationMs: Date.now() - startedAt,
      }
    }

    if (toolName === EDIT_FILE_TOOL_NAME) {
      const rawEdits = Array.isArray(input.edits) ? input.edits : []
      if (rawEdits.length === 0) {
        throw new Error('edits must be a non-empty array of { old_text, new_text } objects.')
      }
      const edits: FileTextEdit[] = rawEdits.map((item, idx) => {
        if (!item || typeof item !== 'object') {
          throw new Error(`Edit #${idx + 1} must be an object with old_text and new_text.`)
        }
        const rec = item as Record<string, unknown>
        if (typeof rec.old_text !== 'string' || typeof rec.new_text !== 'string') {
          throw new Error(`Edit #${idx + 1} requires string old_text and new_text.`)
        }
        return { old_text: rec.old_text, new_text: rec.new_text }
      })

      const presentedTarget = findWorkspaceFile(context.records, cleanPath, {
        includeUploads: false,
      })
      const diskEntries = await workspace.list(sessionId).catch(() => [] as WorkspaceDiskEntry[])
      const diskMatch = findDiskEntry(diskEntries, presentedTarget?.path ?? cleanPath)
      const targetPath = presentedTarget?.path ?? diskMatch?.path ?? cleanPath
      const targetName = getBasename(targetPath)
      const targetMime = inferMimeType(targetPath, presentedTarget?.mimeType ?? diskMatch?.mimeType)

      let previousBytes = await workspace.read(sessionId, targetPath)
      if (!previousBytes && presentedTarget) {
        const existingBlob = await context.loadFile(presentedTarget.fileId)
        if (existingBlob) {
          previousBytes = new Uint8Array(await existingBlob.arrayBuffer())
        }
      }
      if (!previousBytes) {
        throw new Error(
          `File "${cleanPath}" was not found in outputs/. Create it first with write_file or present_file.`
        )
      }

      const kind = classifyPreviewKind(targetName, targetMime)
      if (!isTextPreviewKind(kind)) {
        throw new Error(`Cannot text-edit non-text file "${targetPath}" (${targetMime}).`)
      }

      const previousText = utf8Decoder.decode(previousBytes)
      const updatedText = applyTextEdits(previousText, edits, targetPath)
      const updatedBytes = utf8Encoder.encode(updatedText)
      if (updatedBytes.byteLength > MAX_TEXT_FILE_BYTES) {
        throw new Error(
          `Updated file "${targetPath}" (${formatSize(updatedBytes.byteLength)}) exceeds the ${formatSize(MAX_TEXT_FILE_BYTES)} text preview limit.`
        )
      }

      await workspace.write(sessionId, targetPath, updatedBytes)

      if (!presentedTarget) {
        return {
          status: 'ok',
          text: `Updated draft "${targetPath}" (${edits.length} ${edits.length === 1 ? 'edit' : 'edits'}, ${formatSize(updatedBytes.byteLength)}) in outputs/.`,
          fileAction: {
            tool: 'edit_file',
            path: targetPath,
          },
          durationMs: Date.now() - startedAt,
        }
      }

      const blob = new Blob([updatedBytes as Uint8Array<ArrayBuffer>], { type: targetMime })
      const { version, revised } = versionAfter(presentedTarget)
      const title =
        typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : (presentedTarget.title ?? undefined)
      const ref: PresentedFile = {
        id: context.newId(),
        name: targetName,
        path: targetPath,
        ...(title ? { title } : {}),
        size: blob.size,
        mimeType: targetMime,
        version,
        source: 'model',
      }
      return {
        status: 'ok',
        text: `Updated "${targetPath}" ${revised ? `(still v${version}, revised in this reply; ` : `to v${version} (`}${edits.length} ${edits.length === 1 ? 'edit' : 'edits'}, ${formatSize(blob.size)}) in outputs/ and the File Preview panel.`,
        file: {
          ref,
          blob,
          artifactKey: makeArtifactKey(targetPath),
        },
        fileAction: {
          tool: 'edit_file',
          path: targetPath,
          ...(title ? { title } : {}),
          version,
        },
        durationMs: Date.now() - startedAt,
      }
    }

    if (toolName === READ_FILE_TOOL_NAME) {
      const diskEntries = await workspace.list(sessionId).catch(() => [] as WorkspaceDiskEntry[])
      const diskMatch = findDiskEntry(diskEntries, cleanPath)
      const recordTarget = findWorkspaceFile(context.records, diskMatch?.path ?? cleanPath, {
        includeUploads: true,
      })

      let resolvedPath = diskMatch?.path ?? recordTarget?.path ?? cleanPath
      let resolvedMime = inferMimeType(
        resolvedPath,
        recordTarget?.mimeType ?? diskMatch?.mimeType ?? null
      )
      let version = recordTarget?.version
      let bytes = diskMatch
        ? await workspace.read(sessionId, diskMatch.path)
        : await workspace.read(sessionId, cleanPath)

      if (!bytes && recordTarget) {
        const blob = await context.loadFile(recordTarget.fileId)
        if (!blob) {
          throw new Error(`File "${recordTarget.path}" content is not available locally.`)
        }
        bytes = new Uint8Array(await blob.arrayBuffer())
        resolvedPath = recordTarget.path
        resolvedMime = inferMimeType(recordTarget.name, recordTarget.mimeType)
      }

      if (!bytes) {
        throw new Error(`File "${cleanPath}" was not found in this conversation.`)
      }

      const kind = classifyPreviewKind(getBasename(resolvedPath), resolvedMime)
      if (!isTextPreviewKind(kind)) {
        throw new Error(
          `File "${resolvedPath}" (${resolvedMime}, ${formatSize(bytes.byteLength)}) is not a UTF-8 text file.`
        )
      }

      const fullText = utf8Decoder.decode(bytes)
      const truncated = fullText.length > MAX_READ_CHARS
      const body = truncated
        ? `${fullText.slice(0, MAX_READ_CHARS)}\n\n[Truncated after ${MAX_READ_CHARS.toLocaleString()} of ${fullText.length.toLocaleString()} characters]`
        : fullText
      const versionPart = version !== undefined ? `v${version}, ` : 'draft, '
      return {
        status: 'ok',
        text: `File: ${resolvedPath} (${versionPart}${resolvedMime}, ${formatSize(bytes.byteLength)})\n\n${body}`,
        fileAction: {
          tool: 'read_file',
          path: resolvedPath,
          ...(version !== undefined ? { version } : {}),
        },
        durationMs: Date.now() - startedAt,
      }
    }

    if (toolName === PREVIEW_SCREENSHOT_TOOL_NAME) {
      if (!context.capture) {
        throw new Error('Offscreen visual preview capture is not available in this host.')
      }

      const diskEntries = await workspace.list(sessionId).catch(() => [] as WorkspaceDiskEntry[])
      const diskMatch = findDiskEntry(diskEntries, cleanPath)
      const recordTarget = findWorkspaceFile(context.records, diskMatch?.path ?? cleanPath, {
        includeUploads: true,
      })

      let resolvedPath = diskMatch?.path ?? recordTarget?.path ?? cleanPath
      let resolvedMime = inferMimeType(
        resolvedPath,
        recordTarget?.mimeType ?? diskMatch?.mimeType ?? null
      )
      let bytes = diskMatch
        ? await workspace.read(sessionId, diskMatch.path)
        : await workspace.read(sessionId, cleanPath)

      if (!bytes && recordTarget) {
        const blob = await context.loadFile(recordTarget.fileId)
        if (blob) {
          bytes = new Uint8Array(await blob.arrayBuffer())
          resolvedPath = recordTarget.path
          resolvedMime = inferMimeType(recordTarget.name, recordTarget.mimeType)
        }
      }

      if (!bytes) {
        throw new Error(
          `File "${cleanPath}" was not found in outputs/ or conversation attachments.`
        )
      }

      const kind = classifyPreviewKind(getBasename(resolvedPath), resolvedMime)
      if (
        kind !== 'html' &&
        kind !== 'svg' &&
        kind !== 'mermaid' &&
        kind !== 'pdf' &&
        kind !== 'image'
      ) {
        throw new Error(
          `Cannot visually render "${resolvedPath}" (${resolvedMime}). Use read_file to inspect text files.`
        )
      }

      const width = clampNumber(input.width, 1280, 320, 1920)
      const height = clampNumber(input.height, 800, 240, 1600)
      const scrollY = clampNumber(input.scroll_y, 0, 0, 50_000)
      const waitMs = clampNumber(input.wait_ms, 150, 0, 2000)

      let captureBytes = bytes
      let captureMime = resolvedMime
      if (kind === 'mermaid') {
        if (!context.renderMermaidSvg) {
          throw new Error('Mermaid rendering is not available in this host.')
        }
        const source = utf8Decoder.decode(bytes)
        const svg = await context.renderMermaidSvg(source)
        if (!svg.trim()) {
          throw new Error(`Mermaid diagram "${resolvedPath}" rendered empty output.`)
        }
        captureBytes = utf8Encoder.encode(svg)
        captureMime = 'image/svg+xml'
      } else if (kind === 'html') {
        captureMime = 'text/html'
      } else if (kind === 'svg') {
        captureMime = 'image/svg+xml'
      } else if (kind === 'pdf') {
        captureMime = 'application/pdf'
      }

      const captured = await context.capture({
        sessionId,
        entryPath: resolvedPath,
        bytesBase64: bytesToBase64(captureBytes),
        mimeType: captureMime,
        width,
        height,
        scrollY,
        waitMs,
        maxWidth: 1280,
      })

      const lines: string[] = []
      if (kind === 'image') {
        lines.push(
          `Loaded image "${resolvedPath}" (${captured.width}x${captured.height} px, ${formatSize(bytes.byteLength)}).`
        )
      } else if (kind === 'html') {
        const scrollInfo =
          captured.scrollWidth && captured.scrollHeight
            ? `, document ${captured.scrollWidth}x${captured.scrollHeight} px`
            : ''
        const scrollOffset = scrollY > 0 ? `, scroll_y=${scrollY}` : ''
        lines.push(
          `Rendered "${resolvedPath}" at ${captured.width}x${captured.height} CSS px${scrollInfo}${scrollOffset}.`
        )
        if (captured.consoleErrors.length > 0) {
          lines.push(`Console/runtime errors (${captured.consoleErrors.length}):`)
          for (const err of captured.consoleErrors) {
            lines.push(`- ${err}`)
          }
        } else {
          lines.push('No JavaScript console or runtime errors.')
        }
      } else {
        lines.push(
          `Rendered "${resolvedPath}" (${kind.toUpperCase()}) at ${captured.width}x${captured.height} CSS px.`
        )
      }

      return {
        status: 'ok',
        text: lines.join('\n'),
        images: [captured.dataUrl],
        previewImages: [captured.dataUrl],
        fileAction: {
          tool: 'preview_screenshot',
          path: resolvedPath,
        },
        durationMs: Date.now() - startedAt,
      }
    }

    throw new Error(`Unknown preview tool: ${toolName}`)
  } catch (error) {
    return {
      status: 'error',
      text: error instanceof Error ? error.message : String(error),
      fileAction: {
        tool: fallbackTool,
        path: cleanPath || rawPath || 'file',
      },
      durationMs: Date.now() - startedAt,
    }
  }
}
