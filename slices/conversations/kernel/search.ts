import { getVisibleMessages } from './branches.js'
import { sortArchivedSessions, type Session, type SessionSummary } from './types.js'

const MAX_CHUNK_CHARS = 4_000
const MAX_SESSION_INDEX_CHARS = 48_000
const SNIPPET_RADIUS = 56

export type SessionSearchChunk = {
  readonly messageId: string
  /** Assistant reply ID owning this turn in the transcript (used by `reading.revealTurn`). */
  readonly turnMessageId: string
  readonly text: string
}

/**
 * Compact plain-text search entry persisted alongside `sessionSummaries` in IndexedDB v2.
 * Stores only visible-branch prose and file names — never base64 payloads, hidden reasoning,
 * or raw tool scrape dumps — so `Cmd+K` stays instant without hydrating the 5-session LRU cache.
 */
export type SessionSearchEntry = {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly chunks: readonly SessionSearchChunk[]
  readonly fileNames: readonly string[]
}

export type SessionSearchHit = {
  readonly session: SessionSummary
  readonly section: 'pinned' | 'recent' | 'results' | 'archived'
  readonly matchKind: 'recent' | 'title' | 'file' | 'message'
  readonly snippet?: string
  readonly matchedFileName?: string
  readonly matchedTurnId?: string
  readonly highlightTerms: readonly string[]
}

export type HighlightSegment = {
  readonly text: string
  readonly match: boolean
}

const normalizeSearchText = (raw: string): string =>
  raw
    .replace(/\[(?:citation|ref):\d+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/** Extracts a compact, bounded search entry from a full session's active visible branch. */
export const extractSessionSearchEntry = (session: Session): SessionSearchEntry => {
  const visible = getVisibleMessages(session)
  const chunks: SessionSearchChunk[] = []
  const fileNamesSet = new Set<string>()
  let remaining = MAX_SESSION_INDEX_CHARS

  for (let i = 0; i < visible.length; i += 1) {
    const message = visible[i]
    if (!message) {
      continue
    }
    if (message.role === 'user') {
      for (const file of message.files) {
        if (file.name.trim()) {
          fileNamesSet.add(file.name.trim())
        }
      }
      const next = visible[i + 1]
      const turnMessageId = next?.role === 'assistant' ? next.id : message.id
      const normalized = normalizeSearchText(message.content)
      if (normalized && remaining > 0) {
        const text = normalized.slice(0, Math.min(MAX_CHUNK_CHARS, remaining))
        remaining -= text.length
        chunks.push({ messageId: message.id, turnMessageId, text })
      }
      continue
    }

    for (const block of message.blocks) {
      if (block.type === 'tool_result') {
        for (const file of block.files ?? []) {
          const name = (file.title || file.name).trim()
          if (name) {
            fileNamesSet.add(name)
          }
          if (file.name.trim()) {
            fileNamesSet.add(file.name.trim())
          }
        }
      }
    }
    const rawProse = message.blocks
      .flatMap((block) => (block.type === 'text' && !block.isTemplate ? [block.text] : []))
      .join(' ')
    const normalized = normalizeSearchText(rawProse)
    if (normalized && remaining > 0) {
      const text = normalized.slice(0, Math.min(MAX_CHUNK_CHARS, remaining))
      remaining -= text.length
      chunks.push({ messageId: message.id, turnMessageId: message.id, text })
    }
  }

  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    ...(session.pinned && !session.archived ? { pinned: true } : {}),
    ...(session.archived ? { archived: true } : {}),
    chunks,
    fileNames: [...fileNamesSet],
  }
}

export const tokenizeSearchQuery = (query: string): string[] => {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const part of query.trim().toLowerCase().split(/\s+/)) {
    if (part && !seen.has(part)) {
      seen.add(part)
      terms.push(part)
    }
  }
  return terms
}

