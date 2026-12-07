import { DEEPSEEK_MODELS, type ModelProvider } from '@simple-syrup/lib-agent'
import { memoryBlobStore } from '@simple-syrup/test-support'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTestSlice } from './harness.js'

const inlineProvider = (): ModelProvider => {
  const model = DEEPSEEK_MODELS[0]
  assert.ok(model)
  return {
    id: 'inline-test',
    label: 'Inline Test',
    defaultModel: model.id,
    models: [model],
    isConfigured: () => true,
    modelSpec: () => model,
    streamMessage: async function* () {
      yield {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }
      yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Received.' },
      }
      yield { type: 'content_block_stop', index: 0 }
      yield {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
      }
      yield { type: 'message_stop' }
    },
    classifyError: () => 'serverBusy',
  }
}

describe('unified attachment tiles and composer drop target', () => {
  it('renders square and wide 64px tiles in the draft tray and sent messages without DragMask copy', async () => {
    const blobs = memoryBlobStore()
    const slice = createTestSlice({
      provider: inlineProvider(),
      blobs,
    })
    await slice.commands.init()

    const codeFile = new File(['export const x = 1\n'], 'example.ts', { type: 'text/plain' })
    const photoFile = new File([new Uint8Array([137, 80, 78, 71])], 'diagram.png', {
      type: 'image/png',
    })

    const refusal = slice.commands.attach(null, [codeFile, photoFile])
    assert.equal(refusal, null)

    const draftHtml = renderToStaticMarkup(createElement(slice.ChatMain, { siderMode: 'absent' }))
    assert.match(draftHtml, /example\.ts/)
    assert.match(draftHtml, /TS 19 B/)
    assert.match(draftHtml, /alt="diagram\.png"/)
    assert.match(draftHtml, /aria-label="Remove attachment"/)
    assert.doesNotMatch(draftHtml, /Drop files here to upload/)
    assert.doesNotMatch(draftHtml, /Up to 50 files/)
    assert.doesNotMatch(draftHtml, /won't attach/i)

    assert.equal(slice.commands.send(null), true)
    await slice.commands.whenIdle()

    const activeId = slice.getState().activeId
    assert.ok(activeId)
    const messages = slice.getChatMessages(activeId)
    const userMsg = messages.find((m) => m.role === 'user')
    assert.ok(userMsg && userMsg.role === 'user')
    assert.equal(userMsg.files.length, 2)

    const sentHtml = renderToStaticMarkup(createElement(slice.ChatMain, { siderMode: 'absent' }))
    assert.match(sentHtml, /example\.ts/)
    assert.match(sentHtml, /TS 19 B/)
    assert.match(sentHtml, /diagram\.png/)

    // Deleting the session cleans up both the attachment blob and any paired thumbnail blob.
    const fileId = userMsg.files[0]?.id
    assert.ok(fileId)
    await blobs.put([{ id: `thumb:${fileId}`, blob: new Blob(['png'], { type: 'image/png' }) }])
    assert.ok(await blobs.get(`thumb:${fileId}`))

    assert.equal(await slice.commands.removeSession(activeId), true)
    assert.equal(await blobs.get(fileId), undefined)
    assert.equal(await blobs.get(`thumb:${fileId}`), undefined)

    slice.dispose()
  })

  it('rejects unsupported formats, oversized files, and over-50 batches with concrete reasons', async () => {
    const slice = createTestSlice({ provider: inlineProvider() })
    await slice.commands.init()

    const badExt = new File(['bin'], 'clip.mov', { type: 'video/quicktime' })
    const extRefusal = slice.commands.attach(null, [badExt])
    assert.deepEqual(extRefusal, { key: 'uploadUnsupportedFormat' })

    const bigFile = new File(['x'], 'huge.txt', { type: 'text/plain' })
    Object.defineProperty(bigFile, 'size', { value: 65 * 1024 * 1024 })
    const sizeRefusal = slice.commands.attach(null, [bigFile])
    assert.deepEqual(sizeRefusal, { key: 'uploadMaxMBSize', params: { size: 64 } })

    const manyFiles = Array.from(
      { length: 51 },
      (_, i) => new File(['a'], `f${i}.txt`, { type: 'text/plain' })
    )
    const countRefusal = slice.commands.attach(null, manyFiles)
    assert.deepEqual(countRefusal, { key: 'uploadMaxFiles', params: { count: 50 } })

    slice.dispose()
  })
})
