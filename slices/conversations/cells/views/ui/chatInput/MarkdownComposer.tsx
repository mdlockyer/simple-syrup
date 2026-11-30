import { Extension, type Editor } from '@tiptap/core'
import { Placeholder } from '@tiptap/extensions'
import { EditorContent, useEditor } from '@tiptap/react'
import clsx from 'clsx'
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react'
import styles from './MarkdownComposer.module.css'
import {
  createComposerBaseExtensions,
  looksLikeMarkdown,
  matchCodeFenceTrigger,
  normalizeComposerMarkdown,
} from './markdownComposerExtensions.js'

export type MarkdownComposerHandle = {
  focus: (options?: { preventScroll?: boolean }) => void
  blur: () => void
  insertText: (text: string) => void
}

export type MarkdownComposerProps = {
  value: string
  onChange: (markdown: string) => void
  placeholder?: string
  ariaLabel?: string
  autoFocus?: boolean
  disabled?: boolean
  hidden?: boolean
  submitOnEnter?: boolean
  onSubmit: () => void
  onEscape?: () => void
  /** Optional keyboard interceptor invoked before composer shortcuts; return true to consume. */
  onKeyDownIntercept?: (event: KeyboardEvent) => boolean
  onPasteFiles?: (files: File[]) => void
  className?: string
  editorClassName?: string
}

