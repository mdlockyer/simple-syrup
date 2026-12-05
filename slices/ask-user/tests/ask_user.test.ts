import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ToolRunContext } from '@simple-syrup/lib-tools'
import type { SessionDeleted, SessionHistoryReplaced } from '@simple-syrup/spine/facts/session'
import { EventLog } from '@simple-syrup/spine/runtime'
import { createAskUserSlice, type AskActionMeta } from '@simple-syrup/slice-ask-user'

const makeCtx = (sessionId: string, signal = new AbortController().signal): ToolRunContext => ({
  sessionId,
  replyId: 'r1',
  signal,
  caller: { kind: 'reply' },
  citedUrls: new Map(),
  isActive: () => true,
  onProgress: () => undefined,
  readReplyState: () => undefined,
  writeReplyState: () => undefined,
})

const sampleQuestion = {
  questions: [
    {
      id: 'theme',
      header: 'Theme',
      question: 'Which theme do you prefer?',
      options: [{ label: 'Dark', recommended: true }, { label: 'Light' }],
    },
  ],
}

describe('slice-ask-user: input validation & caps through capability.run (SPEC 1)', () => {
  it('rejects invalid input, disambiguates duplicate IDs, and caps >4 questions / >4 options', async () => {
    const slice = createAskUserSlice({ log: new EventLog() })
    const toolName = slice.toolName
    assert.deepEqual(
      slice.capability
        .declareTools({ questionText: '', enabledCapabilities: {}, declaredToolsSoFar: [] })
        .map((t) => t.name),
      [toolName]
    )

    assert.equal(
      (await slice.capability.run({ id: 'c0', name: toolName, input: null }, makeCtx('s1'))).status,
      'error'
    )
    assert.equal(
      (
        await slice.capability.run(
          { id: 'c1', name: toolName, input: { questions: [] } },
          makeCtx('s1')
        )
      ).status,
      'error'
    )

    // Duplicate IDs + 5 questions (capped to 4) + 6 options (capped to 4)
    const pending = slice.capability.run(
      {
        id: 'c2',
        name: toolName,
        input: {
          questions: [
            {
              id: 'q',
              header: 'One',
              question: 'First?',
              options: [
                { label: 'O1' },
                { label: 'O2' },
                { label: 'O3' },
                { label: 'O4' },
                { label: 'O5-dropped' },
                { label: 'O6-dropped' },
              ],
            },
            { id: 'q', header: 'Two', question: 'Second?' },
            { id: 'q3', header: 'Three', question: 'Third?' },
            { id: 'q4', header: 'Four', question: 'Fourth?' },
            { id: 'q5', header: 'Five', question: 'Fifth dropped?' },
          ],
        },
      },
      makeCtx('s1')
    )
    assert.equal(slice.submit('s1', { q: 'O1', q_2: 'B', q3: 'C', q4: 'D', q5: 'E' }), true)
    const result = await pending
    assert.equal(result.status, 'ok')
    assert.deepEqual(JSON.parse(result.content), {
      status: 'answered',
      answers: { q: 'O1', q_2: 'B', q3: 'C', q4: 'D' },
    })
    const payload = result.payload as AskActionMeta | undefined
    assert.equal(payload?.items.length, 4, 'extra questions beyond 4 are ignored')
    slice.dispose()
  })
})

describe('slice-ask-user: interactive lifecycle, dispose, & isolation (SPEC 2-4)', () => {
  it('handles submit, skip content, abort, SessionDeleted, SessionHistoryReplaced, archive serialization, and dispose', async () => {
    const log = new EventLog()
    const slice = createAskUserSlice({ log })
    const toolName = slice.toolName

    // Submit path
    const p1 = slice.capability.run(
      { id: 'c1', name: toolName, input: sampleQuestion },
      makeCtx('s1')
    )
    assert.equal(slice.submit('s1', { theme: 'Dark' }), true)
    assert.equal(slice.submit('s1', { theme: 'Dark' }), false, 'already settled')
    const r1 = await p1
    assert.equal(r1.status, 'ok')
    const payload1 = r1.payload as AskActionMeta | undefined
    assert.equal(payload1?.status, 'answered')
    assert.equal(payload1?.items[0]?.answer, 'Dark')
    assert.equal(r1.frontStageNote?.status, 'done')
    assert.equal(r1.frontStageNote?.items[0]?.value, 'Dark')
    assert.deepEqual(JSON.parse(r1.content), { status: 'answered', answers: { theme: 'Dark' } })

    // Skip path
    const p2 = slice.capability.run(
      { id: 'c2', name: toolName, input: sampleQuestion },
      makeCtx('s1')
    )
    assert.equal(slice.skip('s1'), true)
    const r2 = await p2
    assert.equal(r2.status, 'ok')
    const payload2 = r2.payload as AskActionMeta | undefined
    assert.equal(payload2?.status, 'skipped')
    assert.equal(r2.frontStageNote?.status, 'skipped')
    const parsedSkip = JSON.parse(r2.content) as { status: string; note?: string }
    assert.equal(parsedSkip.status, 'skipped')
    assert.ok(typeof parsedSkip.note === 'string' && parsedSkip.note.length > 0)

    // Abort path
    const ac = new AbortController()
    const p3 = slice.capability.run(
      { id: 'c3', name: toolName, input: sampleQuestion },
      makeCtx('s1', ac.signal)
    )
    ac.abort()
    assert.equal((await p3).status, 'aborted')

    // SessionDeleted aborts only that session's prompt
    const pS1 = slice.capability.run(
      { id: 'c4', name: toolName, input: sampleQuestion },
      makeCtx('s1')
    )
    const pS2 = slice.capability.run(
      { id: 'c5', name: toolName, input: sampleQuestion },
      makeCtx('s2')
    )
    log.publish<SessionDeleted>({ type: 'SessionDeleted', sessionId: 's1' })
    assert.equal((await pS1).status, 'aborted')
    assert.equal(slice.submit('s2', { theme: 'Light' }), true)
    assert.equal((await pS2).status, 'ok')

    // SessionHistoryReplaced aborts remaining prompts
    const pS3 = slice.capability.run(
      { id: 'c6', name: toolName, input: sampleQuestion },
      makeCtx('s3')
    )
    log.publish<SessionHistoryReplaced>({ type: 'SessionHistoryReplaced' })
    assert.equal((await pS3).status, 'aborted')

    // Archive serialization via capability
    const archived = slice.capability.serializeForArchive?.(
      { id: 'c1', name: toolName, input: sampleQuestion },
      { tool_use_id: 'c1', content: r1.content, status: 'ok', payload: r1.payload }
    )
    assert.ok(
      archived && archived[0]?.type === 'MARKDOWN' && archived[0].content.includes('Theme: Dark')
    )

    // dispose() aborts any pending prompts
    const pDispose = slice.capability.run(
      { id: 'c7', name: toolName, input: sampleQuestion },
      makeCtx('s4')
    )
    slice.dispose()
    assert.equal((await pDispose).status, 'aborted')
  })

  it('keeps two instances completely isolated', async () => {
    const a = createAskUserSlice({ log: new EventLog() })
    const b = createAskUserSlice({ log: new EventLog() })

    const pendingA = a.capability.run(
      { id: 'c1', name: a.toolName, input: sampleQuestion },
      makeCtx('same-id')
    )
    assert.equal(b.submit('same-id', { theme: 'Dark' }), false)
    assert.equal(a.submit('same-id', { theme: 'Light' }), true)
    const payload = (await pendingA).payload as AskActionMeta | undefined
    assert.equal(payload?.items[0]?.answer, 'Light')

    a.dispose()
    b.dispose()
  })
})
