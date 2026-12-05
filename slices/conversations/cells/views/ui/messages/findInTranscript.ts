const MAX_FIND_MATCHES = 2_000
const FIND_MATCH_HIGHLIGHT = 'ui-find-match'
const FIND_CURRENT_HIGHLIGHT = 'ui-find-current'
const IGNORED_ANCESTOR_SELECTOR =
  'button, input, textarea, select, script, style, [hidden], [aria-hidden="true"], [data-find-ignore]'
const TOP_CLEARANCE_PX = 72
const BOTTOM_CLEARANCE_PX = 48

export const supportsCustomHighlights = (): boolean =>
  typeof CSS !== 'undefined' &&
  'highlights' in CSS &&
  CSS.highlights !== undefined &&
  typeof Highlight === 'function'

/**
 * Walks text nodes inside `container` and returns non-overlapping case-insensitive `Range`
 * matches for `query`, without mutating the React/Markdown DOM tree.
 */
export const collectTranscriptMatches = (container: HTMLElement, query: string): Range[] => {
  const needle = query.trim().toLowerCase()
  if (!needle) {
    return []
  }
  const doc = container.ownerDocument
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent || parent.closest(IGNORED_ANCESTOR_SELECTOR)) {
        return NodeFilter.FILTER_REJECT
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })

  const ranges: Range[] = []
  let current = walker.nextNode()
  while (current && ranges.length < MAX_FIND_MATCHES) {
    const text = current.nodeValue
    if (text) {
      const lower = text.toLowerCase()
      let from = 0
      while (ranges.length < MAX_FIND_MATCHES) {
        const idx = lower.indexOf(needle, from)
        if (idx === -1) {
          break
        }
        const range = doc.createRange()
        range.setStart(current, idx)
        range.setEnd(current, idx + needle.length)
        ranges.push(range)
        from = idx + needle.length
      }
    }
    current = walker.nextNode()
  }
  return ranges
}

export type TranscriptHighlightSession = {
  apply(ranges: readonly Range[], activeIndex: number): void
  clear(): void
}

const getOrCreateHighlight = (name: string, priority: number): Highlight => {
  const existing = CSS.highlights.get(name)
  if (existing) {
    return existing
  }
  const created = new Highlight()
  created.priority = priority
  CSS.highlights.set(name, created)
  return created
}

/**
 * Instance-scoped manager over the document's CSS Custom Highlight registry.
 * Tracks only its own `Range` instances and never calls `CSS.highlights.clear()`,
 * so embedded multi-instance shells stay completely isolated.
 */
export const createTranscriptHighlightSession = (): TranscriptHighlightSession => {
  const ownedMatches = new Set<Range>()
  let ownedCurrent: Range | null = null

  const removeOwned = () => {
    if (!supportsCustomHighlights()) {
      ownedMatches.clear()
      ownedCurrent = null
      return
    }
    const allHighlight = CSS.highlights.get(FIND_MATCH_HIGHLIGHT)
    if (allHighlight) {
      for (const range of ownedMatches) {
        allHighlight.delete(range)
      }
      if (allHighlight.size === 0) {
        CSS.highlights.delete(FIND_MATCH_HIGHLIGHT)
      }
    }
    const currentHighlight = CSS.highlights.get(FIND_CURRENT_HIGHLIGHT)
    if (currentHighlight && ownedCurrent) {
      currentHighlight.delete(ownedCurrent)
      if (currentHighlight.size === 0) {
        CSS.highlights.delete(FIND_CURRENT_HIGHLIGHT)
      }
    }
    ownedMatches.clear()
    ownedCurrent = null
  }

  return {
    apply(ranges, activeIndex) {
      removeOwned()
      if (!supportsCustomHighlights() || ranges.length === 0) {
        return
      }
      const allHighlight = getOrCreateHighlight(FIND_MATCH_HIGHLIGHT, 0)
      for (const range of ranges) {
        allHighlight.add(range)
        ownedMatches.add(range)
      }
      const activeRange = ranges[activeIndex]
      if (activeRange) {
        const currentHighlight = getOrCreateHighlight(FIND_CURRENT_HIGHLIGHT, 1)
        currentHighlight.add(activeRange)
        ownedCurrent = activeRange
      }
    },
    clear: removeOwned,
  }
}

/**
 * Scrolls `scrollContainer` so `range` sits comfortably visible with top clearance beneath
 * the floating find bar (WCAG 2.4.11 Focus Not Obscured). Falls back to a brief landing pulse
 * on the nearest turn bubble when CSS Custom Highlights are unsupported.
 */
export const scrollMatchIntoView = (scrollContainer: HTMLElement, range: Range): void => {
  const rect = range.getBoundingClientRect()
  const scrollRect = scrollContainer.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    return
  }
  const above = rect.top < scrollRect.top + TOP_CLEARANCE_PX
  const below = rect.bottom > scrollRect.bottom - BOTTOM_CLEARANCE_PX
  if (above || below) {
    const offsetInScroll = rect.top - scrollRect.top + scrollContainer.scrollTop
    const idealOffset = Math.max(TOP_CLEARANCE_PX, scrollContainer.clientHeight * 0.28)
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    scrollContainer.scrollTo({
      top: Math.max(0, offsetInScroll - idealOffset),
      behavior: reduced ? 'auto' : 'smooth',
    })
  }
  if (!supportsCustomHighlights()) {
    const startEl =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement
    const bubble = startEl?.closest<HTMLElement>('[data-turn-bubble]')
    if (bubble) {
      bubble.removeAttribute('data-landing')
      void bubble.offsetWidth
      bubble.setAttribute('data-landing', '')
    }
  }
}
