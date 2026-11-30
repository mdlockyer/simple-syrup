import { Banner, Button, SettingInlineConfirm, SettingRow } from '@deepseek-chat/lib-ui'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

describe('libs/ui accessibility and slip-prevention invariants', () => {
  it('renders non-colour status icons on success, warning, and error banners', () => {
    for (const tone of ['success', 'warning', 'error'] as const) {
      const html = renderToStaticMarkup(
        createElement(Banner, { tone, compact: true }, `Status for ${tone}`)
      )
      assert.ok(html.includes('<svg'), `${tone} Banner must include a default status icon`)
    }
  })

  it('announces SettingRow status changes via live regions', () => {
    const okHtml = renderToStaticMarkup(
      createElement(SettingRow, { label: 'Mode', status: { text: 'Saved' } })
    )
    assert.ok(okHtml.includes('role="status"'))
    assert.ok(okHtml.includes('aria-live="polite"'))

    const errHtml = renderToStaticMarkup(
      createElement(SettingRow, { label: 'Mode', status: { text: 'Failed', error: true } })
    )
    assert.ok(errHtml.includes('role="alert"'))
    assert.ok(errHtml.includes('aria-live="assertive"'))
  })

  it('keeps SettingInlineConfirm quiet at rest and places Cancel at the trigger edge when confirming', () => {
    const restHtml = renderToStaticMarkup(
      createElement(SettingInlineConfirm, {
        confirming: false,
        triggerLabel: 'Remove…',
        confirmLabel: 'Remove server',
        cancelLabel: 'Cancel',
        onOpen: () => undefined,
        onConfirm: () => undefined,
        onCancel: () => undefined,
      })
    )
    assert.ok(restHtml.includes('Remove…'))
    assert.ok(!restHtml.includes('danger'), 'trigger at rest must not render red danger styling')

    const endConfirmHtml = renderToStaticMarkup(
      createElement(SettingInlineConfirm, {
        confirming: true,
        align: 'end',
        triggerLabel: 'Remove…',
        confirmLabel: 'Remove server',
        cancelLabel: 'Cancel',
        onOpen: () => undefined,
        onConfirm: () => undefined,
        onCancel: () => undefined,
      })
    )
    assert.ok(
      endConfirmHtml.indexOf('Remove server') < endConfirmHtml.indexOf('Cancel'),
      'right-aligned confirm places Cancel on the right so a double-click cannot confirm deletion'
    )

    const startConfirmHtml = renderToStaticMarkup(
      createElement(SettingInlineConfirm, {
        confirming: true,
        align: 'start',
        triggerLabel: 'Remove…',
        confirmLabel: 'Remove server',
        cancelLabel: 'Cancel',
        onOpen: () => undefined,
        onConfirm: () => undefined,
        onCancel: () => undefined,
      })
    )
    assert.ok(
      startConfirmHtml.indexOf('Cancel') < startConfirmHtml.indexOf('Remove server'),
      'left-aligned confirm places Cancel on the left so a double-click cannot confirm deletion'
    )
  })

  it('preserves Button label layout box under loading state with overlay spinner', () => {
    const html = renderToStaticMarkup(createElement(Button, { loading: true }, 'Save'))
    assert.ok(html.includes('aria-busy="true"'))
    assert.ok(html.includes('Save'))
    assert.ok(html.includes('contentHidden'))
    assert.ok(html.includes('loadingOverlay'))
  })
})
