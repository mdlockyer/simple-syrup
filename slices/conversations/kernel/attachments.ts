import type { ModelProvider, ProviderId } from '@simple-syrup/lib-agent'
import type { LinkedMessage, TranslationMessage } from './messages.js'
import type { FileAttachment } from './types.js'
import { ACCEPT_FILE_EXTS } from './uploadExts.js'

export const ACCEPTED_EXTS = ACCEPT_FILE_EXTS
export const ACCEPT = ACCEPTED_EXTS.map((ext) => `.${ext}`).join(',')
export const MAX_SIZE_MB = 64
export const MAX_COUNT = 50
export const THUMBNAIL_BLOB_PREFIX = 'thumb:'

export const thumbnailBlobId = (fileId: string) => `${THUMBNAIL_BLOB_PREFIX}${fileId}`

export const getFileExt = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export const isAcceptedExt = (name: string) => ACCEPTED_EXTS.includes(getFileExt(name))

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'svg',
  'svgz',
  'ico',
  'xbm',
  'dib',
  'pjp',
  'tif',
  'tiff',
  'pjpeg',
  'avif',
  'apng',
  'jfif',
])

/** Visual documents and slide decks where macOS Quick Look produces a legible page/slide preview. */
const VISUAL_DOC_EXTS = new Set(['pdf', 'key', 'ppt', 'pptx', 'doc', 'docx', 'pages', 'rtf'])

export const isImageFileName = (name: string) => IMAGE_EXTS.has(getFileExt(name))

export const isVisualAttachmentName = (name: string) => {
  const ext = getFileExt(name)
  return IMAGE_EXTS.has(ext) || VISUAL_DOC_EXTS.has(ext)
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
}

export const resolveMimeType = (file: File) => file.type || MIME_BY_EXT[getFileExt(file.name)] || ''

export const isImage = (mimeType: string) => mimeType.startsWith('image/')

export const getExtension = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : ''
}

export const formatSize = (bytes: number) => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export type AttachmentInvalidReason =
  | { readonly kind: 'directory' }
  | { readonly kind: 'unsupportedFormat' }
  | { readonly kind: 'tooLarge'; readonly maxSizeMB: number }
  | { readonly kind: 'tooMany'; readonly maxCount: number }

export type FileEntryValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: AttachmentInvalidReason }

export type FileEntryMeta = {
  readonly name: string
  readonly size: number
  readonly isDir?: boolean
}

/** Validates each entry individually against accepted extensions, per-provider size caps, and count. */
export const validateFileEntries = (
  entries: readonly FileEntryMeta[],
  currentCount: number,
  maxSizeMBFor?: (name: string, isImageFile: boolean) => number
): FileEntryValidation[] => {
  let accepted = currentCount
  return entries.map((entry): FileEntryValidation => {
    if (entry.isDir) {
      return { valid: false, reason: { kind: 'directory' } }
    }
    if (!isAcceptedExt(entry.name)) {
      return { valid: false, reason: { kind: 'unsupportedFormat' } }
    }
    const imageFile = isImageFileName(entry.name)
    const limit = maxSizeMBFor?.(entry.name, imageFile) ?? MAX_SIZE_MB
    if (entry.size > limit * 1024 * 1024) {
      return { valid: false, reason: { kind: 'tooLarge', maxSizeMB: limit } }
    }
    if (accepted >= MAX_COUNT) {
      return { valid: false, reason: { kind: 'tooMany', maxCount: MAX_COUNT } }
    }
    accepted += 1
    return { valid: true }
  })
}

export const describeInvalidAttachment = (reason: AttachmentInvalidReason): TranslationMessage => {
  switch (reason.kind) {
    case 'directory':
      return { key: 'attachmentReasonFolder' }
    case 'unsupportedFormat':
      return { key: 'attachmentReasonUnsupported' }
    case 'tooLarge':
      return { key: 'attachmentReasonTooLarge', params: { size: reason.maxSizeMB } }
    case 'tooMany':
      return { key: 'attachmentReasonTooMany', params: { count: reason.maxCount } }
  }
}

export const describeSkippedDropNotice = (
  skipped: readonly AttachmentInvalidReason[],
  attachedCount: number
): TranslationMessage => {
  if (attachedCount === 0 && skipped.length > 0) {
    const first = skipped[0]
    if (first.kind === 'unsupportedFormat') {
      return { key: 'uploadUnsupportedFormat' }
    }
    if (first.kind === 'tooLarge') {
      return { key: 'uploadMaxMBSize', params: { size: first.maxSizeMB } }
    }
    if (first.kind === 'tooMany') {
      return { key: 'uploadMaxFiles', params: { count: first.maxCount } }
    }
    return { key: 'attachmentReasonFolder' }
  }
  return skipped.length === 1
    ? { key: 'attachmentSkippedOne' }
    : { key: 'attachmentSkippedMany', params: { count: skipped.length } }
}

/** Converts a `data:<mime>;base64,...` thumbnail URL into a Blob for local BlobStore persistence. */
export const dataUrlToBlob = (dataUrl: string): Blob | null => {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!match) {
    return null
  }
  try {
    const binary = atob(match[2])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new Blob([bytes], { type: match[1] })
  } catch {
    return null
  }
}

