import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyDocumentTheme, THEME_ATTR } from '@simple-syrup/spine/design'

describe('spine/design theme contract', () => {
  it('writes literal data-theme and color-scheme on the root element matching tokens.css', () => {
    assert.equal(THEME_ATTR, 'data-theme')
    const attrs = new Map<string, string>()
    const root = {
      setAttribute: (name: string, value: string) => {
        attrs.set(name, value)
      },
      style: { colorScheme: '' },
    }

    applyDocumentTheme(root, 'dark')
    assert.equal(attrs.get('data-theme'), 'dark')
    assert.equal(root.style.colorScheme, 'dark')

    applyDocumentTheme(root, 'light')
    assert.equal(attrs.get('data-theme'), 'light')
    assert.equal(root.style.colorScheme, 'light')
  })
})
