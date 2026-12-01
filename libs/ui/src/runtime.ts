import { MOBILE_BREAKPOINT_PX } from '@deepseek-chat/spine/design'
import type { NoticeContent, NoticePort, OverlayPort } from '@deepseek-chat/spine/ports'
import { useEffect, useState, useSyncExternalStore } from 'react'

export type OverlayCoordinator = OverlayPort & {
  isOpen(): boolean
  getCount(): number
  /** Fires `true` on 0->1 and `false` on 1->0. */
  subscribe(listener: (open: boolean) => void): () => void
  /** Fires on every acquire/release count change (useful for diagnostics/workbench). */
  subscribeCount(listener: () => void): () => void
}

/** Reference-counted overlay lock coordinator (zero module-level global state). */
export const createOverlayCoordinator = (): OverlayCoordinator => {
  let openCount = 0
  const edgeListeners = new Set<(open: boolean) => void>()
  const countListeners = new Set<() => void>()

  const notifyEdge = (open: boolean) => {
    for (const listener of [...edgeListeners]) {
      listener(open)
    }
  }

  const notifyCount = () => {
    for (const listener of [...countListeners]) {
      listener()
    }
  }

  return {
    acquire() {
      openCount += 1
      notifyCount()
      if (openCount === 1) {
        notifyEdge(true)
      }
      let released = false
      return () => {
        if (released) {
          return
        }
        released = true
        openCount -= 1
        notifyCount()
        if (openCount === 0) {
          notifyEdge(false)
        }
      }
    },
    isOpen: () => openCount > 0,
    getCount: () => openCount,
    subscribe(listener) {
      edgeListeners.add(listener)
      return () => {
        edgeListeners.delete(listener)
      }
    },
    subscribeCount(listener) {
      countListeners.add(listener)
      return () => {
        countListeners.delete(listener)
      }
    },
  }
}

export type NoticeSnapshot = {
  readonly id: number
  readonly content: NoticeContent | null
}

export type NoticeBusOptions = {
  readonly defaultDurationMs?: number
  readonly linkDurationMs?: number
  readonly now?: () => number
}

export type NoticeBus = NoticePort & {
  getSnapshot(): NoticeSnapshot
  clear(): void
  /** Pauses auto-dismiss until the returned idempotent release callback is invoked. */
  pause(): () => void
  subscribe(listener: () => void): () => void
}

const DEFAULT_NOTICE_DURATION_MS = 3000
const DEFAULT_LINK_NOTICE_DURATION_MS = 5000

