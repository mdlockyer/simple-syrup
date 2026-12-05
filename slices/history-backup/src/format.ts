/** Lossless v4 chat history archive (`simple_syrup_data-*.zip`) types. */

export const EXPORT_FORMAT_VERSION = 4

/** `manifest.json`, always the first entry in the ZIP. */
export type Manifest = { export_format_version: typeof EXPORT_FORMAT_VERSION }

/** Local binary blob entry recorded in `snapshot/index.json`. */
export type SnapshotBlobEntry = {
  id: string
  path: string
  mimeType: string
  isImage: boolean
}

export type SnapshotCustomInstructions = {
  readonly text: string
  readonly enabled: boolean
}

/** `snapshot/index.json`: lossless v4 snapshot index. */
export type SnapshotIndex = {
  sessions: string[]
  blobs: SnapshotBlobEntry[]
  customInstructions?: SnapshotCustomInstructions
}
