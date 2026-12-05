import { NativePreviewSurface } from './NativePreviewSurface.js'

/** PDF preview rendered inside the isolated native child webview. */
export const PdfPreview = ({ bytes }: { bytes: Uint8Array }) => (
  <NativePreviewSurface bytes={bytes} mimeType="application/pdf" viewport={null} />
)
