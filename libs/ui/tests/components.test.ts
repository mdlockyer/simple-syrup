import {
  Banner,
  Button,
  DetentSlider,
  Dialog,
  MenuRow,
  SettingInlineConfirm,
  SettingRow,
  Tab,
  TabList,
  Tabs,
} from '@simple-syrup/lib-ui'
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

  it('wires HoverGlide natively into pill TabList and mutes the selected tab', () => {
    const pillHtml = renderToStaticMarkup(
      createElement(
        Tabs,
        { value: 'mcp', orientation: 'vertical', onChange: () => undefined },
        createElement(
          TabList,
          { ariaLabel: 'Settings' },
          createElement(Tab, { value: 'general' }, 'General'),
          createElement(Tab, { value: 'mcp' }, 'MCP')
        )
      )
    )
    assert.ok(pillHtml.includes('data-hover-glide-surface="active"'))
    assert.ok(
      pillHtml.includes('aria-hidden="true"'),
      'pill TabList must render the HoverGlide indicator element'
    )
    const buttons = [...pillHtml.matchAll(/<button\b[^>]*>.*?<\/button>/g)].map((m) => m[0])
    assert.equal(buttons.length, 2)
    assert.ok(
      buttons[0]?.includes('aria-selected="false"') &&
        buttons[0]?.includes('data-hover-glide-item=""'),
      'unselected pill Tab must be an active glide target'
    )
    assert.ok(
      buttons[1]?.includes('aria-selected="true"') &&
        buttons[1]?.includes('data-hover-glide-item="muted"'),
      'selected pill Tab must mute the glider so its active surface stays unobstructed'
    )

    const underlineHtml = renderToStaticMarkup(
      createElement(
        Tabs,
        { value: 'a', onChange: () => undefined },
        createElement(
          TabList,
          { ariaLabel: 'Modes', variant: 'underline' },
          createElement(Tab, { value: 'a' }, 'A'),
          createElement(Tab, { value: 'b' }, 'B')
        )
      )
    )
    assert.ok(underlineHtml.includes('data-hover-glide-surface="disabled"'))
    assert.ok(
      !underlineHtml.includes('aria-hidden="true"'),
      'underline TabList must not render a HoverGlide pill indicator'
    )
  })

  it('forwards Dialog headerClassName and mainClassName onto their structural wrappers', () => {
    const html = renderToStaticMarkup(
      createElement(
        Dialog,
        {
          open: true,
          title: 'Settings',
          closable: true,
          className: 'custom-panel',
          headerClassName: 'custom-header',
          mainClassName: 'custom-main',
          onClose: () => undefined,
        },
        'Body'
      )
    )
    assert.ok(html.includes('custom-panel'))
    assert.ok(html.includes('custom-header'))
    assert.ok(html.includes('custom-main'))
    assert.ok(
      html.indexOf('custom-header') < html.indexOf('Settings'),
      'headerClassName must wrap the dialog heading'
    )
  })

  it('shows DetentSlider levels as numbers only: one segment per step, an optional readout', () => {
    const slider = renderToStaticMarkup(
      createElement(DetentSlider, {
        min: 0,
        max: 3,
        value: 2,
        ariaLabel: 'Effort',
        onChange: () => {},
      })
    )
    assert.match(slider, /type="range"[^>]*aria-valuenow="2"/)
    assert.doesNotMatch(slider, /aria-valuetext/)
    // One segment per step (0..3 is three), filled up to the value; the gaps are the detents.
    assert.equal(slider.match(/class="segment( segmentFilled)?"/g)?.length, 3)
    assert.equal(slider.match(/class="segment segmentFilled"/g)?.length, 2)
    assert.match(slider, /class="readout"[^>]*>2</)

    const bare = renderToStaticMarkup(
      createElement(DetentSlider, {
        min: 0,
        max: 0,
        value: 0,
        fill: true,
        readout: false,
        disabled: true,
        ariaLabel: 'Effort',
        onChange: () => {},
      })
    )
    assert.match(bare, /class="root fill disabled"/)
    assert.doesNotMatch(bare, /class="readout"/)
    assert.match(bare, /type="range"[^>]*disabled=""/)

    // Always-on floor (`trackMin: 0`, `min: 1`) keeps the leading segment filled and thumb off 0%.
    const floored = renderToStaticMarkup(
      createElement(DetentSlider, {
        trackMin: 0,
        min: 1,
        max: 4,
        value: 1,
        readout: false,
        ariaLabel: 'Effort',
        onChange: () => {},
      })
    )
    assert.equal(floored.match(/class="segment( segmentFilled)?"/g)?.length, 4)
    assert.equal(floored.match(/class="segment segmentFilled"/g)?.length, 1)
    assert.match(floored, /class="thumb" style="left:25%"/)
    assert.match(floored, /aria-valuemin="1"[^>]*aria-valuenow="1"/)
  })

  it('marks MenuRow buttons for row navigation and states the current choice', () => {
    const current = renderToStaticMarkup(
      createElement(MenuRow, { label: 'Model A', description: 'Provider', selected: true })
    )
    assert.match(current, /^<button type="button" data-menu-row="" aria-current="true"/)
    assert.match(current, />Provider</)
    assert.match(current, /class="check"/)

    const other = renderToStaticMarkup(createElement(MenuRow, { label: 'Model B' }))
    assert.doesNotMatch(other, /aria-current/)
    assert.doesNotMatch(other, /class="check"/)
  })
})
