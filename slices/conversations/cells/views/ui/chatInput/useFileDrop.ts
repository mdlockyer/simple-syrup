import { useEffect, useRef, useState } from 'react'
import {
  describeSkippedDropNotice,
  isImageFileName,
  isVisualAttachmentName,
  validateFileEntries,
  type AddDraftFilesOptions,
  type AttachmentInvalidReason,
  type TranslationMessage,
} from '../../../../kernel/index.js'
import type { NativeDraggedFile, NativeFileDropPort } from '../../views.js'

const THUMBNAIL_PIXEL_SIZE = 128
const DROP_THUMBNAIL_WAIT_MS = 150
const MAX_THUMBNAIL_CACHE = 96

export type UseFileDropOptions = {
  readonly fileDrop?: NativeFileDropPort
  readonly getCurrentCount: () => number
  readonly maxFileSizeMBFor?: (name: string, isImageFile: boolean) => number
  readonly canAccept: () => boolean
  readonly onCommitFiles: (files: File[], options?: AddDraftFilesOptions) => void
  readonly onNotice: (message: TranslationMessage) => void
}

const hasDomFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false

const isSingleDirectory = (entries: readonly NativeDraggedFile[]): boolean =>
  entries.length === 1 && entries[0]?.isDir === true

const waitBriefly = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), ms)
    }),
  ])

/**
 * Manages file drag-and-drop for the composer.
 *
 * On desktop (Tauri), listens to native `DragDropEvent`s so the composer glows on drag enter and
 * pre-warms Quick Look thumbnails in the background without inserting ghost tiles before release.
 * Single-folder drags defer to the working-folder picker when host mode is active. On web, falls
 * back to standard DOM drag events with the same composer target.
 */
