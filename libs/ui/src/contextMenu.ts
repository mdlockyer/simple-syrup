import {
  VIEWPORT_PADDING,
  computeAnchoredPosition,
  type Align,
  type AnchoredPosition,
  type FloatingMeasure,
  type ViewportMeasure,
} from './anchored.js'
import type { MenuOption } from './Menu.js'

export type EditAction = 'cut' | 'copy' | 'paste' | 'selectAll'

export type EditActionHandler = (action: EditAction) => Promise<boolean> | boolean

export type ContextMenuPoint = {
  readonly x: number
  readonly y: number
}

export type ContextMenuOpenRequest = {
  readonly x: number
  readonly y: number
  readonly options: readonly MenuOption[]
  readonly ariaLabel?: string
  readonly target?: HTMLElement | null
  readonly openedViaKeyboard?: boolean
  readonly onClose?: () => void
}

export type ContextMenuState = ContextMenuOpenRequest & {
  readonly id: number
  readonly options: readonly MenuOption[]
}

export type ContextMenuCoordinator = {
  open(request: ContextMenuOpenRequest): void
  close(): void
  getSnapshot(): ContextMenuState | null
  subscribe(listener: () => void): () => void
}

export type ContextMenuPosition = AnchoredPosition & {
  readonly resolvedAlign: Extract<Align, 'start' | 'end'>
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

/** Removes leading, trailing, and consecutive separators; returns empty if no actionable rows remain. */
export const normalizeContextMenuOptions = (options: readonly MenuOption[]): MenuOption[] => {
  const cleaned: MenuOption[] = []
  let hasAction = false

  for (const option of options) {
    if (option.type === 'separator') {
      if (cleaned.length > 0 && cleaned.at(-1)?.type !== 'separator') {
        cleaned.push(option)
      }
      continue
    }
    hasAction = true
    cleaned.push(option)
  }

  while (cleaned.at(-1)?.type === 'separator') {
    cleaned.pop()
  }

  return hasAction ? cleaned : []
}

/** Factory-scoped context menu coordinator (zero module-level global state). */
export const createContextMenuCoordinator = (): ContextMenuCoordinator => {
  let nextId = 0
  let current: ContextMenuState | null = null
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  return {
    open(request) {
      const previous = current
      const options = normalizeContextMenuOptions(request.options)
      if (options.length === 0) {
        if (previous !== null) {
          current = null
          previous.onClose?.()
          notify()
        }
        return
      }
      nextId += 1
      current = {
        ...request,
        id: nextId,
        options,
      }
      previous?.onClose?.()
      notify()
    },
    close() {
      if (current === null) {
        return
      }
      const previous = current
      current = null
      previous.onClose?.()
      notify()
    },
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** Pure cursor-anchored context menu placement with viewport clamping and horizontal/vertical flip. */
export const computeContextMenuPosition = ({
  point,
  floating,
  viewport,
}: {
  point: ContextMenuPoint
  floating: FloatingMeasure
  viewport: ViewportMeasure
}): ContextMenuPosition => {
  const flipsLeft =
    point.x + floating.width + VIEWPORT_PADDING > viewport.width &&
    point.x - floating.width >= VIEWPORT_PADDING
  const resolvedAlign: Extract<Align, 'start' | 'end'> = flipsLeft ? 'end' : 'start'
  const pos = computeAnchoredPosition({
    anchor: {
      left: point.x,
      right: point.x,
      top: point.y,
      bottom: point.y,
      width: 0,
      height: 0,
    },
    floating,
    viewport,
    options: {
      side: 'bottom',
      align: resolvedAlign,
      offset: 2,
    },
  })
  return { ...pos, resolvedAlign }
}

export type EditableControlDescriptor =
  | {
      readonly kind: 'input'
      readonly inputType: string
      readonly value: string
      readonly selectionStart: number | null
      readonly selectionEnd: number | null
      readonly disabled: boolean
      readonly readOnly: boolean
    }
  | {
      readonly kind: 'textarea'
      readonly value: string
      readonly selectionStart: number | null
      readonly selectionEnd: number | null
      readonly disabled: boolean
      readonly readOnly: boolean
    }
  | {
      readonly kind: 'contenteditable'
      readonly textContent: string
      readonly selectedText: string
    }

export type EditableMenuState =
  | {
      readonly editable: false
    }
  | {
      readonly editable: true
      readonly canCut: boolean
      readonly canCopy: boolean
      readonly canPaste: boolean
      readonly canSelectAll: boolean
      readonly isPassword: boolean
      readonly selectedText: string
    }

/** Pure resolver for Cut / Copy / Paste / Select All availability on editable controls. */
export const resolveEditableMenuState = (
  descriptor: EditableControlDescriptor | null
): EditableMenuState => {
  if (!descriptor) {
    return { editable: false }
  }

  if (descriptor.kind === 'input') {
    const type = descriptor.inputType.toLowerCase() || 'text'
    if (NON_TEXT_INPUT_TYPES.has(type)) {
      return { editable: false }
    }
    const isPassword = type === 'password'
    const start = descriptor.selectionStart
    const end = descriptor.selectionEnd
    const hasSelection = start !== null && end !== null && start !== end
    const selectedText =
      hasSelection && !isPassword
        ? descriptor.value.slice(Math.min(start, end), Math.max(start, end))
        : ''
    const writable = !descriptor.disabled && !descriptor.readOnly
    return {
      editable: true,
      canCut: writable && hasSelection && !isPassword,
      canCopy: hasSelection && !isPassword,
      canPaste: writable,
      canSelectAll: !descriptor.disabled && descriptor.value.length > 0,
      isPassword,
      selectedText,
    }
  }

  if (descriptor.kind === 'textarea') {
    const start = descriptor.selectionStart
    const end = descriptor.selectionEnd
    const hasSelection = start !== null && end !== null && start !== end
    const selectedText = hasSelection
      ? descriptor.value.slice(Math.min(start, end), Math.max(start, end))
      : ''
    const writable = !descriptor.disabled && !descriptor.readOnly
    return {
      editable: true,
      canCut: writable && hasSelection,
      canCopy: hasSelection,
      canPaste: writable,
      canSelectAll: !descriptor.disabled && descriptor.value.length > 0,
      isPassword: false,
      selectedText,
    }
  }

  const hasSelection = descriptor.selectedText.length > 0
  return {
    editable: true,
    canCut: hasSelection,
    canCopy: hasSelection,
    canPaste: true,
    canSelectAll: descriptor.textContent.length > 0,
    isPassword: false,
    selectedText: descriptor.selectedText,
  }
}

/** Finds the nearest editable control element for a DOM event target, if any. */
export const findEditableTarget = (
  target: EventTarget | null
): HTMLInputElement | HTMLTextAreaElement | HTMLElement | null => {
  if (!(target instanceof Node)) {
    return null
  }
  const el = target instanceof Element ? target : target.parentElement
  if (!el) {
    return null
  }
  const input = el.closest('input')
  if (input instanceof HTMLInputElement) {
    const type = (input.getAttribute('type') ?? input.type ?? 'text').toLowerCase()
    return NON_TEXT_INPUT_TYPES.has(type) ? null : input
  }
  const textarea = el.closest('textarea')
  if (textarea instanceof HTMLTextAreaElement) {
    return textarea
  }
  const editable = el.closest<HTMLElement>('[contenteditable]')
  if (editable && editable.isContentEditable) {
    return editable
  }
  return null
}

/** Returns the current selected text if and only if the selection intersects `container`. */
export const getSelectionWithin = (container: Element | null): string => {
  if (!container || typeof window === 'undefined') {
    return ''
  }
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return ''
  }
  const text = selection.toString()
  if (!text) {
    return ''
  }
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i)
    if (container.contains(range.commonAncestorContainer) || range.intersectsNode(container)) {
      return text
    }
  }
  return ''
}

/** Extracts an `EditableControlDescriptor` from a live DOM editable target. */
export const describeEditableTarget = (
  element: HTMLInputElement | HTMLTextAreaElement | HTMLElement | null
): EditableControlDescriptor | null => {
  if (!element) {
    return null
  }
  if (element instanceof HTMLInputElement) {
    return {
      kind: 'input',
      inputType: element.getAttribute('type') ?? element.type ?? 'text',
      value: element.value,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
      disabled: element.disabled,
      readOnly: element.readOnly,
    }
  }
  if (element instanceof HTMLTextAreaElement) {
    return {
      kind: 'textarea',
      value: element.value,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
      disabled: element.disabled,
      readOnly: element.readOnly,
    }
  }
  if (element.isContentEditable) {
    return {
      kind: 'contenteditable',
      textContent: element.textContent ?? '',
      selectedText: getSelectionWithin(element),
    }
  }
  return null
}
