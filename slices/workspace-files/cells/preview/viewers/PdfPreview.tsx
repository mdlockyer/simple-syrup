import { NativePreviewSurface } from './NativePreviewSurface.js'

/** PDF preview rendered inside the isolated native child webview. */
export const PdfPreview = ({
  bytes,
  sessionId,
  entryPath,
}: {
  bytes: Uint8Array
  sessionId?: string
  entryPath?: string
}) => (
  <NativePreviewSurface
    bytes={bytes}
    mimeType="application/pdf"
    sessionId={sessionId}
    entryPath={entryPath}
    viewport={null}
  />
)
