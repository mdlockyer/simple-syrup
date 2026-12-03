import { DEEPSEEK_MODELS, type ModelProvider, type ModelSpec } from '@deepseek-chat/lib-agent'
import { createToolRegistry } from '@deepseek-chat/lib-tools'
import { memoryStore } from '@deepseek-chat/test-support'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTestSlice } from './harness.js'

// Expected values come from SPEC.md §6 and the en-US catalogue: the pill shows the model's name and
// nothing else (no reasoning glyph, no tool icons), whatever the reasoning preset, the model's
// stops, the tools that are on, or whether another model can be picked. Its accessible name starts
// with that visible name (WCAG 2.5.3).

const flash = DEEPSEEK_MODELS[0]

const spec = (id: string, levels: ModelSpec['reasoningLevels'] | null): ModelSpec => ({
  id,
  provider: 'acme',
  label: `Acme ${id}`,
  contextWindow: 200_000,
  maxOutputTokens: 8192,
  capabilities: {
    thinking: levels !== null,
    vision: false,
    documents: false,
    tools: true,
    promptCaching: false,
  },
  ...(levels ? { reasoningLevels: levels } : {}),
})

/** A provider that answers with one fixed model; it never streams in these tests. */
const providerFor = (model: ModelSpec): ModelProvider => ({
  id: 'acme',
  label: 'Acme',
  defaultModel: model.id,
  models: [model],
  isConfigured: () => true,
  modelSpec: () => model,
  streamMessage: () => {
    throw new Error('run menu tests never stream')
  },
  classifyError: () => 'serverBusy',
})

const chooser = (available: boolean) => ({
  isAvailable: () => available,
  subscribe: () => () => {},
  List: () => null,
})

type Slice = ReturnType<typeof createTestSlice>

/** The run menu's pill: the last dialog trigger in the composer row, once history has loaded. */
const pill = async (slice: Slice) => {
  await slice.commands.init()
  const html = renderToStaticMarkup(createElement(slice.ChatMain, { siderMode: 'absent' }))
  const start = html.lastIndexOf('<button', html.lastIndexOf('aria-haspopup="dialog"'))
  const tag = html.slice(start, html.indexOf('>', start) + 1)
  const body = html.slice(html.indexOf('>', start) + 1, html.indexOf('</button>', start))
  const label = /aria-label="([^"]*)"/.exec(tag)?.[1]
  const text = body.replace(/<[^>]*>/g, '')
  return { tag, body, label, text }
}

describe('composer run menu pill', () => {
  const expectNameOnly = (shown: Awaited<ReturnType<typeof pill>>, name: string) => {
    assert.equal(shown.text, name)
    assert.equal(shown.label, `${name}, model, reasoning and tools`)
    assert.doesNotMatch(shown.body, /<svg/)
  }

  it('shows only the model name for the default model, with reasoning on', async () => {
    assert.ok(flash)
    expectNameOnly(await pill(createTestSlice()), flash.label)
  })

  it('shows only the model name whether or not another model can be picked', async () => {
    assert.ok(flash)
    for (const available of [true, false]) {
      const slice = createTestSlice({
        ui: {
          voice: null,
          openSettings: () => {},
          openInApp: null,
          saveFile: async () => {},
          composerModelChooser: chooser(available),
        },
      })
      expectNameOnly(await pill(slice), flash.label)
    }
  })

  it('shows no tool icons while tools are on', async () => {
    assert.ok(flash)
    const tools = createToolRegistry([
      {
        id: 'web',
        toggle: {
          id: 'web',
          label: () => 'Web search',
          icon: createElement('svg', { 'data-tool': 'web' }),
          isEnabled: () => true,
          setEnabled: () => {},
          subscribe: () => () => {},
        },
        declareTools: () => [],
        instructions: () => null,
        handles: () => false,
        effectOf: () => 'read',
        run: () => Promise.reject(new Error('run menu tests never run tools')),
      },
    ])
    expectNameOnly(await pill(createTestSlice({ tools })), flash.label)
  })

  it('names models without reasoning, and with any stops, the same way', async () => {
    const plain = spec('plain', null)
    expectNameOnly(await pill(createTestSlice({ provider: providerFor(plain) })), plain.label)
    const store = memoryStore()
    store.set('chat-demo:reasoning-effort', '0')
    const always = spec('always', [
      { kind: 'effort', value: 'minimal' },
      { kind: 'effort', value: 'high' },
    ])
    const slice = createTestSlice({ store, provider: providerFor(always) })
    expectNameOnly(await pill(slice), always.label)
    assert.equal(slice.getReasoningEffort(), 0, 'display clamping never rewrites the preset')
  })

  it('reads a legacy DeepThink-off flag as preset 0', async () => {
    const store = memoryStore()
    store.set('chat-demo:thinking', 'false')
    assert.equal(createTestSlice({ store }).getReasoningEffort(), 0)
  })
})