export const MarkdownComposer = forwardRef<MarkdownComposerHandle, MarkdownComposerProps>(
  function MarkdownComposer(
    {
      value,
      onChange,
      placeholder = '',
      ariaLabel,
      autoFocus = false,
      disabled = false,
      hidden = false,
      submitOnEnter = true,
      onSubmit,
      onEscape,
      onKeyDownIntercept,
      onPasteFiles,
      className,
      editorClassName,
    },
    ref
  ) {
    const lastEmittedRef = useRef(value)
    const onChangeRef = useRef(onChange)
    onChangeRef.current = onChange
    const onSubmitRef = useRef(onSubmit)
    onSubmitRef.current = onSubmit
    const onEscapeRef = useRef(onEscape)
    onEscapeRef.current = onEscape
    const onKeyDownInterceptRef = useRef(onKeyDownIntercept)
    onKeyDownInterceptRef.current = onKeyDownIntercept
    const onPasteFilesRef = useRef(onPasteFiles)
    onPasteFilesRef.current = onPasteFiles
    const submitOnEnterRef = useRef(submitOnEnter)
    submitOnEnterRef.current = submitOnEnter
    const placeholderRef = useRef(placeholder)
    placeholderRef.current = placeholder
    const didAutoFocusRef = useRef(false)
    const editorRef = useRef<Editor | null>(null)

    const extensions = useMemo(() => {
      const convertCodeFenceLine = (current: Editor): boolean => {
        const { empty, $from } = current.state.selection
        if (
          !empty ||
          $from.parent.type.name !== 'paragraph' ||
          $from.parentOffset !== $from.parent.content.size
        ) {
          return false
        }
        const language = matchCodeFenceTrigger($from.parent.textContent)
        if (language === null) {
          return false
        }
        const start = $from.start()
        const end = $from.end()
        return current
          .chain()
          .command(({ tr }) => {
            tr.delete(start, end)
            return true
          })
          .setCodeBlock(language ? { language } : undefined)
          .run()
      }

      const chatKeymap = Extension.create({
        name: 'chatComposerKeymap',
        priority: 1000,
        addKeyboardShortcuts() {
          return {
            'Mod-Enter': () => {
              if (this.editor.view.composing) {
                return false
              }
              onSubmitRef.current()
              return true
            },
            Escape: () => {
              if (this.editor.view.composing || !onEscapeRef.current) {
                return false
              }
              onEscapeRef.current()
              return true
            },
            Enter: () => {
              if (this.editor.view.composing) {
                return false
              }
              if (convertCodeFenceLine(this.editor)) {
                return true
              }
              if (!submitOnEnterRef.current) {
                return false
              }
              if (this.editor.isActive('codeBlock') || this.editor.isActive('listItem')) {
                return false
              }
              onSubmitRef.current()
              return true
            },
            'Shift-Enter': () => {
              if (this.editor.view.composing) {
                return false
              }
              if (convertCodeFenceLine(this.editor)) {
                return true
              }
              if (this.editor.isActive('codeBlock')) {
                return this.editor.commands.newlineInCode()
              }
              if (this.editor.isActive('listItem')) {
                return this.editor.commands.setHardBreak()
              }
              return this.editor.commands.splitBlock()
            },
          }
        },
      })

      return [
        ...createComposerBaseExtensions(),
        Placeholder.configure({
          emptyEditorClass: styles.empty,
          placeholder: () => placeholderRef.current,
        }),
        chatKeymap,
      ]
    }, [])

    const editor = useEditor({
      extensions,
      content: value,
      contentType: 'markdown',
      editable: !disabled,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: {
          class: clsx(styles.editor, editorClassName),
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': ariaLabel ?? placeholder,
          spellcheck: 'true',
        },
        handleKeyDown: (_view, event) => {
          if (onKeyDownInterceptRef.current?.(event)) {
            event.preventDefault()
            return true
          }
          return false
        },
        handlePaste: (view, event) => {
          const files = Array.from(event.clipboardData?.files ?? [])
          if (files.length > 0 && onPasteFilesRef.current) {
            event.preventDefault()
            onPasteFilesRef.current(files)
            return true
          }
          if (!event.clipboardData) {
            return false
          }
          const html = event.clipboardData.getData('text/html')
          const vscode = event.clipboardData.getData('vscode-editor-data')
          const plain = event.clipboardData.getData('text/plain')
          if (html || vscode || !plain || !looksLikeMarkdown(plain)) {
            return false
          }
          const insideCodeBlock = view.state.selection.$from.parent.type.name === 'codeBlock'
          if (insideCodeBlock) {
            return false
          }
          event.preventDefault()
          editorRef.current?.commands.insertContent(plain, { contentType: 'markdown' })
          return true
        },
      },
      onUpdate: ({ editor: current }) => {
        const next = normalizeComposerMarkdown(current.getMarkdown())
        if (next !== lastEmittedRef.current) {
          lastEmittedRef.current = next
          onChangeRef.current(next)
        }
      },
    })
    editorRef.current = editor

    useEffect(() => {
      if (!editor.isDestroyed) {
        editor.setEditable(!disabled, false)
      }
    }, [editor, disabled])

    useEffect(() => {
      if (editor.isDestroyed || value === lastEmittedRef.current) {
        return
      }
      lastEmittedRef.current = value
      editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false })
    }, [editor, value])

    useEffect(() => {
      if (editor.isDestroyed) {
        return
      }
      const label = ariaLabel ?? placeholder
      editor.view.dom.setAttribute('aria-label', label)
      // Trigger a no-op transaction so the Placeholder decoration refreshes on locale/session switch.
      editor.view.dispatch(editor.state.tr)
    }, [editor, placeholder, ariaLabel])

    useEffect(() => {
      if (!editor.isDestroyed && autoFocus && !disabled && !didAutoFocusRef.current) {
        didAutoFocusRef.current = true
        editor.commands.focus('end')
      }
    }, [editor, autoFocus, disabled])

    useImperativeHandle(
      ref,
      () => ({
        focus: (options) => {
          if (editor.isDestroyed) {
            return
          }
          if (options?.preventScroll) {
            editor.view.dom.focus({ preventScroll: true })
          } else {
            editor.commands.focus('end')
          }
        },
        blur: () => {
          if (!editor.isDestroyed) {
            editor.commands.blur()
          }
        },
        insertText: (text: string) => {
          if (!text || editor.isDestroyed) {
            return
          }
          const { from, to } = editor.state.selection
          editor.view.dispatch(editor.state.tr.insertText(text, from, to))
          requestAnimationFrame(() => {
            if (!editor.isDestroyed) {
              editor.view.dom.focus({ preventScroll: true })
            }
          })
        },
      }),
      [editor]
    )

    return (
      <div
        className={clsx(styles.root, hidden && styles.hidden, className)}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault()
            editor.view.dom.focus({ preventScroll: true })
          }
        }}
      >
        <EditorContent editor={editor} />
      </div>
    )
  }
)