/** Single-slot ephemeral notice bus (replaces global toastStore singleton). */
export const createNoticeBus = ({
  defaultDurationMs = DEFAULT_NOTICE_DURATION_MS,
  linkDurationMs = DEFAULT_LINK_NOTICE_DURATION_MS,
  now = Date.now,
}: NoticeBusOptions = {}): NoticeBus => {
  let snapshot: NoticeSnapshot = { id: 0, content: null }
  let timer: ReturnType<typeof setTimeout> | undefined
  let remainingMs = 0
  let startedAt = 0
  let pauseCount = 0
  const listeners = new Set<() => void>()

  const emit = (next: NoticeSnapshot) => {
    snapshot = next
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const stopTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleDismiss = (id: number, delayMs: number) => {
    stopTimer()
    remainingMs = Math.max(0, delayMs)
    startedAt = now()
    timer = setTimeout(() => {
      timer = undefined
      remainingMs = 0
      if (snapshot.id === id) {
        emit({ id, content: null })
      }
    }, remainingMs)
  }

  return {
    show(content) {
      stopTimer()
      const nextId = snapshot.id + 1
      const durationMs = content.link || content.action ? linkDurationMs : defaultDurationMs
      remainingMs = durationMs
      emit({ id: nextId, content })
      if (pauseCount === 0) {
        scheduleDismiss(nextId, durationMs)
      }
    },
    clear() {
      stopTimer()
      remainingMs = 0
      if (snapshot.content !== null) {
        emit({ id: snapshot.id, content: null })
      }
    },
    pause() {
      pauseCount += 1
      if (pauseCount === 1 && timer !== undefined) {
        stopTimer()
        remainingMs = Math.max(0, remainingMs - (now() - startedAt))
      }
      let released = false
      return () => {
        if (released) {
          return
        }
        released = true
        pauseCount = Math.max(0, pauseCount - 1)
        if (pauseCount === 0 && snapshot.content !== null && timer === undefined) {
          scheduleDismiss(snapshot.id, remainingMs)
        }
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

const MOBILE_QUERY = `not all and (min-width: ${MOBILE_BREAKPOINT_PX}px)`
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

let mobileQuery: MediaQueryList | null = null
const getMobileQuery = (): MediaQueryList | null => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null
  }
  mobileQuery ??= window.matchMedia(MOBILE_QUERY)
  return mobileQuery
}

const subscribeMobile = (onChange: () => void) => {
  const media = getMobileQuery()
  if (!media) {
    return () => undefined
  }
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

export const useIsMobile = (): boolean =>
  useSyncExternalStore(
    subscribeMobile,
    () => getMobileQuery()?.matches ?? false,
    () => false
  )

/** Keeps a closing overlay mounted for `durationMs` so its exit transition completes cleanly. */
export const usePresence = (open: boolean, durationMs: number) => {
  const [present, setPresent] = useState(open)

  useEffect(() => {
    if (open) {
      setPresent(true)
      return
    }
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(REDUCED_MOTION_QUERY).matches
    if (durationMs <= 0 || reduced) {
      setPresent(false)
      return
    }
    const timer = window.setTimeout(() => setPresent(false), durationMs)
    return () => window.clearTimeout(timer)
  }, [open, durationMs])

  const mounted = open || present
  return { mounted, exiting: mounted && !open }
}

/** Copies plain text to the clipboard with an execCommand fallback for non-HTTPS contexts. */
export const copyText = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to a hidden textarea when clipboard permissions are restricted.
  }

  if (typeof document === 'undefined') {
    return false
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px'

  try {
    document.body.appendChild(textarea)
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

/** Converts an image URL (blob:, data:, http(s):) to a PNG Blob and copies it to the clipboard. */
export const copyImageFromSrc = async (src: string): Promise<boolean> => {
  if (
    !src ||
    typeof document === 'undefined' ||
    typeof navigator === 'undefined' ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === 'undefined'
  ) {
    return false
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      if (!src.startsWith('data:') && !src.startsWith('blob:')) {
        el.crossOrigin = 'anonymous'
      }
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Image load failed'))
      el.src = src
    })
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    if (width <= 0 || height <= 0) {
      return false
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return false
    }
    ctx.drawImage(img, 0, 0)
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!pngBlob) {
      return false
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
    return true
  } catch (error) {
    void error
    return false
  }
}

/**
 * DOM/Clipboard API fallback for Cut / Copy / Paste / Select All when a native host responder
 * (e.g. macOS Cocoa `edit_action`) is not available.
 */
export const runDomEditAction = async (
  action: 'cut' | 'copy' | 'paste' | 'selectAll',
  target: HTMLElement | null
): Promise<boolean> => {
  if (typeof document === 'undefined') {
    return false
  }
  if (target && document.activeElement !== target) {
    target.focus({ preventScroll: true })
  }

  const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement

  if (action === 'selectAll') {
    if (isTextControl) {
      target.select()
      return true
    }
    if (target?.isContentEditable) {
      const selection = window.getSelection()
      if (!selection) {
        return false
      }
      const range = document.createRange()
      range.selectNodeContents(target)
      selection.removeAllRanges()
      selection.addRange(range)
      return true
    }
    return document.execCommand('selectAll')
  }

  const readSelectedText = (): string => {
    if (isTextControl) {
      const start = target.selectionStart
      const end = target.selectionEnd
      if (start === null || end === null || start === end) {
        return ''
      }
      return target.value.slice(Math.min(start, end), Math.max(start, end))
    }
    return window.getSelection()?.toString() ?? ''
  }

  if (action === 'copy') {
    const selected = readSelectedText()
    return selected ? copyText(selected) : false
  }

  if (action === 'cut') {
    const selected = readSelectedText()
    if (!selected) {
      return false
    }
    const copied = await copyText(selected)
    if (!copied) {
      return false
    }
    if (document.execCommand('delete')) {
      return true
    }
    if (isTextControl && target.selectionStart !== null && target.selectionEnd !== null) {
      target.setRangeText('', target.selectionStart, target.selectionEnd, 'start')
      target.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }
    return false
  }

  // paste
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    return false
  }
  try {
    const text = await navigator.clipboard.readText()
    if (!text) {
      return true
    }
    if (document.execCommand('insertText', false, text)) {
      return true
    }
    if (isTextControl && target.selectionStart !== null && target.selectionEnd !== null) {
      target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end')
      target.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }
    return false
  } catch (error) {
    void error
    return false
  }
}
