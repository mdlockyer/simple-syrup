import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  classifyApiError,
  type MessageStreamEvent,
  type ModelProvider,
} from '@simple-syrup/lib-agent'
import { createToolRegistry, type LiveTrack, type ToolCapability } from '@simple-syrup/lib-tools'
import { createTestSlice } from './harness.js'

Object.assign(globalThis, {
  document: { visibilityState: 'hidden' },
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
})

const createGate = () => {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const createStreamController = () => {
  const queue: (MessageStreamEvent | null)[] = []
  let wake: (() => void) | null = null
  const push = (event: MessageStreamEvent) => {
    queue.push(event)
    wake?.()
    wake = null
  }
  const end = () => {
    queue.push(null)
    wake?.()
    wake = null
  }
  async function* stream(): AsyncGenerator<MessageStreamEvent> {
    while (true) {
      while (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
      const next = queue.shift()
      if (next === null || next === undefined) {
        return
      }
      yield next
    }
  }
  return { push, end, stream }
}

const messageStart = (id: string): MessageStreamEvent => ({
  type: 'message_start',
  message: {
    id,
    model: 'test-model',
    usage: {
      input_tokens: 40,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
  },
})

const messageEnd = (stopReason: 'end_turn' | 'tool_use'): MessageStreamEvent[] => [
  {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 12 },
  },
  { type: 'message_stop' },
]

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

describe('conversations work strip stability', () => {
  it('carries active-batch detail across streaming calls, preserves track order, clears stale Thinking subtitle, and hides unknown tool names', async () => {
    const tracksState: LiveTrack[] = []
    const hooks: { publishTracks: (() => void) | null } = { publishTracks: null }
    const waitGate = createGate()
    let round = 0
    const round1 = createStreamController()
    const round2 = createStreamController()
    const round3 = createStreamController()

    const testModel = {
      id: 'test-model',
      provider: 'test-provider',
      label: 'Test Model',
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      capabilities: {
        thinking: true,
        vision: false,
        documents: false,
        tools: true,
        promptCaching: false,
      },
    }

    const provider: ModelProvider = {
      id: 'test-provider',
      label: 'Test Provider',
      defaultModel: 'test-model',
      models: [testModel],
      modelSpec: () => testModel,
      isConfigured: () => true,
      classifyError: classifyApiError,
      streamMessage: () => {
        round += 1
        if (round === 1) {
          return round1.stream()
        }
        if (round === 2) {
          return round2.stream()
        }
        return round3.stream()
      },
    }

    const cap: ToolCapability = {
      id: 'subagents',
      declareTools: () => [
        {
          name: 'subagent',
          description: 'spawn',
          input_schema: { type: 'object', properties: {} },
        },
        {
          name: 'wait',
          description: 'wait',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      instructions: () => null,
      handles: (name) => name === 'subagent' || name === 'wait',
      effectOf: (name) => (name === 'subagent' ? 'spawn' : 'session'),
      run: async (call, ctx) => {
        if (call.name === 'subagent') {
          const input = call.input as { title?: string; summary?: string }
          tracksState.push({
            id: call.id,
            callId: call.id,
            label: input.title ?? call.id,
            detail: input.summary ?? null,
            status: 'running',
          })
          ctx.writeReplyState({ tracks: tracksState.map((t) => ({ ...t })) })
          return { content: 'spawned', status: 'ok' }
        }
        if (call.name === 'wait') {
          hooks.publishTracks = () =>
            ctx.writeReplyState({ tracks: tracksState.map((t) => ({ ...t })) })
          hooks.publishTracks()
          await waitGate.promise
          hooks.publishTracks()
          return { content: 'done', status: 'ok' }
        }
        return { content: 'unknown', status: 'error' }
      },
      presenter: {
        summarize: (call, result, { streaming, capabilityState }) => {
          const state = capabilityState as { tracks?: LiveTrack[] } | undefined
          const tracks = state?.tracks
          const liveTrackVerb = (count: number) =>
            count === 1 ? 'Running 1 subagent' : `Running ${count} subagents`
          if (call.name === 'wait') {
            return {
              lane: 'subagents',
              liveVerb: 'Running subagents',
              liveTrackVerb,
              hiddenInTimeline: true,
              stillRunning: (!result || result.status === 'running') && streaming,
              liveTracks: tracks,
            }
          }
          const track = tracks?.find((t) => t.callId === call.id)
          const running = track
            ? track.status === 'running'
            : !result || result.status === 'running'
          return {
            lane: 'subagents',
            liveVerb: 'Running subagents',
            liveTrackVerb,
            stillRunning: running && streaming,
            liveTracks: tracks,
          }
        },
      },
    }

    const slice = createTestSlice({
      provider,
      tools: createToolRegistry([cap]),
      autoTitle: false,
    })
    await slice.commands.init()
    slice.commands.setDraft(null, 'Test fork mode')
    const sent = slice.commands.send(null)
    assert.equal(sent, true)

    const renderHtml = () =>
      renderToStaticMarkup(createElement(slice.ChatMain, { siderMode: 'absent' }))

    // 1. Stream first subagent call with summary, then begin second call before its summary closes.
    round1.push(messageStart('m1'))
    round1.push({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'c1', name: 'subagent', input: {} },
    })
    round1.push({
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"title":"Fork recall","summary":"Starting fork recall subagent."}',
      },
    })
    round1.push({ type: 'content_block_stop', index: 0 })
    round1.push({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'c2', name: 'subagent', input: {} },
    })
    round1.push({
      type: 'content_block_delta',
      index: 1,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"title":"Clean control","summary":"Start',
      },
    })
    await flush()

    const htmlMidBatch = renderHtml()
    assert.match(htmlMidBatch, /Running subagents/)
    assert.match(
      htmlMidBatch,
      /Starting fork recall subagent\./,
      'must carry forward active batch detail instead of dropping to empty between streaming calls'
    )

    // Finish second + third subagent calls + wait call so all 3 tracks run concurrently.
    round1.push({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: 'ing clean control."}' },
    })
    round1.push({ type: 'content_block_stop', index: 1 })
    round1.push({
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'c3', name: 'subagent', input: {} },
    })
    round1.push({
      type: 'content_block_delta',
      index: 2,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"title":"Fork critique","summary":"Starting fork critique subagent."}',
      },
    })
    round1.push({ type: 'content_block_stop', index: 2 })
    round1.push({
      type: 'content_block_start',
      index: 3,
      content_block: { type: 'tool_use', id: 'w1', name: 'wait', input: {} },
    })
    round1.push({ type: 'content_block_stop', index: 3 })
    for (const ev of messageEnd('tool_use')) {
      round1.push(ev)
    }
    round1.end()
    await flush()

    const htmlAllRunning = renderHtml()
    assert.match(htmlAllRunning, /Running 3 subagents/)
    assert.ok(
      htmlAllRunning.indexOf('Fork recall') < htmlAllRunning.indexOf('Clean control') &&
        htmlAllRunning.indexOf('Clean control') < htmlAllRunning.indexOf('Fork critique')
    )

    // 2. Finish middle track ("Clean control") then 3rd track ("Fork critique"): order stays stable in place.
    tracksState[1] = { ...tracksState[1], status: 'finished' }
    hooks.publishTracks?.()
    await flush()

    const htmlTwoRunning = renderHtml()
    assert.match(htmlTwoRunning, /Running 2 subagents/)
    assert.ok(
      htmlTwoRunning.indexOf('Fork recall') < htmlTwoRunning.indexOf('Clean control') &&
        htmlTwoRunning.indexOf('Clean control') < htmlTwoRunning.indexOf('Fork critique'),
      'finishing middle track must keep original creation order instead of jumping to bottom'
    )

    tracksState[2] = { ...tracksState[2], status: 'finished' }
    hooks.publishTracks?.()
    await flush()

    const htmlOneRunning = renderHtml()
    assert.match(htmlOneRunning, /Running 1 subagent/)
    assert.ok(
      htmlOneRunning.indexOf('Fork recall') < htmlOneRunning.indexOf('Clean control') &&
        htmlOneRunning.indexOf('Clean control') < htmlOneRunning.indexOf('Fork critique'),
      'finishing third track must preserve creation order'
    )

    tracksState[0] = { ...tracksState[0], status: 'finished' }
    waitGate.resolve()
    await flush()

    // 3. Round 2 enters Thinking: must NOT resurrect "Starting fork critique subagent."
    round2.push(messageStart('m2'))
    round2.push({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    })
    round2.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Synthesizing...' },
    })
    await flush()

    const htmlThinking = renderHtml()
    assert.match(htmlThinking, /Thinking/)
    assert.doesNotMatch(
      htmlThinking,
      /Starting fork critique subagent\./,
      'must not resurrect completed tool launch subtitle while Thinking'
    )

    // 4. Streaming an unknown tool call ("boundaries") must NOT leak raw tool name as headline.
    round2.push({ type: 'content_block_stop', index: 0 })
    round2.push({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'u1', name: 'boundaries', input: {} },
    })
    await flush()

    const htmlUnknownTool = renderHtml()
    assert.doesNotMatch(
      htmlUnknownTool,
      />boundaries</,
      'must never leak raw unknown tool name into the live activity headline'
    )
    assert.match(htmlUnknownTool, /Working…/)

    // Cleanly finish the turn.
    round2.push({ type: 'content_block_stop', index: 1 })
    for (const ev of messageEnd('tool_use')) {
      round2.push(ev)
    }
    round2.end()
    round3.push(messageStart('m3'))
    round3.push({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })
    round3.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Done.' },
    })
    round3.push({ type: 'content_block_stop', index: 0 })
    for (const ev of messageEnd('end_turn')) {
      round3.push(ev)
    }
    round3.end()

    await slice.commands.whenIdle()
    slice.dispose()
  })
})