const buildSnippet = (text: string, terms: readonly string[]): string => {
  const lower = text.toLowerCase()
  let earliest = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx
    }
  }
  if (earliest === -1) {
    return text.length > SNIPPET_RADIUS * 2
      ? `${text.slice(0, SNIPPET_RADIUS * 2).trimEnd()}…`
      : text
  }
  const start = Math.max(0, earliest - SNIPPET_RADIUS)
  const end = Math.min(text.length, earliest + SNIPPET_RADIUS + 36)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).trim()}${suffix}`
}

const containsAllTerms = (haystackLower: string, terms: readonly string[]): boolean =>
  terms.every((term) => haystackLower.includes(term))

/**
 * Pure ranked search across sessions:
 * - Empty query: returns active Pinned sessions first, then active Recent sessions (falling back
 *   to Archived sessions sorted newest-archived-first only when zero active sessions exist).
 * - Non-empty query: multi-term AND matching across title, file names, and visible turns across
 *   both active and archived chats; ranks title matches > file name matches > single-turn matches
 *   > cross-turn matches with recency tie-breaking, returning active hits in `results` followed by
 *   archived hits in `archived`.
 */
export const searchSessions = (
  summaries: readonly SessionSummary[],
  entriesById: ReadonlyMap<string, SessionSearchEntry>,
  query: string,
  { limit = 30 }: { readonly limit?: number } = {}
): SessionSearchHit[] => {
  const terms = tokenizeSearchQuery(query)

  if (terms.length === 0) {
    const pinned: SessionSearchHit[] = []
    const recent: SessionSearchHit[] = []
    for (const session of summaries) {
      if (session.archived) {
        continue
      }
      if (session.pinned) {
        pinned.push({ session, section: 'pinned', matchKind: 'recent', highlightTerms: [] })
      } else {
        recent.push({ session, section: 'recent', matchKind: 'recent', highlightTerms: [] })
      }
    }
    if (pinned.length > 0 || recent.length > 0) {
      return [...pinned, ...recent].slice(0, limit)
    }
    return sortArchivedSessions(summaries)
      .slice(0, limit)
      .map((session) => ({
        session,
        section: 'archived' as const,
        matchKind: 'recent' as const,
        highlightTerms: [],
      }))
  }

  const activeScored: Array<{ score: number; hit: SessionSearchHit }> = []
  const archivedScored: Array<{ score: number; hit: SessionSearchHit }> = []

  const pushHit = (score: number, hit: SessionSearchHit) => {
    if (hit.section === 'archived') {
      archivedScored.push({ score, hit })
    } else {
      activeScored.push({ score, hit })
    }
  }

  for (const session of summaries) {
    const section = session.archived ? 'archived' : 'results'
    const pinBonus = !session.archived && session.pinned ? 5 : 0
    const entry = entriesById.get(session.id)
    const titleLower = session.title.toLowerCase()
    const fullQuery = terms.join(' ')

    if (titleLower && containsAllTerms(titleLower, terms)) {
      const exactBonus = titleLower === fullQuery ? 40 : titleLower.startsWith(fullQuery) ? 20 : 0
      pushHit(300 + exactBonus + pinBonus, {
        session,
        section,
        matchKind: 'title',
        highlightTerms: terms,
      })
      continue
    }

    const matchedFile = entry?.fileNames.find((name) => containsAllTerms(name.toLowerCase(), terms))
    if (matchedFile) {
      pushHit(200 + pinBonus, {
        session,
        section,
        matchKind: 'file',
        matchedFileName: matchedFile,
        snippet: matchedFile,
        highlightTerms: terms,
      })
      continue
    }

    if (!entry) {
      continue
    }

    // Prefer a single turn that contains all query terms.
    let singleChunkMatch: SessionSearchChunk | undefined
    for (let i = entry.chunks.length - 1; i >= 0; i -= 1) {
      const chunk = entry.chunks[i]
      if (chunk && containsAllTerms(chunk.text.toLowerCase(), terms)) {
        singleChunkMatch = chunk
        break
      }
    }
    if (singleChunkMatch) {
      pushHit(120 + pinBonus, {
        session,
        section,
        matchKind: 'message',
        snippet: buildSnippet(singleChunkMatch.text, terms),
        matchedTurnId: singleChunkMatch.turnMessageId,
        highlightTerms: terms,
      })
      continue
    }

    // Cross-field AND match across title + files + turns (e.g. title word + message word).
    const combinedParts = [
      titleLower,
      ...entry.fileNames.map((name) => name.toLowerCase()),
      ...entry.chunks.map((chunk) => chunk.text.toLowerCase()),
    ]
    const combined = combinedParts.join(' ')
    if (!containsAllTerms(combined, terms)) {
      continue
    }

    const bestChunk = entry.chunks.find((chunk) => {
      const lower = chunk.text.toLowerCase()
      return terms.some((term) => lower.includes(term))
    })
    pushHit(80 + pinBonus, {
      session,
      section,
      matchKind: 'message',
      snippet: bestChunk ? buildSnippet(bestChunk.text, terms) : undefined,
      matchedTurnId: bestChunk?.turnMessageId,
      highlightTerms: terms,
    })
  }

  const byRank = (
    a: { score: number; hit: SessionSearchHit },
    b: { score: number; hit: SessionSearchHit }
  ) => b.score - a.score || b.hit.session.updatedAt - a.hit.session.updatedAt

  activeScored.sort(byRank)
  archivedScored.sort(byRank)
  return [...activeScored, ...archivedScored].slice(0, limit).map((item) => item.hit)
}

/** Splits plain text into alternating non-matching and matching segments for safe React rendering. */
export const splitHighlightSegments = (
  text: string,
  terms: readonly string[]
): HighlightSegment[] => {
  if (!text || terms.length === 0) {
    return text ? [{ text, match: false }] : []
  }
  const escaped = terms
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (escaped.length === 0) {
    return [{ text, match: false }]
  }
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi')
  const segments: HighlightSegment[] = []
  let lastIndex = 0
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0
    if (start > lastIndex) {
      segments.push({ text: text.slice(lastIndex, start), match: false })
    }
    if (match[0]) {
      segments.push({ text: match[0], match: true })
    }
    lastIndex = start + match[0].length
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false })
  }
  return segments
}
