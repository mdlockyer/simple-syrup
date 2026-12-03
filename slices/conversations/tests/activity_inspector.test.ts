import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PanelLayout, PanelSlot } from '@deepseek-chat/spine/ports'
import { EventLog } from '@deepseek-chat/spine/runtime'
import type { AssistantMessage, Session } from '@deepseek-chat/slice-conversations'
import { createTestSlice } from './harness.js'

const fakePanel = (initialSessionId: string | null = 's1') => {
  const shown = new Map<string, 'activity' | 'other'>()
  let layout: PanelLayout = {
    activeSessionId: initialSessionId,
    animating: false,
    resizing: false,
    overlayLocked: false,
    width: 400,
  }
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const slot: PanelSlot = {
    useStageSize: () => null,
    setStageSize: () => undefined,
    setResizing: () => undefined,
    isResizing: () => false,
    isOpen: (sid) => sid !== null && shown.get(sid) === 'activity',
    open: (sid) => {
      shown.set(sid, 'activity')
      emit()
    },
    close: (sid) => {
      if (shown.get(sid) === 'activity') {
        shown.delete(sid)
        emit()
      }
    },
    setAnimating: () => undefined,
    getLayout: () => layout,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    useLayout: (select) => select(layout),
  }
  return {
    slot,
    displace: (sid: string) => {
      shown.set(sid, 'other')
      emit()
    },
    setActive: (sid: string | null) => {
      layout = { ...layout, activeSessionId: sid }
      emit()
    },
  }
}

const makeSession = (
  id: string,
  turns: readonly {
    readonly userId: string
    readonly prompt: string
    readonly assistantId: string
    readonly blocks: AssistantMessage['blocks']
  }[]
): Session => {
  const messages: Session['messages'] = []
  let prevId: string | null = null
  for (const turn of turns) {
    const userMsg = {
      id: turn.userId,
      parentId: prevId,
      selectedChildId: turn.assistantId,
      role: 'user' as const,
      content: turn.prompt,
      files: [],
      createdAt: 1000,
    }
    const prev = messages.at(-1)
    if (prev) {
      prev.selectedChildId = userMsg.id
    }
    messages.push(userMsg)
    messages.push({
      id: turn.assistantId,
      parentId: turn.userId,
      role: 'assistant',
      createdAt: 2000,
      model: null,
      status: 'done',
      blocks: turn.blocks,
    })
    prevId = turn.assistantId
  }
  return {
    id,
    title: `Chat ${id}`,
    createdAt: 1000,
    updatedAt: 2000,
    rootMessageId: messages[0]?.id ?? null,
    messages,
  }
}

const waitForMessages = async (
  slice: ReturnType<typeof createTestSlice>,
  sessionId: string
): Promise<void> => {
  for (let i = 0; i < 50 && slice.getChatMessages(sessionId).length === 0; i += 1) {
    await Promise.resolve()
  }
  assert.ok(slice.getChatMessages(sessionId).length > 0, `session ${sessionId} did not load`)
}

