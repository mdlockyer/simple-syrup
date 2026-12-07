import {
  Markdown,
  MermaidDiagram,
  renderMermaid,
  useHighlightedHtml,
} from '@simple-syrup/lib-markdown'
import { FileGlyph, fileGlyphKindFromExt } from '@simple-syrup/lib-ui'
import type { WorkspaceViews } from '@simple-syrup/slice-workspace-files'

/** 超长文本不高亮 */
const MAX_HIGHLIGHT_CHARS = 300_000

/** workspace-files 的渲染插槽：复用 Markdown 库与应用的文件图标 */
export const workspaceViews: WorkspaceViews = {
  Markdown: function PreviewMarkdown({ content, cacheKey }) {
    return <Markdown content={content} loading={false} cacheKey={cacheKey} disableLink={false} />
  },
  Mermaid: function PreviewMermaid({ code }) {
    return <MermaidDiagram code={code} loading={false} />
  },
  renderMermaidSvg: async (code) => {
    const dark =
      typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
    const svg = await renderMermaid(code, dark, () => false)
    if (!svg) {
      throw new Error('Mermaid diagram could not be rendered.')
    }
    return svg
  },
  useHighlight: (text, language) => useHighlightedHtml(text, language, MAX_HIGHLIGHT_CHARS),
  FileIcon: function WorkspaceFileIcon({ ext }) {
    return <FileGlyph kind={fileGlyphKindFromExt(ext)} />
  },
}
