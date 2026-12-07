import { DEEPSEEK_MODELS, type ModelProvider } from '@simple-syrup/lib-agent'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTestSlice } from './harness.js'

// Expected values come from SPEC.md §6: draft image and PDF tiles open the attachment preview,
// including while they upload; other draft tiles do not open, and a failed tile keeps its
// retry. "Preview" is `previewActionView` in the en-US catalogue.

type Upload = 'inline' | 'pending' | 'fails'

const providerWith = (upload: Upload): ModelProvider => {
  const model = DEEPSEEK_MODELS[0]
  assert.ok(model)
  return {
    id: 'preview-test',
    label: 'Preview Test',
    defaultModel: model.id,
    models: [model],
    isConfigured: () => true,
    modelSpec: () => model,
    streamMessage: () => {
      throw new Error('attachment preview tests never stream')
    },
    classifyError: () => 'serverBusy',
    ...(upload === 'inline'
      ? {}
      : {
          attachments: {
            upload: () =>
              upload === 'pending'
                ? new Promise<string>(() => {})
                : Promise.reject(new Error('rejected by the provider')),
            invalidatedFileIds: () => null,
            classifyUploadError: () => null,
          },
        }),
  }
}

const photo = () =>
  new File([new Uint8Array([137, 80, 78, 71])], 'diagram.png', { type: 'image/png' })
const pdf = () => new File(['%PDF-1.7\n'], 'plan.pdf', { type: 'application/pdf' })
const code = () => new File(['export const x = 1\n'], 'example.ts', { type: 'text/plain' })

/** The opening tag of the draft tile whose tooltip is `name`. */
const tileTag = (html: string, name: string): string => {
  const at = html.indexOf(`title="${name}"`)
  assert.notEqual(at, -1, `no tile titled ${name}`)
  const start = Math.max(html.lastIndexOf('<div', at), html.lastIndexOf('<button', at))
  return html.slice(start, html.indexOf('>', at) + 1)
}

const draftHtml = async (upload: Upload, files: File[]) => {
  const slice = createTestSlice({ provider: providerWith(upload) })
  await slice.commands.init()
  assert.equal(slice.commands.attach(null, files), null)
  // Let a rejected upload settle into its error state before rendering.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const html = renderToStaticMarkup(createElement(slice.ChatMain, { siderMode: 'absent' }))
  slice.dispose()
  return html
}

describe('draft attachment preview', () => {
  it('makes a draft image tile a button that opens its preview', async () => {
    const tag = tileTag(await draftHtml('inline', [photo()]), 'diagram.png')
    assert.match(tag, /role="button"/)
    assert.match(tag, /tabindex="0"/)
    assert.match(tag, /aria-label="Preview: diagram\.png"/)
  })

  it('opens an image tile while its upload is still running', async () => {
    const tag = tileTag(await draftHtml('pending', [photo()]), 'diagram.png')
    assert.match(tag, /role="button"/)
    assert.match(tag, /aria-label="Preview: diagram\.png"/)
  })

  it('opens a PDF tile, which has no thumbnail and so is a wide tile', async () => {
    const tag = tileTag(await draftHtml('inline', [pdf()]), 'plan.pdf')
    assert.match(tag, /role="button"/)
    assert.match(tag, /tabindex="0"/)
  })

  it('opens a Markdown tile up to 1 MB', async () => {
    const notes = new File(['# Notes\n\nBody.\n'], 'notes.md', { type: 'text/markdown' })
    const tag = tileTag(await draftHtml('inline', [notes]), 'notes.md')
    assert.match(tag, /role="button"/)
    assert.match(tag, /tabindex="0"/)

    const atLimit = new File(['# Long'], 'limit.markdown', { type: 'text/markdown' })
    Object.defineProperty(atLimit, 'size', { value: 1024 * 1024 })
    assert.match(tileTag(await draftHtml('inline', [atLimit]), 'limit.markdown'), /role="button"/)
  })

  it('leaves a Markdown file over 1 MB closed', async () => {
    const big = new File(['# Big'], 'big.md', { type: 'text/markdown' })
    Object.defineProperty(big, 'size', { value: 1024 * 1024 + 1 })
    const tag = tileTag(await draftHtml('inline', [big]), 'big.md')
    assert.doesNotMatch(tag, /role="button"/)
  })

  it('leaves other files closed', async () => {
    const tag = tileTag(await draftHtml('inline', [code()]), 'example.ts')
    assert.doesNotMatch(tag, /role="button"/)
    assert.doesNotMatch(tag, /tabindex=/)
  })

  it('keeps a failed image tile on retry instead of opening it', async () => {
    const html = await draftHtml('fails', [photo()])
    assert.match(html, /class="failedOverlay"[^>]*aria-label="[^"]*retry"/)
    assert.doesNotMatch(html, /aria-label="Preview: diagram\.png"/)
  })

  it('renders no preview until a tile is opened', async () => {
    const html = await draftHtml('inline', [photo(), pdf()])
    assert.doesNotMatch(html, /<dialog[^>]*aria-label="diagram\.png"/)
    assert.doesNotMatch(html, /<iframe/)
  })
})
