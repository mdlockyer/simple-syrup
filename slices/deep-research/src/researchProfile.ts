import type {
  AgentProfileSpec,
  AgentSourceSpec,
  AgentToolResultEvidence,
  ToolDefinition,
} from '@simple-syrup/lib-tools'

export const RESEARCH_PROFILE_ID = 'research'
export const FINISH_RESEARCH_TOOL_NAME = 'finish_research'

export type DeepResearchParams = {
  readonly maxRounds: number
  readonly maxToolCalls: number
  readonly minQuoteChars: number
}

export const DEFAULT_DEEP_RESEARCH_PARAMS: DeepResearchParams = {
  maxRounds: 12,
  maxToolCalls: 16,
  minQuoteChars: 12,
}

const FINISH_RESEARCH_TOOL: ToolDefinition = {
  name: FINISH_RESEARCH_TOOL_NAME,
  description:
    "Hand your verified findings to the lead and end your task. Call it once, when you're done or when the app asks you to finish.",
  input_schema: {
    type: 'object',
    required: ['answer', 'sources'],
    properties: {
      answer: {
        type: 'string',
        description:
          'Your findings in Markdown, written for the lead. Cite sources as [1], [2] matching `sources`. Say plainly what you could not establish.',
      },
      sources: {
        type: 'array',
        description:
          'Each unique primary page you cite (list each URL once), with a verbatim quote copied from a page you scraped.',
        items: {
          type: 'object',
          required: ['n', 'url', 'title', 'quote'],
          properties: {
            n: { type: 'integer', minimum: 1 },
            url: { type: 'string', description: 'URL exactly as you scraped it.' },
            title: { type: 'string' },
            quote: {
              type: 'string',
              description:
                'One or two contiguous sentences copied verbatim from that scraped page that support the claim (avoid joining distant passages with "...").',
            },
          },
        },
      },
    },
  },
}

const RESEARCH_ROLE_PROMPT = [
  "You're a deep-research investigator. The lead split a complex question into non-overlapping threads and assigned you one; other researchers may be covering neighbouring angles right now, which is why your brief names boundaries. Stay inside them. If you notice something important outside your scope, mention it in one short line at the end rather than chasing it.",
  'Work like a careful researcher on a strict budget. Start with a short, broad search to map what exists, then narrow quickly to primary sources (official documentation, original papers, filings, standards, raw data) rather than aggregators or SEO summaries, and prefer recent sources when asking how things stand today. When credible sources disagree, report the disagreement with exact figures instead of quietly picking one. Stop once you can answer the objective cleanly rather than looping until your budget runs out.',
  "Your result goes through code before the lead sees it. For each source you cite, the app checks that your quote appears verbatim in a page you fetched with `web_scrape` during this run, and marks any source whose quote it cannot verify as unverified. Always scrape the primary pages you rely on, copy one or two contiguous sentences verbatim (don't stitch distant passages together with `...`), list each URL only once in `sources`, and never cite a page from its search snippet alone: the verifier does not accept snippets. When `python` is available in your tool list, it runs in an isolated sandboxed scratch environment handy for verifying calculations, parsing tables or CSVs, and cross-checking figures. If you hit your budget before answering everything, return your verified partial findings plus the remaining gaps plainly.",
].join('\n\n')

const EFFORT_GUIDANCE: Record<
  'quick' | 'standard' | 'thorough',
  {
    readonly searches: number
    readonly scrapes: number
    readonly maxRounds: number
    readonly maxToolCalls: number
  }
> = {
  quick: { searches: 2, scrapes: 2, maxRounds: 6, maxToolCalls: 8 },
  standard: { searches: 4, scrapes: 4, maxRounds: 10, maxToolCalls: 12 },
  thorough: { searches: 6, scrapes: 6, maxRounds: 12, maxToolCalls: 16 },
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const trimString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Normalizes any whitespace sequence to a single space and trims ends for deterministic quote checks. */
export const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, ' ').trim()

const SCRAPE_HEADER_RE = /^(?:Title:[^\n]*\n)?URL:[^\n]*\n\n/

/** Strips the synthetic `Title:` / `URL:` header added by `web_scrape` so only scraped body text verifies. */
const extractScrapeBody = (content: string): string => {
  const match = SCRAPE_HEADER_RE.exec(content)
  return match ? content.slice(match[0].length) : content
}

/**
 * Strips block-level prefixes (blockquotes, headings, list markers) and inline Markdown syntax
 * (images, links, code ticks, bold/italic wrappers) while keeping visible prose and snake_case
 * identifiers intact, so rendered-prose quotes still match scraped Markdown.
 */
const stripMarkdownForQuoteMatch = (text: string): string =>
  normalizeWhitespace(
    text
      .replace(/^\s*(?:>\s?)+/gm, '')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
      .replace(/!\[([^\]]*)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=[\s)\]}"'.,;:!?]|$)/g, '$1$2')
  )

const ELLIPSIS_SPLIT_RE = /\s*(?:\.\.\.|…)\s*/

/**
 * Matches `needle` directly against `haystack`, or when the model joined excerpts with `...`/`…`,
 * checks that every non-empty span appears verbatim in order inside `haystack`.
 */
const matchesOrderedSpans = (haystack: string, needle: string): boolean => {
  if (!needle) {
    return false
  }
  if (haystack.includes(needle)) {
    return true
  }
  if (!needle.includes('...') && !needle.includes('…')) {
    return false
  }
  const spans = needle.split(ELLIPSIS_SPLIT_RE).filter((span) => span.length > 0)
  if (spans.length === 0) {
    return false
  }
  let cursor = 0
  for (const span of spans) {
    const idx = haystack.indexOf(span, cursor)
    if (idx === -1) {
      return false
    }
    cursor = idx + span.length
  }
  return true
}

