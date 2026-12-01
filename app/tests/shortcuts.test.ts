import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyApiError,
  DEEPSEEK_MODELS,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
} from '@deepseek-chat/lib-agent'
import { matchAppShortcut, type ShortcutKeyEvent } from '../shortcuts.js'
import { createTestRuntime } from './testRuntime.js'

const keyEvent = (overrides: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent => ({
  key: '',
  code: '',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  defaultPrevented: false,
  isComposing: false,
  ...overrides,
})

describe('app shortcuts (matchAppShortcut)', () => {
  it('yields to native macOS menu accelerators on desktop macOS so actions never double-fire', () => {
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'k', metaKey: true }), {
        platform: 'desktop',
        isMac: true,
      }),
      null
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'f', metaKey: true }), {
        platform: 'desktop',
        isMac: true,
      }),
      null
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'n', metaKey: true }), {
        platform: 'desktop',
        isMac: true,
      }),
      null
    )
  })

  it('matches web macOS and non-Mac daily-driver shortcuts cleanly', () => {
    const webMac = { platform: 'web' as const, isMac: true }
    const winDesktop = { platform: 'desktop' as const, isMac: false }

    assert.equal(matchAppShortcut(keyEvent({ key: 'n', metaKey: true }), webMac), 'new-chat')
    assert.equal(matchAppShortcut(keyEvent({ key: 'k', metaKey: true }), webMac), 'search-chats')
    assert.equal(matchAppShortcut(keyEvent({ key: 'f', metaKey: true }), webMac), 'find-in-chat')
    assert.equal(matchAppShortcut(keyEvent({ key: 'g', metaKey: true }), webMac), 'find-next')
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'G', metaKey: true, shiftKey: true }), webMac),
      'find-previous'
    )
    assert.equal(matchAppShortcut(keyEvent({ key: '\\', metaKey: true }), webMac), 'toggle-sidebar')
    assert.equal(matchAppShortcut(keyEvent({ key: '.', metaKey: true }), webMac), 'stop-reply')
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'c', metaKey: true, shiftKey: true }), webMac),
      'copy-last-response'
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'e', metaKey: true, shiftKey: true }), webMac),
      'export-markdown'
    )
    assert.equal(matchAppShortcut(keyEvent({ key: ',', metaKey: true }), webMac), 'open-settings')
    assert.equal(
      matchAppShortcut(keyEvent({ key: '¡', code: 'Digit1', metaKey: true, altKey: true }), webMac),
      'toggle-activity'
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: '™', code: 'Digit2', metaKey: true, altKey: true }), webMac),
      'toggle-files'
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: '£', code: 'Digit3', metaKey: true, altKey: true }), webMac),
      'toggle-browser'
    )

    // Non-Mac uses Ctrl instead of Cmd
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'k', ctrlKey: true }), winDesktop),
      'search-chats'
    )
    assert.equal(matchAppShortcut(keyEvent({ key: 'k', metaKey: true }), winDesktop), null)
  })

  it('never hijacks browser/editing/dialog shortcuts, IME composition, or prevented events', () => {
    const webMac = { platform: 'web' as const, isMac: true }
    for (const key of ['b', 'i', 'l', 'u', 'c', 'v', 'x', 'a', 'z']) {
      assert.equal(
        matchAppShortcut(keyEvent({ key, metaKey: true }), webMac),
        null,
        `Cmd+${key} must not be hijacked`
      )
    }
    assert.equal(matchAppShortcut(keyEvent({ key: 'Escape' }), webMac), null)
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'k', metaKey: true, isComposing: true }), webMac),
      null
    )
    assert.equal(
      matchAppShortcut(keyEvent({ key: 'k', metaKey: true, defaultPrevented: true }), webMac),
      null
    )
  })
})

describe('app runtime wiring: custom instructions flow to lead replies only', () => {
  it('propagates preferences custom instructions into conversations without leaking into subagents', async () => {
    const seenRequests: CreateMessageRequest[] = []
    let callNum = 0
    const defaultSpec = DEEPSEEK_MODELS[0]
    assert.ok(defaultSpec)
    const provider: ModelProvider = {
      id: 'mock-provider',
      label: 'Mock',
      defaultModel: 'deepseek-flash',
      models: DEEPSEEK_MODELS,
      isConfigured: () => true,
      modelSpec: () => defaultSpec,
      classifyError: classifyApiError,
      streamMessage: async function* (request): AsyncGenerator<MessageStreamEvent> {
        seenRequests.push(request)
        callNum += 1
        yield {
          type: 'message_start',
          message: { id: `m-${callNum}`, model: request.model },
        }
        if (callNum === 1) {
          yield {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'call-sub-1', name: 'subagent', input: {} },
          }
          yield {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                summary: 'Check facts in a subagent.',
                title: 'Fact check',
                task: 'Reply with OK.',
                profile: 'general',
              }),
            },
          }
          yield { type: 'content_block_stop', index: 0 }
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
          }
          yield { type: 'message_stop' }
          return
        }
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Done.' },
        }
        yield { type: 'content_block_stop', index: 0 }
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
        }
        yield { type: 'message_stop' }
      },
    }

    const runtime = createTestRuntime({
      provider,
      autoTitle: false,
      enabledSlices: {
        preferences: true,
        subagents: true,
        webResearch: false,
        deepResearch: false,
        python: false,
        workspaceFiles: false,
        browser: false,
        askUser: false,
        voice: false,
        historyBackup: false,
      },
    })
    await runtime.hydrate()
    assert.ok(runtime.slices.preferences)
    assert.ok(runtime.slices.subagents)
    runtime.slices.preferences.setCustomInstructions('UNIQUE_USER_STYLE_DIRECTIVE')
    runtime.slices.subagents.setEnabled(true)

    runtime.slices.conversations.commands.setDraft(null, 'Delegate a quick check')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    assert.ok(seenRequests.length >= 2)
    // First request is lead model: MUST carry custom instructions
    assert.match(seenRequests[0]?.system ?? '', /UNIQUE_USER_STYLE_DIRECTIVE/)
    // Child subagent request MUST NOT receive personal custom instructions
    const subagentRequest = seenRequests.find(
      (req) => !req.system.includes('UNIQUE_USER_STYLE_DIRECTIVE')
    )
    assert.ok(
      subagentRequest,
      'child subagent must keep its own prompt without lead custom instructions'
    )

    // Pausing custom instructions omits them from lead requests without deleting stored text
    runtime.slices.preferences.setCustomInstructionsEnabled(false)
    assert.equal(runtime.slices.preferences.getCustomInstructions(), 'UNIQUE_USER_STYLE_DIRECTIVE')
    const countBeforePausedTurn = seenRequests.length
    const activeSessionId = runtime.slices.conversations.getState().activeId
    assert.ok(activeSessionId)
    runtime.slices.conversations.commands.setDraft(activeSessionId, 'Paused check')
    assert.equal(runtime.slices.conversations.commands.send(activeSessionId), true)
    await runtime.slices.conversations.commands.whenIdle()
    assert.ok(seenRequests.length > countBeforePausedTurn)
    assert.doesNotMatch(
      seenRequests[countBeforePausedTurn]?.system ?? '',
      /UNIQUE_USER_STYLE_DIRECTIVE/
    )

    runtime.dispose()
  })
})