describe('conversations: activity inspector panel lifecycle & PanelSlot ownership', () => {
  it('resolves active target in follow_reading and pinned modes, reads PanelSlot on displacement, and cleans up on session lifecycle', async () => {
    const log = new EventLog()
    const panel = fakePanel('s1')
    const slice = createTestSlice({ log, activityPanel: panel.slot })
    assert.ok(slice.activity)

    await slice.commands.init()
    await slice.replaceSessions(async () => ({
      sessions: [
        makeSession('s1', [
          {
            userId: 'u1',
            prompt: 'Latest prompt',
            assistantId: 'm-latest',
            blocks: [{ type: 'thinking', thinking: 'Plan', startedAt: 0, endedAt: 2000 }],
          },
        ]),
        makeSession('s2', [
          {
            userId: 'u2',
            prompt: 'Second chat prompt',
            assistantId: 'm2',
            blocks: [{ type: 'text', text: 'Answer' }],
          },
        ]),
      ],
      blobs: [],
    }))
    slice.commands.selectSession('s1')
    await waitForMessages(slice, 's1')

    // Header toggle opens following the reader (latest turn before any scroll position is reported).
    slice.activity.togglePanel('s1')
    assert.equal(panel.slot.isOpen('s1'), true)
    assert.deepEqual(slice.activity.getSelection(), {
      kind: 'follow_reading',
      sessionId: 's1',
      tab: 'activity',
    })
    assert.deepEqual(slice.activity.getTarget(), {
      sessionId: 's1',
      messageId: 'm-latest',
      tab: 'activity',
    })

    // Closing clears selection and active target.
    slice.activity.togglePanel('s1')
    assert.equal(panel.slot.isOpen('s1'), false)
    assert.equal(slice.activity.getSelection(), null)
    assert.equal(slice.activity.getTarget(), null)

    // Explicit inspection pins a specific turn and tab.
    slice.activity.inspectTurn('s1', 'm-latest', 'activity')
    assert.deepEqual(slice.activity.getTarget(), {
      sessionId: 's1',
      messageId: 'm-latest',
      tab: 'activity',
    })
    assert.equal(panel.slot.isOpen('s1'), true)

    // Displace with another right panel -> getTarget reports null, and toggling back on resumes.
    panel.displace('s1')
    assert.equal(slice.activity.getTarget(), null)
    slice.activity.togglePanel('s1')
    assert.deepEqual(slice.activity.getTarget(), {
      sessionId: 's1',
      messageId: 'm-latest',
      tab: 'activity',
    })
    assert.equal(panel.slot.isOpen('s1'), true)

    // Same pinned untargeted request again toggles closed.
    slice.activity.inspectTurn('s1', 'm-latest', 'activity')
    assert.equal(slice.activity.getTarget(), null)
    assert.equal(panel.slot.isOpen('s1'), false)

    // Deleting the session clears selection.
    slice.activity.inspectTurn('s1', 'm-latest', 'sources')
    await slice.commands.removeSession('s1')
    assert.equal(slice.activity.getTarget(), null)
    assert.equal(slice.activity.getSelection(), null)

    // Switching to new chat clears selection.
    panel.setActive('s2')
    slice.commands.selectSession('s2')
    await waitForMessages(slice, 's2')
    slice.activity.inspectTurn('s2', 'm2', 'activity')
    assert.equal(slice.activity.getTarget()?.sessionId, 's2')
    slice.commands.newChat()
    assert.equal(slice.activity.getTarget(), null)

    // History replacement clears selection.
    slice.activity.inspectTurn('s2', 'm2', 'activity')
    await slice.replaceSessions(async () => ({ sessions: [], blobs: [] }))
    assert.equal(slice.activity.getSelection(), null)

    slice.dispose()
  })

  it('keeps panel open and monotonically bumps focusNonce on callId-targeted inspection, clearing focus on resume', () => {
    const log = new EventLog()
    const panel = fakePanel('s1')
    const slice = createTestSlice({ log, activityPanel: panel.slot })
    assert.ok(slice.activity)

    slice.activity.inspectTurn('s1', 'm1', 'activity', 'c1')
    assert.equal(panel.slot.isOpen('s1'), true)
    const first = slice.activity.getSelection()
    assert.equal(first?.kind, 'pinned')
    assert.equal(first?.focusedCallId, 'c1')
    const nonce1 = first?.focusNonce ?? 0
    assert.ok(nonce1 > 0)

    // Repeat click on the same callId stays open and increases focusNonce.
    slice.activity.inspectTurn('s1', 'm1', 'activity', 'c1')
    assert.equal(panel.slot.isOpen('s1'), true)
    const second = slice.activity.getSelection()
    assert.equal(second?.kind, 'pinned')
    assert.equal(second?.focusedCallId, 'c1')
    const nonce2 = second?.focusNonce ?? 0
    assert.ok(nonce2 > nonce1)

    // Clicking another row updates focusedCallId, increases focusNonce, and keeps panel open.
    slice.activity.inspectTurn('s1', 'm1', 'activity', 'c2')
    assert.equal(panel.slot.isOpen('s1'), true)
    const third = slice.activity.getSelection()
    assert.equal(third?.kind, 'pinned')
    assert.equal(third?.focusedCallId, 'c2')
    assert.ok((third?.focusNonce ?? 0) > nonce2)

    // Displacing and resuming via togglePanel strips stale focusedCallId.
    panel.displace('s1')
    slice.activity.togglePanel('s1')
    assert.deepEqual(slice.activity.getSelection(), {
      kind: 'pinned',
      sessionId: 's1',
      messageId: 'm1',
      tab: 'activity',
    })

    // Untargeted request for the same pinned turn toggles closed.
    slice.activity.inspectTurn('s1', 'm1', 'activity')
    assert.equal(panel.slot.isOpen('s1'), false)
    assert.equal(slice.activity.getSelection(), null)

    slice.dispose()
  })

  it('follows reader scroll, pins on explicit turn selection, ignores reveal position updates, and unpins when reader moves', async () => {
    const log = new EventLog()
    const panel = fakePanel('s1')
    const slice = createTestSlice({ log, activityPanel: panel.slot })
    assert.ok(slice.activity)

    // Empty chat has no active target even when toggled open.
    slice.activity.togglePanel('s1')
    assert.equal(slice.activity.getTarget(), null)
    slice.activity.close()

    await slice.commands.init()
    await slice.replaceSessions(async () => ({
      sessions: [
        makeSession('s1', [
          {
            userId: 'u1',
            prompt: 'First question',
            assistantId: 'm1',
            blocks: [{ type: 'thinking', thinking: 'Alpha thought', startedAt: 0, endedAt: 2000 }],
          },
          {
            userId: 'u2',
            prompt: 'Second question',
            assistantId: 'm2',
            blocks: [{ type: 'thinking', thinking: 'Beta thought', startedAt: 0, endedAt: 5000 }],
          },
        ]),
      ],
      blobs: [],
    }))
    slice.commands.selectSession('s1')
    await waitForMessages(slice, 's1')

    slice.activity.togglePanel('s1')
    assert.deepEqual(slice.activity.getSelection(), {
      kind: 'follow_reading',
      sessionId: 's1',
      tab: 'activity',
    })
    assert.equal(slice.activity.getTarget()?.messageId, 'm2')

    // Reader scrolls transcript back to turn 1 -> panel follows.
    slice.activity.setReadingPosition('s1', 'm1', 'reader')
    assert.equal(slice.activity.getTarget()?.messageId, 'm1')

    // Picking turn 2 in panel pins it and asks transcript to reveal it.
    slice.activity.selectTurn('s1', 'm2')
    assert.equal(slice.activity.getRevealRequest()?.sessionId, 's1')
    assert.equal(slice.activity.getRevealRequest()?.messageId, 'm2')
    assert.equal(slice.activity.getSelection()?.kind, 'pinned')

    // Reveal-caused position changes never release the pin.
    slice.activity.setReadingPosition('s1', 'm2', 'reveal')
    assert.equal(slice.activity.getSelection()?.kind, 'pinned')
    slice.activity.setReadingPosition('s1', 'm1', 'reveal')
    assert.equal(slice.activity.getTarget()?.messageId, 'm2')

    // Reader scrolling to another turn releases the pin back to follow_reading.
    slice.activity.setReadingPosition('s1', 'm1', 'reader')
    assert.deepEqual(slice.activity.getSelection(), {
      kind: 'follow_reading',
      sessionId: 's1',
      tab: 'activity',
    })
    assert.equal(slice.activity.getTarget()?.messageId, 'm1')

    // Inspecting the turn already on show toggles closed even while following.
    slice.activity.inspectTurn('s1', 'm1', 'activity')
    assert.equal(panel.slot.isOpen('s1'), false)

    slice.dispose()
  })

  it('renders only the active turn, shows turn bar only for multi-turn chats, groups consecutive settled steps, and keeps errors promoted', async () => {
    const log = new EventLog()
    const panel = fakePanel('s1')
    const slice = createTestSlice({ log, activityPanel: panel.slot })
    assert.ok(slice.activity)

    const renderPanel = () => renderToStaticMarkup(createElement(slice.ActivityPanel))

    await slice.commands.init()
    await slice.replaceSessions(async () => ({
      sessions: [
        makeSession('s1', [
          {
            userId: 'u1',
            prompt: 'Turn one prompt',
            assistantId: 'm1',
            blocks: [
              {
                type: 'tool_use',
                id: 't1-c1',
                name: 'read_file',
                input: { summary: 'Read turn-one secret' },
              },
              {
                type: 'tool_result',
                tool_use_id: 't1-c1',
                status: 'ok',
                content: 'ok',
              },
            ],
          },
          {
            userId: 'u2',
            prompt: 'Turn two prompt',
            assistantId: 'm2',
            blocks: [
              {
                type: 'tool_use',
                id: 'c1',
                name: 'web_search',
                input: { summary: 'Search alpha' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'c1',
                status: 'ok',
                content: 'alpha',
              },
              {
                type: 'tool_use',
                id: 'c2',
                name: 'web_search',
                input: { summary: 'Search beta' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'c2',
                status: 'ok',
                content: 'beta',
              },
              {
                type: 'tool_use',
                id: 'c3',
                name: 'web_search',
                input: { summary: 'Search gamma' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'c3',
                status: 'error',
                content: 'timeout',
              },
              {
                type: 'tool_use',
                id: 'c4',
                name: 'web_search',
                input: { summary: 'Search delta' },
              },
              {
                type: 'tool_result',
                tool_use_id: 'c4',
                status: 'ok',
                content: 'delta',
              },
            ],
          },
        ]),
        makeSession('s2', [
          {
            userId: 'u-single',
            prompt: 'Only turn prompt',
            assistantId: 'm-single',
            blocks: [{ type: 'thinking', thinking: 'Solo thought', startedAt: 0, endedAt: 2000 }],
          },
        ]),
      ],
      blobs: [],
    }))

    // Multi-turn chat: renders turn 2 only, shows turn bar with 2 / 2, groups c1+c2, keeps c3 error & c4 standalone.
    slice.commands.selectSession('s1')
    await waitForMessages(slice, 's1')
    slice.activity.togglePanel('s1')
    const multiHtml = renderPanel()
    assert.ok(multiHtml.includes('Turn two prompt'), 'should show active turn prompt in turn bar')
    assert.ok(multiHtml.includes('2 / 2'), 'should show 2 / 2 turn counter')
    assert.equal(
      multiHtml.includes('Read turn-one secret'),
      false,
      'should not render inactive turn steps'
    )
    assert.ok(
      multiHtml.includes('2 steps'),
      'should group consecutive settled steps (c1 + c2) into a single summary row'
    )
    assert.equal(
      multiHtml.includes('Search alpha'),
      false,
      'grouped child step should be collapsed by default'
    )
    assert.ok(
      multiHtml.includes('Search gamma'),
      'failed step (c3) must break the group and stay promoted'
    )
    assert.ok(multiHtml.includes('Failed'), 'failed step should show Failed indicator')
    assert.ok(
      multiHtml.includes('Search delta'),
      'trailing singleton step (c4) should remain ungrouped'
    )
    assert.equal(
      multiHtml.includes('Sources'),
      false,
      'header should omit Sources tab when turn has no sources'
    )

    // Single-turn chat: omits turn context bar and counter.
    panel.setActive('s2')
    slice.commands.selectSession('s2')
    await waitForMessages(slice, 's2')
    slice.activity.togglePanel('s2')
    const singleHtml = renderPanel()
    assert.equal(
      singleHtml.includes('Only turn prompt'),
      false,
      'single-turn chat should omit turn context bar'
    )
    assert.equal(singleHtml.includes('1 / 1'), false, 'single-turn chat should omit turn counter')

    slice.dispose()
  })
})
