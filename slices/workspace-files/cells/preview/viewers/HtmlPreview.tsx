import type { ViewportSpec } from '@simple-syrup/lib-stage'
import { NativePreviewSurface } from './NativePreviewSurface.js'

/**
 * Interactive HTML preview rendered inside the isolated native child webview
 * (`syrup-preview://` protocol, separate data directory, zero IPC access).
 */
export const HtmlPreview = ({
  bytes,
  sessionId,
  entryPath,
  viewport,
  onViewportCommit,
}: {
  bytes: Uint8Array
  sessionId?: string
  entryPath?: string
  viewport: ViewportSpec | null
  onViewportCommit?: (next: ViewportSpec) => void
}) => (
  <NativePreviewSurface
    bytes={bytes}
    mimeType="text/html"
    sessionId={sessionId}
    entryPath={entryPath}
    viewport={viewport}
    onViewportCommit={onViewportCommit}
  />
)
