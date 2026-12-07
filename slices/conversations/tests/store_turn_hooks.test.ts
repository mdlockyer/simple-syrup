import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BrowserControlTakenOver } from '@simple-syrup/spine/facts/browser'
import type {
  ActiveSessionChanged,
  ReplyLifecycleChanged,
  SessionFilesChanged,
  ToolFileDelivered,
} from '@simple-syrup/spine/facts/session'
import { createStoreEnv, say } from './store_harness.js'

describe('conversations store: TurnLifecycleHooks and Spine facts', () => {
  it('runs onTurnEndWithoutToolCalls synthetic calls, persists capabilityState, and invokes onTurnSettled', async () => {
    const settledReasons: string[] = []
    let injectedOnce = false

    const env = createStoreEnv({
      toolNames: ['start_job', 'collect_job'],
      effects: { start_job: 'spawn', collect_job: 'session' },
      turnHooks: {
        onTurnEndWithoutToolCalls: ({ readReplyState }) => {
          const state = readReplyState() as { pending?: boolean } | undefined
          if (state?.pending && !injectedOnce) {
            injectedOnce = true
            return {
              syntheticCall: {
                id: 'synthetic-collect-1',
                name: 'collect_job',
                input: { wait: true },
              },
            }
          }
          return null
        },
        onTurnSettled: ({ reason, readReplyState, writeReplyState }) => {
          settledReasons.push(reason)
          const state = readReplyState() as { pending?: boolean } | undefined
          if (state?.pending) {
            writeReplyState({ pending: false, settledBy: reason })
          }
        },
        onReplyHydrated: (raw) => {
          const obj = raw as { pending?: boolean } | undefined
          return obj?.pending ? { pending: false, hydrated: true } : raw
        },
      },
    })

    await env.slice.commands.init()
    const lifecycles = env.facts<ReplyLifecycleChanged>('ReplyLifecycleChanged')
    const delivered = env.facts<ToolFileDelivered>('ToolFileDelivered')
    const sessionFiles = env.facts<SessionFilesChanged>('SessionFilesChanged')
    const activeSessions = env.facts<ActiveSessionChanged>('ActiveSessionChanged')

    let turnStep = 0
    env.respondWith(() => {
      turnStep += 1
      if (turnStep === 1) {
        return { calls: [{ name: 'start_job', input: {} }] }
      }
      if (turnStep === 2) {
        // Model stops without calling collect_job -> hook must inject it!
        return { text: 'Interim draft.' }
      }
      return { text: 'Final synthesized answer.' }
    })

    env.runToolsWith(async (call, ctx) => {
      if (call.name === 'start_job') {
        ctx.writeReplyState({ pending: true })
        return { content: 'job-started', status: 'ok' }
      }
      ctx.writeReplyState({ pending: false })
      return {
        content: 'job-collected',
        status: 'ok',
        files: [
          {
            id: 'blob-report',
            name: 'report.md',
            path: 'report.md',
            size: 128,
            mimeType: 'text/markdown',
            version: 1,
            producer: 'test-tools',
          },
        ],
      }
    })

    await say(env, null, 'Kick off background work')

    const sessionId = env.slice.getState().activeId
    assert.ok(sessionId)
    assert.equal(injectedOnce, true)
    assert.deepEqual(settledReasons, ['done'])
    assert.equal(
      env.requests.length,
      3,
      'round 0 spawn, round 1 premature end, round 2 after synthetic collect'
    )

    // Spine facts emitted properly:
    assert.ok(activeSessions.some((f) => f.sessionId === sessionId))
    assert.deepEqual(
      lifecycles.map((f) => f.phase),
      ['started', 'settled']
    )
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0]?.file.fileId, 'blob-report')
    assert.ok(
      sessionFiles.at(-1)?.files.some((f) => f.kind === 'delivered' && f.fileId === 'blob-report')
    )

    // Hydrating a persisted session with pending capabilityState invokes onReplyHydrated.
    await env.sessions.saveSession({
      id: 'hydrated-session',
      title: 'Hydrated',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'u-h',
      messages: [
        { id: 'u-h', role: 'user', content: 'hi', files: [], createdAt: 1, selectedChildId: 'a-h' },
        {
          id: 'a-h',
          role: 'assistant',
          parentId: 'u-h',
          createdAt: 2,
          model: 'deepseek-flash',
          prefix: false,
          status: 'streaming',
          blocks: [],
          capabilityState: { 'test-tools': { pending: true } },
        },
      ],
    })
    const hydratedStored = await env.sessions.loadSession('hydrated-session')
    assert.ok(hydratedStored)
    await env.slice.replaceSessions(async () => ({
      sessions: [hydratedStored],
      blobs: [],
    }))
    // Persisted session must already be settled right after replaceSessions, before first open.
    const persistedAfterImport = await env.sessions.loadSession('hydrated-session')
    const persistedReply = persistedAfterImport?.messages.at(-1)
    assert.equal(persistedReply?.role, 'assistant')
    if (persistedReply?.role === 'assistant') {
      assert.equal(persistedReply.status, 'stopped')
      assert.deepEqual(persistedReply.capabilityState?.['test-tools'], {
        pending: false,
        hydrated: true,
      })
    }
    env.slice.commands.selectSession('hydrated-session')
    for (let i = 0; i < 50 && env.slice.getChatMessages('hydrated-session').length === 0; i += 1) {
      await Promise.resolve()
    }
    const hydratedReply = env.slice.getChatMessages('hydrated-session').at(-1)
    assert.equal(hydratedReply?.role, 'assistant')
    if (hydratedReply?.role === 'assistant') {
      assert.equal(hydratedReply.status, 'stopped')
      assert.deepEqual(hydratedReply.capabilityState?.['test-tools'], {
        pending: false,
        hydrated: true,
      })
    }

    // Aborting a turn while capabilityState is still pending triggers onTurnSettled('user') and persists its write.
    let abortStep = 0
    env.respondWith(() => {
      abortStep += 1
      return abortStep === 1
        ? { calls: [{ name: 'start_job', input: {} }] }
        : { calls: [{ name: 'collect_job', input: {} }] }
    })
    env.runToolsWith(async (call, ctx) => {
      if (call.name === 'start_job') {
        ctx.writeReplyState({ pending: true })
        return { content: 'started', status: 'ok' }
      }
      env.slice.stopReply(ctx.sessionId)
      return { content: 'stopped', status: 'aborted' }
    })
    env.slice.commands.newChat()
    await say(env, null, 'Abort while pending')
    const abortedSid = env.slice.getState().activeId
    assert.ok(abortedSid)
    const abortedReply = env.slice.getChatMessages(abortedSid).at(-1)
    assert.equal(abortedReply?.role, 'assistant')
    if (abortedReply?.role === 'assistant') {
      assert.deepEqual(abortedReply.capabilityState?.['test-tools'], {
        pending: false,
        settledBy: 'user',
      })
    }
    env.slice.dispose()
  })

  it('aborts an active reply when BrowserControlTakenOver is published on EventLog', async () => {
    const env = createStoreEnv({
      toolNames: ['slow_tool'],
      effects: { slow_tool: 'session' },
    })
    await env.slice.commands.init()

    let toolAborted = false
    env.respondWith(() => ({ calls: [{ name: 'slow_tool', input: {} }] }))
    env.runToolsWith(
      (_call, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              toolAborted = true
              resolve({ content: 'aborted', status: 'aborted' })
            },
            { once: true }
          )
          // Publish BrowserControlTakenOver from outside conversations!
          env.log.publish<BrowserControlTakenOver>({
            type: 'BrowserControlTakenOver',
            sessionId: ctx.sessionId,
          })
        })
    )

    await say(env, null, 'Browse interactively')
    assert.equal(toolAborted, true)
    const activeId = env.slice.getState().activeId
    assert.ok(activeId)
    const last = env.slice.getChatMessages(activeId).at(-1)
    assert.equal(last?.role === 'assistant' ? last.status : null, 'stopped')
    env.slice.dispose()
  })

  it('snapshots balanced completed rounds for parallel forkMessages, strips lead thinking, and supplies declaredToolNames and settled enabledCapabilities', async () => {
    const settledEnabled: Array<Readonly<Record<string, boolean>> | undefined> = []
    const forkSnapshots: unknown[][] = []
    const seenDeclaredSets: string[][] = []

    const env = createStoreEnv({
      toolNames: ['read_item', 'fork_child'],
      effects: { read_item: 'read', fork_child: 'spawn' },
      turnHooks: {
        onTurnSettled: ({ enabledCapabilities }) => {
          settledEnabled.push(enabledCapabilities)
        },
      },
    })
    await env.slice.commands.init()

    let round = 0
    env.respondWith(() => {
      round += 1
      if (round === 1) {
        return {
          thinking: 'Lead private reasoning round 1',
          calls: [{ name: 'read_item', input: { id: 1 } }],
        }
      }
      if (round === 2) {
        return {
          thinking: 'Lead private reasoning round 2',
          preamble: 'Launching parallel branches now.',
          calls: [
            { name: 'read_item', input: { id: 2 } },
            { name: 'fork_child', input: { branch: 'A' } },
            { name: 'fork_child', input: { branch: 'B' } },
          ],
        }
      }
      return { text: 'Synthesized after forks.' }
    })

    env.runToolsWith(async (call, ctx) => {
      seenDeclaredSets.push([...(ctx.declaredToolNames ?? [])].sort())
      if (call.name === 'fork_child') {
        forkSnapshots.push([...(ctx.forkMessages?.() ?? [])])
        return { content: `started:${JSON.stringify(call.input)}`, status: 'ok' }
      }
      return { content: `read:${JSON.stringify(call.input)}`, status: 'ok' }
    })

    await say(env, null, 'Check fork safety')

    assert.equal(forkSnapshots.length, 2, 'both parallel fork_child calls snapshotted')
    assert.deepEqual(seenDeclaredSets[0], ['fork_child', 'read_item'])
    assert.equal(settledEnabled.length, 1)
    assert.ok(settledEnabled[0], 'onTurnSettled receives enabledCapabilities map')

    for (const messages of forkSnapshots) {
      // Every tool_use in the forked prefix must have a matching tool_result, and zero thinking
      // blocks may leak into the child fork.
      const toolUseIds = new Set<string>()
      const toolResultIds = new Set<string>()
      for (const msg of messages as Array<{ role: string; content: unknown }>) {
        if (!Array.isArray(msg.content)) {
          continue
        }
        for (const block of msg.content as Array<{
          type: string
          id?: string
          tool_use_id?: string
        }>) {
          assert.notEqual(block.type, 'thinking', 'lead thinking stripped from forkMessages')
          if (block.type === 'tool_use' && block.id) {
            toolUseIds.add(block.id)
          }
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolResultIds.add(block.tool_use_id)
          }
        }
      }
      assert.equal(toolUseIds.size, 1, 'only completed Round 1 tool_use is in the fork')
      assert.deepEqual(toolResultIds, toolUseIds, 'every tool_use in fork has its tool_result')
      const lastMsg = messages.at(-1) as { role?: string } | undefined
      assert.equal(lastMsg?.role, 'user', 'fork ends cleanly on a user message')
    }

    env.slice.dispose()
  })

  it('invokes onTurnSettled exactly once across user abort, >50 tool rounds, interrupted, and done, and preserves Round-0 continueReply in forkMessages', async () => {
    const settledEvents: string[] = []
    const forkSnapshots: unknown[][] = []
    const env = createStoreEnv({
      toolNames: ['step_tool', 'fork_child'],
      effects: { step_tool: 'read', fork_child: 'spawn' },
      turnHooks: {
        onTurnSettled: ({ reason }) => {
          settledEvents.push(reason)
        },
      },
    })
    await env.slice.commands.init()

    // 1. User abort invokes onTurnSettled('user') exactly once.
    env.respondWith(() => ({ calls: [{ name: 'step_tool', input: {} }] }))
    env.runToolsWith(async (_call, ctx) => {
      env.slice.stopReply(ctx.sessionId)
      return { content: 'aborted', status: 'aborted' }
    })
    await say(env, null, 'Abort once check')
    assert.deepEqual(settledEvents, ['user'])

    // 2. Replies can exceed 50 tool rounds without hitting a round cap and settle as 'done'.
    settledEvents.length = 0
    let deepRound = 0
    env.respondWith(() => {
      deepRound += 1
      return deepRound <= 55
        ? { calls: [{ name: 'step_tool', input: { step: deepRound } }] }
        : { text: 'Completed 55 rounds.' }
    })
    env.runToolsWith(async () => ({ content: 'ok', status: 'ok' }))
    env.slice.commands.newChat()
    await say(env, null, 'Unbounded tool rounds check')
    assert.equal(deepRound, 56)
    assert.deepEqual(settledEvents, ['done'])

    // 3. Provider interruption invokes onTurnSettled('interrupted') once.
    settledEvents.length = 0
    env.respondWith(() => ({ errorStatus: 500, errorMessage: 'boom' }))
    env.slice.commands.newChat()
    await say(env, null, 'Error check')
    assert.deepEqual(settledEvents, ['interrupted'])

    // 4. Round-0 fork during continueReply includes partial continued text + CONTINUE_PROMPT without thinking.
    settledEvents.length = 0
    env.slice.commands.newChat()
    env.respondWith(() => ({ text: 'Part 1 of the analysis.', stopReason: 'max_tokens' }))
    await say(env, null, 'Start long answer')
    const contSid = env.slice.getState().activeId
    assert.ok(contSid)
    const partialReply = env.slice.getChatMessages(contSid).at(-1)
    assert.equal(partialReply?.role, 'assistant')
    assert.ok(partialReply?.id)

    let contRound = 0
    env.respondWith(() => {
      contRound += 1
      if (contRound === 1) {
        return {
          thinking: 'Lead thinking on continue',
          calls: [{ name: 'fork_child', input: { task: 'Check continuation' } }],
        }
      }
      return { text: ' Part 2 completed.' }
    })
    env.runToolsWith(async (_call, ctx) => {
      forkSnapshots.push([...(ctx.forkMessages?.() ?? [])])
      return { content: 'forked', status: 'ok' }
    })

    env.slice.commands.continueReply(contSid, partialReply.id)
    await env.slice.commands.whenIdle()

    assert.deepEqual(settledEvents, ['done', 'done'])
    assert.equal(forkSnapshots.length, 1)
    const serializedFork = JSON.stringify(forkSnapshots[0])
    assert.match(serializedFork, /Part 1 of the analysis\./)
    assert.ok(!serializedFork.includes('Lead thinking on continue'))
    const lastForkMsg = forkSnapshots[0]?.at(-1) as { role?: string } | undefined
    assert.equal(lastForkMsg?.role, 'user')

    env.slice.dispose()
  })
})