export const validateFiles = (
  files: File[],
  currentCount: number,
  maxSizeMBFor?: (name: string, isImageFile: boolean) => number
): TranslationMessage | null => {
  if (files.some((file) => !isAcceptedExt(file.name))) {
    return { key: 'uploadUnsupportedFormat' }
  }
  const limitFor = (file: File) =>
    maxSizeMBFor?.(file.name, isImage(resolveMimeType(file))) ?? MAX_SIZE_MB
  const oversized = files.find((file) => file.size > limitFor(file) * 1024 * 1024)
  if (oversized) {
    return { key: 'uploadMaxMBSize', params: { size: limitFor(oversized) } }
  }
  if (currentCount + files.length > MAX_COUNT) {
    return { key: 'uploadMaxFiles', params: { count: MAX_COUNT } }
  }
  return null
}

export const describeUploadError = (
  error: unknown,
  provider?: Pick<ModelProvider, 'classifyError' | 'attachments'>
): TranslationMessage => {
  if (provider?.classifyError(error) === 'serverBusy') {
    return { key: 'uploadServerBusy' }
  }
  if (provider?.attachments?.classifyUploadError(error)?.code === 'parseFailed') {
    return { key: 'uploadParseFailed' }
  }
  return { key: 'uploadFileStatusFailed' }
}

export const describeUploadQuota = (
  error: unknown,
  provider?: Pick<ModelProvider, 'attachments'>
): LinkedMessage | undefined => {
  const info = provider?.attachments?.classifyUploadError(error)
  const href = provider?.attachments?.manageFilesDocsUrl
  const link = href ? ({ key: 'uploadDeleteFiles', href } as const) : undefined
  if (info?.code === 'fileCountLimit') {
    return {
      type: 'error',
      key: 'uploadFileCountLimit',
      params: { limit: info.limit ?? '' },
      ...(link ? { link } : {}),
    }
  }
  if (info?.code === 'storageLimit') {
    return {
      type: 'error',
      key: 'uploadStorageLimit',
      params: { limit: info.limit ?? '' },
      ...(link ? { link } : {}),
    }
  }
  return undefined
}

export type UploadTask =
  | { status: 'uploading' }
  | { status: 'done'; serverId: string | null; providerId: ProviderId }
  | { status: 'error'; error: TranslationMessage; retryable: boolean }

export type UploadState = { tasks: Record<string, UploadTask> }

export type UploadsPort = {
  useUploads<T>(selector: (state: UploadState) => T): T
  getTasks(): Record<string, UploadTask>
  uploadAttachment(
    id: string,
    blob: Blob,
    name: string,
    mimeType: string,
    isImg: boolean
  ): Promise<string | null>
  cancelUpload(id: string): void
  onUploadNotice(listener: (notice: LinkedMessage) => void): () => void
  validate(files: File[], currentCount: number): TranslationMessage | null
  maxFileSizeMBFor?(name: string, isImageFile: boolean): number
  dispose(): void
}

export type AddDraftFilesOptions = {
  /** Pre-generated thumbnail data URLs aligned by index with `files`. */
  readonly thumbnails?: readonly (string | null)[]
  /** False when committing files already shown as drag-preview tiles (skips pop-in). */
  readonly animateEnter?: boolean
}

export type DraftAttachment = {
  id: string
  file: File
  isImage: boolean
  previewUrl: string | null
  /** True when `previewUrl` is an object URL created by the draft store and must be revoked. */
  ownsPreviewUrl?: boolean
  /** False when transitioning in place from a drag-preview tile. */
  animateEnter?: boolean
}

/** What the attachment preview can show for a draft attachment: its image, PDF or Markdown. */
export type DraftPreviewKind = 'image' | 'pdf' | 'markdown'

/** Largest Markdown file the preview reads and renders whole (SPEC: Markdown preview size). */
export const MARKDOWN_PREVIEW_MAX_BYTES = 1024 * 1024

const MARKDOWN_EXTS = new Set(['md', 'markdown'])

export const draftPreviewKind = (attachment: DraftAttachment): DraftPreviewKind | null => {
  if (attachment.isImage && attachment.previewUrl !== null) {
    return 'image'
  }
  const ext = getFileExt(attachment.file.name)
  if (ext === 'pdf') {
    return 'pdf'
  }
  return MARKDOWN_EXTS.has(ext) && attachment.file.size <= MARKDOWN_PREVIEW_MAX_BYTES
    ? 'markdown'
    : null
}

export type Draft = { text: string; attachments: DraftAttachment[] }

export type DraftsState = { drafts: Map<string | null, Draft> }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** Ready to send when there is text or attachments and every attachment upload/prep has finished. */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { blob: Blob; thumbnailDataUrl?: string | null })[] = []
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    if (task?.status !== 'done') {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      serverProvider: task.providerId,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
      ...(!attachment.isImage && attachment.previewUrl?.startsWith('data:')
        ? { thumbnailDataUrl: attachment.previewUrl }
        : {}),
    })
  }
  return { text, files }
}

export type DraftsPort = {
  useDrafts<T>(selector: (state: DraftsState) => T): T
  getDraft(sessionId: string | null): Draft
  setDraftText(sessionId: string | null, text: string): void
  addDraftFiles(
    sessionId: string | null,
    files: File[],
    options?: AddDraftFilesOptions
  ): TranslationMessage | null
  retryDraftAttachment(sessionId: string | null, attachmentId: string): void
  removeDraftAttachment(sessionId: string | null, attachmentId: string): void
  clearSentDraft(sessionId: string | null): void
  clearDraft(sessionId: string | null): void
  clearAllDrafts(): void
}