type IndexedPage = {
  readonly raw: string
  readonly plain: string
}

const buildScrapedPageIndex = (
  toolResults: readonly AgentToolResultEvidence[]
): Map<string, IndexedPage> => {
  const index = new Map<string, IndexedPage>()
  for (const result of toolResults) {
    if (result.status !== 'ok' || result.toolName !== 'web_scrape') {
      continue
    }
    const urls = new Set<string>()
    if (isRecord(result.input) && typeof result.input.url === 'string' && result.input.url.trim()) {
      urls.add(result.input.url.trim())
    }
    if (
      isRecord(result.payload) &&
      typeof result.payload.url === 'string' &&
      result.payload.url.trim()
    ) {
      urls.add(result.payload.url.trim())
    }
    for (const source of result.sources ?? []) {
      if (source.url.trim()) {
        urls.add(source.url.trim())
      }
    }
    if (urls.size === 0) {
      continue
    }
    const bodyText = extractScrapeBody(result.content)
    const page: IndexedPage = {
      raw: normalizeWhitespace(bodyText),
      plain: stripMarkdownForQuoteMatch(bodyText),
    }
    for (const url of urls) {
      index.set(url, page)
    }
  }
  return index
}

export const createResearchProfile = (
  params: DeepResearchParams = DEFAULT_DEEP_RESEARCH_PARAMS
): AgentProfileSpec => ({
  id: RESEARCH_PROFILE_ID,
  label: 'Research',
  description: 'Primary-source web investigation with deterministic verbatim quote verification.',
  thinking: true,
  system: RESEARCH_ROLE_PROMPT,
  tools: ['web_search', 'web_scrape', 'read_file', 'list_files', 'python'],
  context: 'clean',
  sandboxed: true,
  finishMode: 'tool',
  finish: FINISH_RESEARCH_TOOL,
  limits: {
    maxRounds: params.maxRounds,
    maxToolCalls: params.maxToolCalls,
  },
  task: (input) => {
    if (!isRecord(input)) {
      return {
        kind: 'invalid',
        reason: 'Missing or invalid input: specify what this researcher should investigate.',
      }
    }
    const objective = trimString(input.task) || trimString(input.objective)
    if (!objective) {
      return {
        kind: 'invalid',
        reason: 'Missing or blank "task": specify clearly what this researcher should investigate.',
      }
    }
    const title = trimString(input.title) || undefined
    const boundaries = trimString(input.boundaries) || 'Stay focused on the objective above.'
    const returnFormat =
      trimString(input.return_format) ||
      'Concise Markdown findings with verbatim-quoted citations and any unresolved gaps.'
    const sourceGuidance =
      trimString(input.source_guidance) || 'Prefer primary sources and official documentation.'
    const effort: 'quick' | 'standard' | 'thorough' =
      input.effort === 'quick' || input.effort === 'thorough' ? input.effort : 'standard'
    const guide = EFFORT_GUIDANCE[effort]
    const maxRounds = Math.min(params.maxRounds, guide.maxRounds)
    const maxToolCalls = Math.min(params.maxToolCalls, guide.maxToolCalls)

    const message = [
      title ? `Research thread: ${title}` : "Here's your part of the research.",
      `**Objective:** ${objective}`,
      `**Out of scope** (the lead or other researchers cover these): ${boundaries}`,
      `**What to return:** ${returnFormat}`,
      `**Sources:** ${sourceGuidance}`,
      `**Effort:** ${effort}. For this level, about ${guide.searches} searches and ${guide.scrapes} primary page reads is typical; your hard limit is ${maxToolCalls} tool calls.`,
    ].join('\n\n')
    return {
      kind: 'ok',
      ...(title ? { title } : {}),
      message,
      limits: { maxRounds, maxToolCalls },
    }
  },
  complete: async (output, run) => {
    const pages = buildScrapedPageIndex(run.toolResults ?? [])
    const minQuoteChars = Math.max(0, Math.trunc(params.minQuoteChars))
    const meetsLength = (haystack: string, quote: string) =>
      Boolean(quote) && (haystack.length < minQuoteChars || quote.length >= minQuoteChars)
    const record = isRecord(output) ? output : {}
    const answer =
      typeof record.answer === 'string' && record.answer.trim()
        ? record.answer.trim()
        : typeof output === 'string' && output.trim()
          ? output.trim()
          : 'No findings were returned before the run ended.'
    const rawSources = Array.isArray(record.sources) ? record.sources : []
    const sources: AgentSourceSpec[] = []

    for (const item of rawSources) {
      if (!isRecord(item)) {
        continue
      }
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      if (!url) {
        continue
      }
      const n = typeof item.n === 'number' && Number.isFinite(item.n) ? item.n : sources.length + 1
      const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url
      const rawQuote = typeof item.quote === 'string' ? normalizeWhitespace(item.quote) : ''
      const plainQuote =
        typeof item.quote === 'string' ? stripMarkdownForQuoteMatch(item.quote) : ''
      const page = pages.get(url)
      const verified = Boolean(
        page &&
        ((meetsLength(page.raw, rawQuote) && matchesOrderedSpans(page.raw, rawQuote)) ||
          (meetsLength(page.plain, plainQuote) && matchesOrderedSpans(page.plain, plainQuote)))
      )
      sources.push({
        n,
        url,
        title,
        verification: verified ? 'verified' : 'unverified',
      })
    }

    return { content: answer, sources }
  },
})
