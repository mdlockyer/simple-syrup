import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildFallbackContextMenu,
  parseContextLinkUrl,
  type FallbackMenuLabels,
} from '../contextMenu.js'
import { createTestRuntime } from './testRuntime.js'

const labels: FallbackMenuLabels = {
  cut: 'Cut',
  copy: 'Copy',
  paste: 'Paste',
  selectAll: 'Select all',
  copySelection: 'Copy selection',
  openInBuiltInBrowser: 'Open in built-in browser',
  openInDefaultBrowser: 'Open in default browser',
  openLink: 'Open link',
  copyLinkAddress: 'Copy link address',
  linkCopied: 'Link copied',
  copyFailed: 'Copy failed',
}

describe('app parseContextLinkUrl', () => {
  it('accepts http, https, and mailto links while rejecting unsafe or anchor-only URLs', () => {
    assert.deepEqual(parseContextLinkUrl('https://example.com/docs'), {
      href: 'https://example.com/docs',
      isHttp: true,
      forceExternal: false,
    })
    assert.deepEqual(parseContextLinkUrl('mailto:team@example.com'), {
      href: 'mailto:team@example.com',
      isHttp: false,
      forceExternal: false,
    })
    assert.deepEqual(
      parseContextLinkUrl('https://platform.deepseek.com/top_up', { forceExternal: true }),
      {
        href: 'https://platform.deepseek.com/top_up',
        isHttp: true,
        forceExternal: true,
      }
    )

    assert.equal(parseContextLinkUrl('#section-1'), null)
    assert.equal(parseContextLinkUrl('javascript:alert(1)'), null)
    assert.equal(parseContextLinkUrl('data:text/html,hi'), null)
    assert.equal(parseContextLinkUrl('file:///etc/passwd'), null)
    assert.equal(parseContextLinkUrl('   '), null)
  })
})

describe('app buildFallbackContextMenu priority', () => {
  it('prioritizes editable controls and wires edit actions cleanly', () => {
    const calls: string[] = []
    const options = buildFallbackContextMenu({
      editable: {
        editable: true,
        canCut: false,
        canCopy: false,
        canPaste: true,
        canSelectAll: true,
        isPassword: true,
        selectedText: '',
      },
      link: { href: 'https://ignored.example', isHttp: true, forceExternal: false },
      selectedText: 'ignored',
      labels,
      actions: {
        runEdit: (action) => calls.push(action),
        openExternal: () => calls.push('external'),
        copy: () => calls.push('copy'),
      },
    })

    assert.deepEqual(
      options.map((opt) => opt.key),
      ['edit-cut', 'edit-copy', 'edit-paste', 'edit-sep', 'edit-select-all']
    )
    const cut = options[0]
    const paste = options[2]
    assert.ok(cut && cut.type !== 'separator' && cut.disabled === true)
    assert.ok(paste && paste.type !== 'separator' && paste.disabled === false)
    paste.onSelect()
    assert.deepEqual(calls, ['paste'])
  })

  it('offers built-in and default browser for http links unless forceExternal or mailto', () => {
    const calls: string[] = []
    const httpOptions = buildFallbackContextMenu({
      editable: { editable: false },
      link: { href: 'https://example.com', isHttp: true, forceExternal: false },
      selectedText: 'Example',
      labels,
      actions: {
        runEdit: () => {},
        openInApp: (url) => calls.push(`in-app:${url}`),
        openExternal: (url) => calls.push(`ext:${url}`),
        copy: (text) => calls.push(`copy:${text}`),
      },
    })
    assert.deepEqual(
      httpOptions.map((opt) => opt.key),
      [
        'link-open-in-app',
        'link-open-external',
        'link-copy-url',
        'link-sel-sep',
        'link-copy-selection',
      ]
    )

    const forcedExternal = buildFallbackContextMenu({
      editable: { editable: false },
      link: { href: 'https://example.com', isHttp: true, forceExternal: true },
      selectedText: '',
      labels,
      actions: {
        runEdit: () => {},
        openInApp: (url) => calls.push(`in-app:${url}`),
        openExternal: (url) => calls.push(`ext:${url}`),
        copy: (text) => calls.push(`copy:${text}`),
      },
    })
    assert.deepEqual(
      forcedExternal.map((opt) => opt.key),
      ['link-open-external', 'link-copy-url']
    )

    const mailto = buildFallbackContextMenu({
      editable: { editable: false },
      link: { href: 'mailto:a@b.com', isHttp: false, forceExternal: false },
      selectedText: '',
      labels,
      actions: {
        runEdit: () => {},
        openInApp: (url) => calls.push(`in-app:${url}`),
        openExternal: (url) => calls.push(`ext:${url}`),
        copy: (text) => calls.push(`copy:${text}`),
      },
    })
    assert.deepEqual(
      mailto.map((opt) => (opt.type === 'separator' ? '---' : opt.label)),
      ['Open link', 'Copy link address']
    )
  })

  it('falls back to Copy on selected text and returns empty for unhandled chrome', () => {
    const copied: string[] = []
    const selectionOptions = buildFallbackContextMenu({
      editable: { editable: false },
      link: null,
      selectedText: 'selected phrase',
      labels,
      actions: {
        runEdit: () => {},
        openExternal: () => {},
        copy: (text) => copied.push(text),
      },
    })
    assert.deepEqual(
      selectionOptions.map((opt) => opt.key),
      ['selection-copy']
    )
    const first = selectionOptions[0]
    assert.ok(first && first.type !== 'separator')
    first.onSelect()
    assert.deepEqual(copied, ['selected phrase'])

    const chromeOptions = buildFallbackContextMenu({
      editable: { editable: false },
      link: null,
      selectedText: '',
      labels,
      actions: {
        runEdit: () => {},
        openExternal: () => {},
        copy: () => {},
      },
    })
    assert.deepEqual(chromeOptions, [])
  })

  it('isolates contextMenu coordinators across app runtimes and closes on dispose', () => {
    const a = createTestRuntime()
    const b = createTestRuntime()
    try {
      a.contextMenu.open({
        x: 10,
        y: 20,
        options: [{ key: 'k', label: 'Action', onSelect: () => {} }],
      })
      assert.notEqual(a.contextMenu.getSnapshot(), null)
      assert.equal(b.contextMenu.getSnapshot(), null)

      a.dispose()
      assert.equal(a.contextMenu.getSnapshot(), null)
    } finally {
      a.dispose()
      b.dispose()
    }
  })
})
