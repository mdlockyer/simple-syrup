import type { CitedSourceMeta } from '@deepseek-chat/lib-tools'
import type { Locale } from '@deepseek-chat/spine/i18n'
import { getVisibleMessages } from './branches.js'
import { formatDate, sessionTitle } from './format.js'
import { translate } from './messages.js'
import type { AssistantMessage, Session } from './types.js'

export type ExportMarkdownOptions = {
  readonly locale: Locale
  readonly resolveNotice?: (message: AssistantMessage) => string | null
}

type NumberedSource = CitedSourceMeta & { readonly index: number }

const collectReplySources = (message: AssistantMessage): NumberedSource[] => {
  const seen = new Set<string>()
  const sources: NumberedSource[] = []
  for (const block of message.blocks) {
    if (block.type !== 'tool_result') {
      continue
    }
    for (const source of block.sources ?? block.searchResults ?? []) {
      if (!source.url || seen.has(source.url)) {
        continue
      }
      seen.add(source.url)
      sources.push({ ...source, index: sources.length + 1 })
    }
  }
  return sources
}

const collectDeliveredFileNames = (message: AssistantMessage): string[] => {
  const byKey = new Map<string, string>()
  for (const block of message.blocks) {
    if (block.type !== 'tool_result') {
      continue
    }
    for (const file of block.files ?? []) {
      byKey.set(file.path ?? file.name, file.title || file.name)
    }
  }
  return [...byKey.values()]
}

const replaceCitationsWithLinks = (text: string, sources: readonly NumberedSource[]): string => {
  const byIndex = new Map(sources.map((source) => [source.index, source]))
  return text.replace(/\[(?:citation|ref):(\d+)\]/g, (_match, rawIndex: string) => {
    const source = byIndex.get(Number(rawIndex))
    if (!source) {
      return ''
    }
    const safeTitle = (source.title || source.siteName || source.url).replace(/[[\]]/g, '')
    return `[${safeTitle}](${source.url})`
  })
}

/** Sanitizes a conversation title into a safe `.md` filename across macOS, Windows, and Linux. */
export const markdownExportFilename = (title: string, fallback = 'chat'): string => {
  const cleaned = title
    .replace(/[<>:"/\\|?*\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    .trim()
  return `${cleaned || fallback}.md`
}

/**
 * Renders the active visible branch of a single conversation as standalone, portable Markdown.
 * Converts `[citation:N]` / `[ref:N]` markers to clickable links and lists referenced sources and
 * attachments so the exported file stands on its own outside the app.
 */
export const formatSessionAsMarkdown = (
  session: Session,
  { locale, resolveNotice }: ExportMarkdownOptions
): string => {
  const title = sessionTitle(session, translate(locale, 'untitledChat'))
  const userHeading = translate(locale, 'exportMarkdownUserHeading')
  const assistantHeading = translate(locale, 'exportMarkdownAssistantHeading')
  const attachmentsHeading = translate(locale, 'exportMarkdownAttachmentsHeading')
  const filesHeading = translate(locale, 'exportMarkdownFilesHeading')
  const sourcesHeading = translate(locale, 'exportMarkdownSourcesHeading')

  const sections: string[] = [`# ${title}\n\n${formatDate(new Date(session.updatedAt))}`]

  for (const message of getVisibleMessages(session)) {
    if (message.role === 'user') {
      const parts: string[] = [`## ${userHeading}`]
      if (message.files.length > 0) {
        const list = message.files.map((file) => `- ${file.name}`).join('\n')
        parts.push(`**${attachmentsHeading}**\n${list}`)
      }
      if (message.content.trim()) {
        parts.push(message.content.trim())
      }
      sections.push(parts.join('\n\n'))
      continue
    }

    const parts: string[] = [`## ${assistantHeading}`]
    const sources = collectReplySources(message)
    const rawProse = message.blocks
      .flatMap((block) => (block.type === 'text' && !block.isTemplate ? [block.text] : []))
      .join('\n\n')
      .trim()
    const body = rawProse
      ? replaceCitationsWithLinks(rawProse, sources)
      : (resolveNotice?.(message)?.trim() ?? '')
    if (body) {
      parts.push(body)
    }

    const files = collectDeliveredFileNames(message)
    if (files.length > 0) {
      parts.push(`### ${filesHeading}\n\n${files.map((name) => `- ${name}`).join('\n')}`)
    }

    if (sources.length > 0) {
      const sourceLines = sources.map((source) => {
        const label = (source.title || source.siteName || source.url).replace(/[[\]]/g, '')
        return `${source.index}. [${label}](${source.url})`
      })
      parts.push(`### ${sourcesHeading}\n\n${sourceLines.join('\n')}`)
    }

    if (parts.length > 1) {
      sections.push(parts.join('\n\n'))
    }
  }

  return `${sections.join('\n\n---\n\n')}\n`
}
