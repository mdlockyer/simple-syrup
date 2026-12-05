import type { AnyExtension } from '@tiptap/core'
import { Markdown, MarkdownManager } from '@tiptap/markdown'
import StarterKit from '@tiptap/starter-kit'

const MARKDOWN_PASTE_PATTERNS = [
  /^#{1,6}\s+\S/m,
  /^```/m,
  /^>\s+\S/m,
  /^(?:[-*+]\s+|\d+\.\s+)\S/m,
  /\*\*[^*\n]+\*\*/,
  /(?:^|[\s(])`[^`\n]+`(?:$|[\s).,!?:;])/,
  /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/,
]

const CODE_FENCE_TRIGGER = /^(?:```|~~~)([a-zA-Z0-9_+-]+)?$/

/**
 * Shared Tiptap extensions for the chat composer and inline message editor.
 * Keeps formatting aligned with `@simple-syrup/lib-markdown` (no underline or strikethrough,
 * since lib-markdown renders `~` literally and does not style `<u>`).
 */
export const createComposerBaseExtensions = (): AnyExtension[] => [
  StarterKit.configure({
    codeBlock: { enableTabIndentation: true },
    heading: { levels: [1, 2, 3] },
    link: {
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
    },
    strike: false,
    trailingNode: false,
    underline: false,
  }),
  Markdown.configure({
    markedOptions: {
      gfm: true,
      breaks: true,
    },
  }),
]

/**
 * Matches a standalone code-fence opening line like ```` ``` ```` or ```` ```ts ```` so pressing
 * Enter opens a code block instead of submitting the draft.
 */
export const matchCodeFenceTrigger = (line: string): string | null => {
  const match = CODE_FENCE_TRIGGER.exec(line)
  return match ? (match[1] ?? '') : null
}

/** Pure headless MarkdownManager using the exact composer schema (for tests and transforms). */
export const createComposerMarkdownManager = () =>
  new MarkdownManager({
    extensions: createComposerBaseExtensions(),
    markedOptions: {
      gfm: true,
      breaks: true,
    },
  })

/**
 * Normalizes serialized Markdown from Tiptap so an empty or blank-placeholder document
 * maps cleanly to `""` and trailing blank lines do not accumulate.
 */
export const normalizeComposerMarkdown = (markdown: string): string => {
  const cleaned = markdown.replace(/\u00a0/g, ' ').replace(/&nbsp;/g, ' ')
  if (cleaned.trim() === '') {
    return ''
  }
  return cleaned.replace(/\n+$/, '')
}

/**
 * Detects whether plain-text clipboard content intentionally uses Markdown syntax so pasting
 * raw Markdown into the composer formats cleanly while ordinary plain text pastes untouched.
 */
export const looksLikeMarkdown = (text: string): boolean =>
  MARKDOWN_PASTE_PATTERNS.some((pattern) => pattern.test(text))