export const useFileDrop = (options: UseFileDropOptions) => {
  const [dragActive, setDragActive] = useState(false)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const generationRef = useRef(0)
  const thumbCacheRef = useRef<Map<string, string | null>>(new Map())
  const inflightThumbsRef = useRef<Map<string, Promise<string | null>>>(new Map())

  const { fileDrop } = options

  useEffect(() => {
    const thumbCache = thumbCacheRef.current
    const inflightThumbs = inflightThumbsRef.current

    const requestThumbnail = (path: string, port: NativeFileDropPort): Promise<string | null> => {
      if (thumbCache.has(path)) {
        return Promise.resolve(thumbCache.get(path) ?? null)
      }
      const existing = inflightThumbs.get(path)
      if (existing) {
        return existing
      }
      if (!port.getThumbnail) {
        return Promise.resolve(null)
      }
      const promise = port
        .getThumbnail(path, THUMBNAIL_PIXEL_SIZE)
        .catch(() => null)
        .then((url) => {
          inflightThumbs.delete(path)
          if (thumbCache.size >= MAX_THUMBNAIL_CACHE) {
            const oldest = thumbCache.keys().next().value
            if (oldest !== undefined) {
              thumbCache.delete(oldest)
            }
          }
          thumbCache.set(path, url)
          return url
        })
      inflightThumbs.set(path, promise)
      return promise
    }

    if (fileDrop) {
      return fileDrop.subscribe((event) => {
        const current = optionsRef.current

        if (event.kind === 'enter') {
          if (isSingleDirectory(event.entries) && fileDrop.handlesFolderDrop?.()) {
            generationRef.current += 1
            setDragActive(false)
            return
          }

          generationRef.current += 1
          setDragActive(true)

          // Silently pre-warm Quick Look thumbnails for non-image visual docs (PDFs, decks) so
          // dropped tiles appear with their thumbnail immediately on release.
          if (fileDrop.getThumbnail) {
            const validations = validateFileEntries(
              event.entries,
              current.getCurrentCount(),
              current.maxFileSizeMBFor
            )
            event.entries.forEach((entry, index) => {
              if (
                validations[index]?.valid &&
                !isImageFileName(entry.name) &&
                isVisualAttachmentName(entry.name)
              ) {
                void requestThumbnail(entry.path, fileDrop)
              }
            })
          }
          return
        }

        if (event.kind === 'leave') {
          generationRef.current += 1
          setDragActive(false)
          return
        }

        if (event.kind === 'drop') {
          if (isSingleDirectory(event.entries) && fileDrop.handlesFolderDrop?.()) {
            generationRef.current += 1
            setDragActive(false)
            return
          }

          const gen = ++generationRef.current
          setDragActive(false)

          const validations = validateFileEntries(
            event.entries,
            current.getCurrentCount(),
            current.maxFileSizeMBFor
          )

          const validEntries: NativeDraggedFile[] = []
          const skippedReasons: AttachmentInvalidReason[] = []
          event.entries.forEach((entry, index) => {
            const check = validations[index]
            if (check && check.valid) {
              validEntries.push(entry)
            } else if (check && !check.valid) {
              skippedReasons.push(check.reason)
            }
          })

          if (validEntries.length === 0) {
            if (skippedReasons.length > 0) {
              current.onNotice(describeSkippedDropNotice(skippedReasons, 0))
            }
            return
          }

          if (!current.canAccept()) {
            return
          }

          void (async () => {
            const results = await Promise.all(
              validEntries.map(async (entry) => {
                try {
                  const file = await fileDrop.readFile(entry.path, entry.name)
                  let thumb: string | null = null
                  if (!isImageFileName(entry.name) && isVisualAttachmentName(entry.name)) {
                    if (thumbCache.has(entry.path)) {
                      thumb = thumbCache.get(entry.path) ?? null
                    } else if (fileDrop.getThumbnail) {
                      thumb = await waitBriefly(
                        requestThumbnail(entry.path, fileDrop),
                        DROP_THUMBNAIL_WAIT_MS,
                        null
                      )
                    }
                  }
                  return { ok: true as const, file, thumb }
                } catch {
                  return { ok: false as const }
                }
              })
            )

            if (generationRef.current !== gen) {
              return
            }

            const readFiles: File[] = []
            const readThumbs: (string | null)[] = []
            let readFailures = 0
            for (const item of results) {
              if (item.ok) {
                readFiles.push(item.file)
                readThumbs.push(item.thumb)
              } else {
                readFailures += 1
              }
            }

            if (readFiles.length > 0) {
              optionsRef.current.onCommitFiles(readFiles, {
                thumbnails: readThumbs,
                animateEnter: true,
              })
            }

            if (readFailures > 0 && readFiles.length === 0) {
              optionsRef.current.onNotice({ key: 'attachmentReadFailed' })
            } else if (skippedReasons.length > 0) {
              optionsRef.current.onNotice(
                describeSkippedDropNotice(skippedReasons, readFiles.length)
              )
            } else if (readFailures > 0) {
              optionsRef.current.onNotice({ key: 'attachmentReadFailed' })
            }
          })()
        }
      })
    }

    // Web / non-Tauri fallback: DOM drag events with the same composer target glow.
    let depth = 0
    const enter = (event: DragEvent) => {
      if (hasDomFiles(event)) {
        depth += 1
        setDragActive(true)
      }
    }
    const leave = (event: DragEvent) => {
      if (hasDomFiles(event) && --depth <= 0) {
        depth = 0
        setDragActive(false)
      }
    }
    const over = (event: DragEvent) => {
      if (hasDomFiles(event)) {
        event.preventDefault()
      }
    }
    const drop = (event: DragEvent) => {
      if (!hasDomFiles(event)) {
        return
      }
      event.preventDefault()
      depth = 0
      setDragActive(false)
      const items = Array.from(event.dataTransfer?.items ?? [])
      const onlyDirectories =
        items.length > 0 && items.every((item) => item.webkitGetAsEntry?.()?.isDirectory === true)
      if (onlyDirectories) {
        return
      }
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (files.length > 0 && optionsRef.current.canAccept()) {
        optionsRef.current.onCommitFiles(files, { animateEnter: true })
      }
    }
    document.addEventListener('dragenter', enter)
    document.addEventListener('dragleave', leave)
    document.addEventListener('dragover', over)
    document.addEventListener('drop', drop)
    return () => {
      document.removeEventListener('dragenter', enter)
      document.removeEventListener('dragleave', leave)
      document.removeEventListener('dragover', over)
      document.removeEventListener('drop', drop)
    }
  }, [fileDrop])

  useEffect(() => {
    if (typeof document === 'undefined' || !dragActive) {
      return undefined
    }
    document.documentElement.dataset.fileDragging = 'true'
    return () => {
      delete document.documentElement.dataset.fileDragging
    }
  }, [dragActive])

  return dragActive
}
