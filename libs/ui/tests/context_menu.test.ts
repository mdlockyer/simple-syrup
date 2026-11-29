import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  VIEWPORT_PADDING,
  computeContextMenuPosition,
  createContextMenuCoordinator,
  normalizeContextMenuOptions,
  resolveEditableMenuState,
  type MenuOption,
} from '@deepseek-chat/lib-ui'

const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const cmd = (key: string, label = key): MenuOption => ({
  key,
  label,
  onSelect: () => {},
})

const sep = (key: string): MenuOption => ({ type: 'separator', key })

describe('lib-ui ContextMenuCoordinator', () => {
  it('replaces active menu, fires onClose cleanly, and isolates sibling instances', () => {
    const a = createContextMenuCoordinator()
    const b = createContextMenuCoordinator()
    const closed: string[] = []
    let notifyCount = 0
    const unsub = a.subscribe(() => {
      notifyCount += 1
    })

    a.open({
      x: 100,
      y: 120,
      options: [cmd('rename')],
      onClose: () => closed.push('first'),
    })
    assert.equal(a.getSnapshot()?.x, 100)
    assert.equal(b.getSnapshot(), null)

    a.open({
      x: 240,
      y: 260,
      options: [cmd('delete')],
      onClose: () => closed.push('second'),
    })
    assert.deepEqual(closed, ['first'])
    assert.equal(a.getSnapshot()?.x, 240)
    assert.equal(a.getSnapshot()?.options[0]?.key, 'delete')

    a.close()
    a.close()
    assert.deepEqual(closed, ['first', 'second'])
    assert.equal(a.getSnapshot(), null)
    assert.equal(notifyCount, 3)
    unsub()
  })

  it('normalizes redundant separators and closes instead of opening an empty menu', () => {
    const cleaned = normalizeContextMenuOptions([
      sep('lead'),
      cmd('a'),
      sep('s1'),
      sep('s2'),
      cmd('b'),
      sep('trail'),
    ])
    assert.deepEqual(
      cleaned.map((opt) => opt.key),
      ['a', 's1', 'b']
    )
    assert.deepEqual(normalizeContextMenuOptions([sep('only')]), [])

    const coord = createContextMenuCoordinator()
    let closedCount = 0
    coord.open({
      x: 50,
      y: 50,
      options: [cmd('open')],
      onClose: () => {
        closedCount += 1
      },
    })
    coord.open({ x: 80, y: 80, options: [sep('empty')] })
    assert.equal(coord.getSnapshot(), null)
    assert.equal(closedCount, 1)
  })
})

describe('lib-ui computeContextMenuPosition', () => {
  it('flips horizontally to the left near the right edge and upward near the bottom edge', () => {
    const nearRightBottom = computeContextMenuPosition({
      point: { x: 980, y: 780 },
      floating: { width: 180, height: 140, scrollHeight: 140 },
      viewport: { width: 1000, height: 800 },
    })
    assert.equal(nearRightBottom.resolvedAlign, 'end')
    assert.equal(nearRightBottom.resolvedSide, 'top')
    assert.ok(
      nearRightBottom.left !== undefined && nearRightBottom.left + 180 <= 1000 - VIEWPORT_PADDING
    )
    assert.ok(nearRightBottom.top + 140 <= 800 - VIEWPORT_PADDING)

    const nearTopLeft = computeContextMenuPosition({
      point: { x: 40, y: 40 },
      floating: { width: 180, height: 140, scrollHeight: 140 },
      viewport: { width: 1000, height: 800 },
    })
    assert.equal(nearTopLeft.resolvedAlign, 'start')
    assert.equal(nearTopLeft.resolvedSide, 'bottom')
  })

  it('keeps menus within viewport padding across randomized cursor/viewport geometries', () => {
    const rand = mulberry32(9001)
    for (let i = 0; i < 200; i += 1) {
      const vw = 360 + Math.floor(rand() * 1200)
      const vh = 480 + Math.floor(rand() * 800)
      const fw = 120 + Math.floor(rand() * 180)
      const fh = 60 + Math.floor(rand() * 200)
      const x = Math.floor(rand() * vw)
      const y = Math.floor(rand() * vh)

      const pos = computeContextMenuPosition({
        point: { x, y },
        floating: { width: fw, height: fh, scrollHeight: fh },
        viewport: { width: vw, height: vh },
      })

      assert.ok(pos.left !== undefined)
      assert.ok(pos.left >= VIEWPORT_PADDING)
      if (fw + VIEWPORT_PADDING * 2 <= vw) {
        assert.ok(pos.left + fw <= vw - VIEWPORT_PADDING + 0.01)
      }
      if (fh + VIEWPORT_PADDING * 2 <= vh) {
        assert.ok(pos.top >= VIEWPORT_PADDING - 0.01)
        assert.ok(pos.top + fh <= vh - VIEWPORT_PADDING + 0.01)
      }
    }
  })
})

describe('lib-ui resolveEditableMenuState', () => {
  it('treats non-text input types as non-editable', () => {
    for (const inputType of ['checkbox', 'radio', 'file', 'button', 'submit', 'hidden']) {
      const state = resolveEditableMenuState({
        kind: 'input',
        inputType,
        value: 'x',
        selectionStart: 0,
        selectionEnd: 1,
        disabled: false,
        readOnly: false,
      })
      assert.equal(state.editable, false)
    }
  })

  it('disables Cut and Copy on unrevealed password inputs while keeping Paste enabled', () => {
    const state = resolveEditableMenuState({
      kind: 'input',
      inputType: 'password',
      value: 'sk-secret-123',
      selectionStart: 0,
      selectionEnd: 9,
      disabled: false,
      readOnly: false,
    })
    assert.deepEqual(state, {
      editable: true,
      canCut: false,
      canCopy: false,
      canPaste: true,
      canSelectAll: true,
      isPassword: true,
      selectedText: '',
    })
  })

  it('respects selection, readOnly, disabled, and contenteditable states', () => {
    const selectedText = resolveEditableMenuState({
      kind: 'input',
      inputType: 'text',
      value: 'hello world',
      selectionStart: 0,
      selectionEnd: 5,
      disabled: false,
      readOnly: false,
    })
    assert.equal(selectedText.editable, true)
    assert.equal(selectedText.canCut, true)
    assert.equal(selectedText.canCopy, true)
    assert.equal(selectedText.canPaste, true)
    assert.equal(selectedText.canSelectAll, true)
    assert.equal(selectedText.selectedText, 'hello')

    const readOnly = resolveEditableMenuState({
      kind: 'textarea',
      value: 'immutable',
      selectionStart: 0,
      selectionEnd: 4,
      disabled: false,
      readOnly: true,
    })
    assert.equal(readOnly.editable, true)
    assert.equal(readOnly.canCut, false)
    assert.equal(readOnly.canCopy, true)
    assert.equal(readOnly.canPaste, false)
    assert.equal(readOnly.canSelectAll, true)

    const composer = resolveEditableMenuState({
      kind: 'contenteditable',
      textContent: 'draft text',
      selectedText: '',
    })
    assert.equal(composer.editable, true)
    assert.equal(composer.canCut, false)
    assert.equal(composer.canCopy, false)
    assert.equal(composer.canPaste, true)
    assert.equal(composer.canSelectAll, true)
  })
})
