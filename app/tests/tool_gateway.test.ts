/**
 * Wiring tests for the composed `ToolRegistry` and `createAppRuntime`:
 * verifies tool declarations, summary prepending, effect classification, prompt hygiene (zero
 * em dashes across slices + composition notes), subagent profile invariants, ask_user flows,
 * and live `conversations` + `subagents` integration.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  classifyApiError,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
} from '@simple-syrup/lib-agent'
import { TOOL_SEARCH_CAPABILITY_ID, TOOL_SEARCH_TOOL_NAME } from '@simple-syrup/lib-tools'
import type { BrowserHost } from '@simple-syrup/slice-browser'
import type { McpHost } from '@simple-syrup/slice-mcp'
import { memoryStore } from '@simple-syrup/test-support'
import { COMPOSITION_PROMPT_NOTES } from '../runtime.js'
import { createTestRuntime as createAppRuntime, memoryProviderSecrets } from './testRuntime.js'

const savedGlobals = new Map<string, PropertyDescriptor | undefined>()

before(() => {
  for (const [key, value] of Object.entries({
    document: { visibilityState: 'hidden' },
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  })) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
})

after(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc)
    } else {
      Reflect.deleteProperty(globalThis, key)
    }
  }
  savedGlobals.clear()
})

const stubBrowserHost = (): BrowserHost => ({
  setOptions: async () => undefined,
  createTab: async () => undefined,
  closeTab: async () => undefined,
  setActiveTab: async () => undefined,
  setBounds: async () => undefined,
  setZoom: async () => 1,
  setVisible: async () => undefined,
  navigate: async (_id, url) => url,
  history: async () => undefined,
  getState: async () => ({
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
  }),
  evalJs: async () => '{}',
  takeSnapshot: async () => ({ dataUrl: 'data:image/png;base64,AA', width: 800, height: 600 }),
  clearData: async () => undefined,
  openDevtools: async () => undefined,
  onState: () => () => undefined,
  onNewTabRequested: () => () => undefined,
  onNavigationBlocked: () => () => undefined,
  onDownloadBlocked: () => () => undefined,
})

const assertSchemaNoEmDash = (node: unknown, path: string): void => {
  if (!node || typeof node !== 'object') {
    return
  }
  const obj = node as Record<string, unknown>
  if (typeof obj.description === 'string') {
    assert.ok(!obj.description.includes('—'), `${path}.description must not contain em dashes`)
  }
  if (obj.properties && typeof obj.properties === 'object') {
    for (const [key, val] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertSchemaNoEmDash(val, `${path}.properties.${key}`)
    }
  }
  if (obj.items) {
    assertSchemaNoEmDash(obj.items, `${path}.items`)
  }
}

describe('app wiring: composed ToolRegistry', () => {
  it('declares every capability tool with summary prepended and classifies effects accurately', () => {
    const runtime = createAppRuntime({
      store: memoryStore({ 'simple-syrup:search': 'true', 'simple-syrup:python': 'true' }),
    })
    const { tools } = runtime
    const declared = tools.declare({
      questionText: 'what is new?',
      enabledCapabilities: { 'web-research': true, python: true, browser: true },
    })
    const names = declared.map((tool) => tool.name)
    assert.equal(new Set(names).size, names.length, 'no tool is declared twice')
    assert.ok(names.includes('write_file'))
    assert.ok(names.includes('present_file'))
    assert.ok(names.includes('edit_file'))
    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('list_files'))
    assert.ok(names.includes('preview_screenshot'))
    assert.ok(names.includes('ask_user'))
    assert.ok(names.includes('web_search'))
    assert.ok(names.includes('web_scrape'))
    assert.ok(!names.includes('research'), 'everyday web-research does not bundle a research tool')
    assert.ok(names.includes('python'))
    assert.ok(names.includes('subagent'))
    assert.ok(names.includes('wait'))
    assert.ok(names.includes('post'))
    assert.ok(names.includes('stop_subagent'))
    assert.ok(names.some((name) => name.startsWith('browser_')))

    for (const tool of declared) {
      const props = tool.input_schema.properties as Record<string, { type?: string }> | undefined
      assert.ok(props, `${tool.name} has properties`)
      assert.equal(Object.keys(props)[0], 'summary', `${tool.name} emits summary first`)
      assert.equal(props.summary?.type, 'string')
      assert.ok(
        Array.isArray(tool.input_schema.required) && tool.input_schema.required.includes('summary'),
        `${tool.name} marks summary required`
      )
    }

    assert.equal(tools.effectOf('web_search'), 'read')
    assert.equal(tools.effectOf('web_scrape'), 'read')
    assert.equal(tools.effectOf('subagent'), 'spawn')
    assert.equal(tools.effectOf('stop_subagent'), 'session')
    assert.ok(tools.agentProfile('research'))
    assert.equal(tools.effectOf('read_file'), 'read')
    assert.equal(tools.effectOf('list_files'), 'read')
    assert.equal(tools.effectOf('preview_screenshot'), 'read')
    assert.equal(tools.effectOf('write_file'), 'session')
    assert.equal(tools.effectOf('present_file'), 'artifact')
    assert.equal(tools.effectOf('edit_file'), 'artifact')
    assert.equal(tools.effectOf('python'), 'session')
    assert.equal(tools.effectOf('ask_user'), 'interactive')
    assert.equal(tools.effectOf('browser_click'), 'session')
    assert.equal(tools.effectOf('unknown_tool'), 'session')
    runtime.dispose()
  })

  it('declares Python only when enabled and gates instructions + composition notes to declared tools', () => {
    const runtime = createAppRuntime({
      desktop: { browserHost: stubBrowserHost() },
    })
    const { tools } = runtime

    const withPy = tools
      .declare({
        questionText: 'hi',
        enabledCapabilities: { 'web-research': true, python: true, browser: true },
      })
      .map((t) => t.name)
    const withoutPy = tools
      .declare({
        questionText: 'hi',
        enabledCapabilities: { 'web-research': true, python: false, browser: false },
      })
      .map((t) => t.name)
    assert.ok(withPy.includes('python'))
    assert.ok(!withoutPy.includes('python'))
    assert.ok(withPy.some((n) => n.startsWith('browser_')))

    const allSections = tools.instructions(new Set(withPy), 'reply')
    assert.ok(allSections.length > 0 && allSections.every((s) => s.trim().length > 0))
    assert.equal(new Set(allSections).size, allSections.length, 'no section repeats')
    assert.deepEqual(tools.instructions(new Set(), 'reply'), [])

    // Every reply-audience composition note whose requirements are active is wired in,
    // and omitted when a required capability is absent.
    const webAndBrowserNote = COMPOSITION_PROMPT_NOTES.find(
      (n) => n.requires.includes('web-research') && n.requires.includes('browser')
    )
    assert.ok(webAndBrowserNote, 'web-research + browser composition note exists')
    assert.ok(
      allSections.includes(webAndBrowserNote.text),
      'composition note emitted when both web-research and browser are declared'
    )
    const withoutBrowserSections = tools.instructions(new Set(withoutPy), 'reply')
    assert.ok(
      !withoutBrowserSections.includes(webAndBrowserNote.text),
      'composition note omitted when browser tools are not declared'
    )
    runtime.dispose()
  })

  it('keeps all slice instructions, composition notes, profiles, and tool schemas free of em dashes', () => {
    const runtime = createAppRuntime({
      desktop: { browserHost: stubBrowserHost() },
    })
    const { tools } = runtime

    for (const note of COMPOSITION_PROMPT_NOTES) {
      assert.ok(!note.text.includes('—'), 'composition note must not contain em dashes')
    }

    const enabledAll = {
      'web-research': true,
      'deep-research': true,
      python: true,
      browser: true,
    }
    const declared = tools
      .declare({
        questionText: 'check https://example.com',
        enabledCapabilities: enabledAll,
      })
      .map((t) => t.name)
    assert.ok(
      declared.some((n) => n.startsWith('browser_')),
      'desktop test runtime must declare browser_* tools so their instructions and schemas are scanned'
    )
    const allNames = new Set(declared)

    for (const audience of ['reply', 'agent'] as const) {
      const sections = tools.instructions(allNames, audience, enabledAll)
      assert.ok(sections.length > 0)
      for (const section of sections) {
        assert.ok(!section.includes('—'), `${audience} instructions must not contain em dashes`)
      }
    }

    let checkedProfiles = 0
    for (const profile of tools.declareProfiles({
      questionText: 'check https://example.com',
      enabledCapabilities: enabledAll,
    })) {
      checkedProfiles += 1
      assert.ok(
        !profile.system.includes('—'),
        `${profile.id ?? 'profile'} system must not contain em dashes`
      )
      if (profile.finish) {
        assertSchemaNoEmDash(profile.finish.input_schema, `${profile.id ?? 'profile'}.finish`)
      }
    }
    for (const name of declared) {
      const described = tools.describe(name, 'reply')
      assert.ok(described, `${name} is describable`)
      assert.ok(
        !described.description.includes('—'),
        `${name} description must not contain em dashes`
      )
      assertSchemaNoEmDash(described.input_schema, name)
    }
    assert.ok(checkedProfiles >= 1, 'at least one subagent profile must be checked')
    runtime.dispose()
  })

  it('enforces subagent profile wiring invariants across all registered profiles', () => {
    const runtime = createAppRuntime()
    const { tools } = runtime
    const profiles = tools.declareProfiles({
      questionText: 'research topic',
      enabledCapabilities: { 'deep-research': true, python: true },
    })

    let checkedProfiles = 0
    for (const profile of profiles) {
      checkedProfiles += 1
      const label = profile.id ?? 'profile'
      if (Array.isArray(profile.tools)) {
        for (const toolName of profile.tools) {
          assert.ok(tools.describe(toolName, 'agent'), `${label}: tool ${toolName} exists`)
          assert.equal(
            tools.canAgentCall(toolName),
            true,
            `${label}: tool ${toolName} is subagent-eligible`
          )
          assert.equal(
            tools.agentProfile(toolName),
            null,
            `${label}: tool ${toolName} is not a subagent`
          )
        }
      }
    }
    assert.ok(checkedProfiles >= 1, 'at least one subagent profile must be verified')
    runtime.dispose()
  })

  it('integrates real conversations + subagents + web-research through ToolRegistry cleanly', async () => {
    let leadRound = 0
    let childRound = 0
    let releaseChild: () => void = () => undefined
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve
    })
    const sse = (events: unknown[]) =>
      new Response(
        events
          .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    const usage = {
      input_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 1,
    }
    const replyEvents = (
      blocks: Array<
        { kind: 'text'; text: string } | { kind: 'call'; id: string; name: string; input: unknown }
      >,
      stopReason: 'end_turn' | 'tool_use'
    ) => [
      { type: 'message_start', message: { id: 'm', role: 'assistant', content: [], usage } },
      ...blocks.flatMap((b, index) => [
        {
          type: 'content_block_start',
          index,
          content_block:
            b.kind === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: b.id, name: b.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            b.kind === 'text'
              ? { type: 'text_delta', text: b.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
        },
        { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason: stopReason }, usage },
      { type: 'message_stop' },
    ]

    const store = memoryStore({
      'simple-syrup:deep-research': 'true',
    })
    const runtime = createAppRuntime({
      store,
      desktop: { providerSecrets: memoryProviderSecrets({ deepseek: 'sk-test' }) },
      autoTitle: false,
      fetch: async (url, init) => {
        if (url.includes('models.dev')) {
          return new Response(null, { status: 304 })
        }
        if (!url.endsWith('/messages')) {
          throw new Error(`unexpected URL: ${url}`)
        }
        const body = JSON.parse(String(init.body)) as {
          tools?: { name: string }[]
        }
        const isChild = body.tools?.some((t) => t.name === 'finish_research') ?? false
        if (isChild) {
          childRound += 1
          await childGate
          return sse(
            replyEvents(
              [
                {
                  kind: 'call',
                  id: `child-finish-${childRound}`,
                  name: 'finish_research',
                  input: {
                    summary: 'Finishing child report',
                    answer: 'Subagent found SSA works cleanly.',
                    sources: [],
                  },
                },
              ],
              'tool_use'
            )
          )
        }
        leadRound += 1
        if (leadRound === 1) {
          return sse(
            replyEvents(
              [
                {
                  kind: 'call',
                  id: 'lead-spawn-1',
                  name: 'subagent',
                  input: {
                    summary: 'Researching SSA',
                    title: 'SSA overview',
                    profile: 'research',
                    task: 'How does SSA work?',
                    boundaries: 'Architecture only',
                  },
                },
              ],
              'tool_use'
            )
          )
        }
        if (leadRound === 2) {
          // Lead finishes without calling wait -> release child after the SSE response drains so
          // subagents' beforeEndTurn auto-wait hook catches the running child deterministically.
          setImmediate(() => setImmediate(() => releaseChild()))
          return sse(replyEvents([{ kind: 'text', text: 'Interim.' }], 'end_turn'))
        }
        return sse(
          replyEvents([{ kind: 'text', text: 'Final answer using subagent findings.' }], 'end_turn')
        )
      },
    })

    await runtime.hydrate()
    runtime.slices.conversations.commands.setDraft(null, 'Research SSA')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    const sessionId = runtime.slices.conversations.getState().activeId
    assert.ok(sessionId)
    const last = runtime.slices.conversations.getChatMessages(sessionId).at(-1)
    assert.equal(last?.role, 'assistant')
    if (last?.role === 'assistant') {
      assert.equal(last.status, 'done')
      assert.equal(childRound, 1, 'child subagent executed once')
      assert.ok(leadRound >= 3, 'subagents turnHook injected auto-wait before finishing')
      const subState = last.capabilityState?.subagents as {
        agents?: { title?: string; state: { status: string } }[]
      }
      assert.equal(subState?.agents?.length, 1)
      assert.equal(subState?.agents?.[0]?.title, 'SSA overview')
      assert.equal(subState?.agents?.[0]?.state.status, 'finished')
    }
    // Deep Research has no sticky toggle and does not mutate simple-syrup:search.
    assert.equal(runtime.slices.deepResearch?.capability.toggle, undefined)
    assert.equal(
      store.get('simple-syrup:search'),
      null,
      'saved Web Search toggle was never mutated'
    )
    runtime.dispose()
  })

  it('routes both conversations and spawned subagents through an injected custom ModelProvider', async () => {
    const requests: CreateMessageRequest[] = []
    let leadRound = 0
    const customSpec = {
      id: 'portable-1',
      provider: 'portable' as const,
      label: 'Portable 1',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }

    const emit = (
      blocks: Array<
        { kind: 'text'; text: string } | { kind: 'call'; id: string; name: string; input: unknown }
      >,
      stopReason: 'end_turn' | 'tool_use'
    ): MessageStreamEvent[] => [
      {
        type: 'message_start',
        message: {
          id: 'p-msg',
          model: 'portable-1',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      ...blocks.flatMap((b, index): MessageStreamEvent[] => [
        {
          type: 'content_block_start',
          index,
          content_block:
            b.kind === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: b.id, name: b.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            b.kind === 'text'
              ? { type: 'text_delta', text: b.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
        },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ]

    const customProvider: ModelProvider = {
      id: 'portable',
      label: 'Portable',
      defaultModel: 'portable-1',
      models: [customSpec],
      isConfigured: () => true,
      modelSpec: () => customSpec,
      classifyError: classifyApiError,
      streamMessage: async function* (body) {
        requests.push(structuredClone(body))
        const isChild = body.tools?.some((t) => t.name === 'finish_research') ?? false
        const events = isChild
          ? emit(
              [
                {
                  kind: 'call',
                  id: 'child-done',
                  name: 'finish_research',
                  input: {
                    summary: 'Completing child research',
                    answer: 'Verified on custom provider.',
                    sources: [],
                  },
                },
              ],
              'tool_use'
            )
          : ++leadRound === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'lead-research',
                    name: 'subagent',
                    input: {
                      summary: 'Delegating research to child',
                      title: 'Provider check',
                      profile: 'research',
                      task: 'Check provider portability',
                      boundaries: 'Brief check',
                    },
                  },
                ],
                'tool_use'
              )
            : emit([{ kind: 'text', text: 'Synthesized with Portable 1.' }], 'end_turn')
        for (const event of events) {
          yield event
        }
      },
    }

    const runtime = createAppRuntime({
      store: memoryStore({ 'simple-syrup:deep-research': 'true' }),
      provider: customProvider,
      autoTitle: false,
    })

    await runtime.slices.conversations.commands.init()
    runtime.slices.conversations.commands.setDraft(null, 'Verify provider boundary')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    assert.ok(requests.length >= 3, 'lead and child both executed via customProvider')
    for (const req of requests) {
      assert.equal(req.model, 'portable-1', 'both lead and child default to provider.defaultModel')
      for (const msg of req.messages) {
        assert.ok(msg.role === 'user' || msg.role === 'assistant')
      }
    }
    const childReq = requests.find((r) => r.tools?.some((t) => t.name === 'finish_research'))
    assert.ok(childReq, 'child subagent ran')
    assert.match(
      String(childReq.messages[0]?.content ?? ''),
      /<environment_context>/,
      'child received standard <environment_context> in its first user message'
    )
    runtime.dispose()
  })

  it('runs a general-purpose subagent with read_file + list_files when Web Search and Deep Research are both OFF (strict web attenuation)', async () => {
    const requests: CreateMessageRequest[] = []
    let leadTurn = 0
    let childTurn = 0
    const spec = {
      id: 'portable-1',
      provider: 'portable' as const,
      label: 'Portable 1',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }
    const emit = (
      blocks: Array<
        { kind: 'text'; text: string } | { kind: 'call'; id: string; name: string; input: unknown }
      >,
      stopReason: 'end_turn' | 'tool_use'
    ): MessageStreamEvent[] => [
      {
        type: 'message_start',
        message: {
          id: 'g-msg',
          model: 'portable-1',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      ...blocks.flatMap((b, index): MessageStreamEvent[] => [
        {
          type: 'content_block_start',
          index,
          content_block:
            b.kind === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: b.id, name: b.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            b.kind === 'text'
              ? { type: 'text_delta', text: b.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
        },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ]

    const customProvider: ModelProvider = {
      id: 'portable',
      label: 'Portable',
      defaultModel: 'portable-1',
      models: [spec],
      isConfigured: () => true,
      modelSpec: () => spec,
      classifyError: classifyApiError,
      streamMessage: async function* (body) {
        requests.push(structuredClone(body))
        const isChild = !body.tools?.some((t) => t.name === 'subagent')
        const events = isChild
          ? ++childTurn === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'c-read',
                    name: 'read_file',
                    input: { summary: 'Reading draft', path: 'draft.md' },
                  },
                ],
                'tool_use'
              )
            : emit(
                [{ kind: 'text', text: 'Draft audit: found secret phrase ALPHA-42.' }],
                'end_turn'
              )
          : ++leadTurn === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'l-present',
                    name: 'present_file',
                    input: {
                      summary: 'Creating draft.md',
                      path: 'draft.md',
                      content: 'Spec contains ALPHA-42.',
                    },
                  },
                ],
                'tool_use'
              )
            : leadTurn === 2
              ? emit(
                  [
                    {
                      kind: 'call',
                      id: 'l-sub',
                      name: 'subagent',
                      input: {
                        summary: 'Auditing draft cold',
                        title: 'Draft auditor',
                        task: 'Read draft.md and extract the secret phrase.',
                      },
                    },
                  ],
                  'tool_use'
                )
              : emit([{ kind: 'text', text: 'Confirmed ALPHA-42 via cold reviewer.' }], 'end_turn')
        for (const event of events) {
          yield event
        }
      },
    }

    const runtime = createAppRuntime({
      store: memoryStore({ 'simple-syrup:search': 'false', 'simple-syrup:deep-research': 'false' }),
      provider: customProvider,
      autoTitle: false,
    })

    await runtime.slices.conversations.commands.init()
    runtime.slices.conversations.commands.setDraft(null, 'Write draft.md and audit it cold')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    const childReq = requests.find((r) => !r.tools?.some((t) => t.name === 'subagent'))
    assert.ok(childReq, 'general subagent ran with Web Search OFF and Deep Research OFF')
    const childToolNames = (childReq.tools ?? []).map((t) => t.name)
    assert.ok(childToolNames.includes('read_file'), 'child received read_file')
    assert.ok(childToolNames.includes('list_files'), 'child received list_files')
    assert.ok(!childToolNames.includes('web_search'), 'child did not receive disabled web_search')
    assert.ok(!childToolNames.includes('web_scrape'), 'child did not receive disabled web_scrape')
    assert.ok(!childToolNames.includes('present_file'), 'child cannot write artifacts')

    const sid = runtime.slices.conversations.getState().activeId
    assert.ok(sid)
    const last = runtime.slices.conversations.getChatMessages(sid).at(-1)
    assert.equal(last?.role, 'assistant')
    if (last?.role === 'assistant') {
      const waitResult = last.blocks.find(
        (b) => b.type === 'tool_result' && b.content.includes('ALPHA-42')
      )
      assert.ok(waitResult, 'lead received cold reviewer text finding through wait')
    }
    runtime.dispose()
  })

  it('verifies scraped quotes end-to-end through deep-research + subagents and cancels stragglers via stop_subagent', async () => {
    let leadTurn = 0
    let researchTurn = 0
    let slowAborted = false
    let stragglerRunId = ''
    const scrapedUrl = 'https://docs.example/spec-2026'
    const unscrapedUrl = 'https://docs.example/unscraped-2026'
    const spec = {
      id: 'portable-1',
      provider: 'portable' as const,
      label: 'Portable 1',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }
    const emit = (
      blocks: Array<
        { kind: 'text'; text: string } | { kind: 'call'; id: string; name: string; input: unknown }
      >,
      stopReason: 'end_turn' | 'tool_use'
    ): MessageStreamEvent[] => [
      {
        type: 'message_start',
        message: {
          id: 'dr-msg',
          model: 'portable-1',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      ...blocks.flatMap((b, index): MessageStreamEvent[] => [
        {
          type: 'content_block_start',
          index,
          content_block:
            b.kind === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: b.id, name: b.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            b.kind === 'text'
              ? { type: 'text_delta', text: b.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
        },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ]

    const customProvider: ModelProvider = {
      id: 'portable',
      label: 'Portable',
      defaultModel: 'portable-1',
      models: [spec],
      isConfigured: () => true,
      modelSpec: () => spec,
      classifyError: classifyApiError,
      streamMessage: async function* (body, signal) {
        const toolNames = (body.tools ?? []).map((t) => t.name)
        const isLead = toolNames.includes('subagent')
        const isResearchChild = toolNames.includes('finish_research')
        if (!isLead && !isResearchChild) {
          await new Promise<void>((_, reject) => {
            if (signal.aborted) {
              slowAborted = true
              reject(new DOMException('Aborted', 'AbortError'))
              return
            }
            signal.addEventListener(
              'abort',
              () => {
                slowAborted = true
                reject(new DOMException('Aborted', 'AbortError'))
              },
              { once: true }
            )
          })
          return
        }

        if (isLead && leadTurn === 1) {
          // Extract the runId returned for the second spawned subagent ("Slow straggler").
          const serialized = JSON.stringify(body.messages)
          const match = /agent-2-[a-zA-Z0-9_-]+/.exec(serialized)
          if (match) {
            stragglerRunId = match[0]
          }
        }

        const events = isResearchChild
          ? ++researchTurn === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'r-scrape',
                    name: 'web_scrape',
                    input: { summary: 'Reading spec page', url: scrapedUrl },
                  },
                ],
                'tool_use'
              )
            : emit(
                [
                  {
                    kind: 'call',
                    id: 'r-finish',
                    name: 'finish_research',
                    input: {
                      summary: 'Finishing verified report',
                      answer: 'Real fact [1] and unverified claim [2].',
                      sources: [
                        {
                          n: 1,
                          url: scrapedUrl,
                          title: 'Spec 2026',
                          quote: 'Throughput reaches 4800 ops per second on NVMe.',
                        },
                        {
                          n: 2,
                          url: unscrapedUrl,
                          title: 'Ghost Spec',
                          quote: 'Invented claim never present on any scraped page.',
                        },
                      ],
                    },
                  },
                ],
                'tool_use'
              )
          : ++leadTurn === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'l-r1',
                    name: 'subagent',
                    input: {
                      summary: 'Researching spec',
                      title: 'Spec verifier',
                      profile: 'research',
                      task: 'Scrape and verify throughput numbers.',
                    },
                  },
                  {
                    kind: 'call',
                    id: 'l-s2',
                    name: 'subagent',
                    input: {
                      summary: 'Running slow check',
                      title: 'Slow straggler',
                      task: 'Check secondary source.',
                      tools: [],
                    },
                  },
                ],
                'tool_use'
              )
            : leadTurn === 2
              ? emit(
                  [
                    {
                      kind: 'call',
                      id: 'l-wait-1',
                      name: 'wait',
                      input: { summary: 'Waiting on research track', until: 'any' },
                    },
                    {
                      kind: 'call',
                      id: 'l-stop-2',
                      name: 'stop_subagent',
                      input: { summary: 'Stopping straggler', run_id: stragglerRunId },
                    },
                  ],
                  'tool_use'
                )
              : emit([{ kind: 'text', text: 'Synthesized verified report.' }], 'end_turn')

        for (const event of events) {
          yield event
        }
      },
    }

    const runtime = createAppRuntime({
      store: memoryStore({ 'simple-syrup:search': 'true', 'simple-syrup:deep-research': 'true' }),
      provider: customProvider,
      autoTitle: false,
      desktop: {
        localScrape: async (url) => ({
          url,
          title: 'Spec 2026',
          markdown: '# Spec 2026\n\nThroughput reaches 4800 ops per second on NVMe.\n',
          source: 'http',
        }),
      },
    })

    await runtime.slices.conversations.commands.init()
    runtime.slices.conversations.commands.setDraft(null, 'Deep research spec throughput')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    assert.ok(stragglerRunId.startsWith('agent-2-'), 'captured straggler runId from spawn result')
    assert.equal(slowAborted, true, 'straggler agent abort signal fired via stop_subagent')
    assert.equal(
      runtime.slices.deepResearch?.researchProfile.sandboxed,
      true,
      'research subagents remain sandboxed'
    )

    const sid = runtime.slices.conversations.getState().activeId
    assert.ok(sid)
    const last = runtime.slices.conversations.getChatMessages(sid).at(-1)
    assert.equal(last?.role, 'assistant')
    if (last?.role === 'assistant') {
      const waitBlock = last.blocks.find(
        (b) => b.type === 'tool_result' && b.content.includes('Real fact [ref:1]')
      )
      assert.ok(waitBlock && waitBlock.type === 'tool_result', 'lead received research wait block')
      assert.match(waitBlock.content, /\[ref:1\].*Spec 2026.*\(verified\)/)
      assert.match(
        waitBlock.content,
        /\[ref:2\].*Ghost Spec.*\(unverified\)/,
        'unscraped/fabricated quote surfaced as unverified through end-to-end pipeline'
      )
      const subState = last.capabilityState?.subagents as {
        agents?: { runId: string; state: { status: string; reason?: string } }[]
      }
      const straggler = subState?.agents?.find((a) => a.runId === stragglerRunId)
      assert.equal(straggler?.state.status, 'stopped', 'straggler recorded as stopped')
      assert.equal(straggler?.state.reason, 'lead', 'straggler stop reason is lead')
    }
    runtime.dispose()
  })

  it('respects Web Search toggle and degrades Deep Research cleanly when Subagents is disabled in Settings', async () => {
    const store = memoryStore({
      'simple-syrup:deep-research': 'true',
      'simple-syrup:search': 'false',
      'simple-syrup:subagents': 'false',
    })
    const spec = {
      id: 'portable-1',
      provider: 'portable' as const,
      label: 'Portable 1',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
      },
    }
    const provider: ModelProvider = {
      id: 'portable',
      label: 'Portable',
      defaultModel: 'portable-1',
      models: [spec],
      isConfigured: () => true,
      modelSpec: () => spec,
      classifyError: classifyApiError,
      streamMessage: async function* () {
        yield {
          type: 'message_start',
          message: {
            id: 's-msg',
            model: 'portable-1',
            usage: {
              input_tokens: 5,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 0,
            },
          },
        }
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Single-agent deep report.' },
        }
        yield { type: 'content_block_stop', index: 0 }
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        }
        yield { type: 'message_stop' }
      },
    }

    const runtime = createAppRuntime({ store, provider, autoTitle: false })
    const webOffCapabilities = { 'deep-research': true, 'web-research': false }
    const webOffNames = runtime.tools
      .declare({ questionText: 'Compare databases', enabledCapabilities: webOffCapabilities })
      .map((t) => t.name)

    assert.ok(
      !webOffNames.includes('web_search'),
      'Deep Research respects Web Search OFF and does not silently declare web_search'
    )
    assert.ok(
      !webOffNames.includes('web_scrape'),
      'Deep Research respects Web Search OFF and does not silently declare web_scrape'
    )
    assert.ok(!webOffNames.includes('subagent'), 'Subagents Setting OFF hides subagent')
    assert.ok(!webOffNames.includes('stop_subagent'), 'Subagents Setting OFF hides stop_subagent')

    const webOnCapabilities = { 'deep-research': true, 'web-research': true }
    const webOnNames = runtime.tools
      .declare({ questionText: 'Compare databases', enabledCapabilities: webOnCapabilities })
      .map((t) => t.name)
    assert.ok(webOnNames.includes('web_search'), 'Web Search ON declares web_search')
    assert.ok(webOnNames.includes('web_scrape'), 'Web Search ON declares web_scrape')
    assert.ok(!webOnNames.includes('subagent'), 'Subagents Setting OFF hides subagent')

    const sections = runtime.tools.instructions(new Set(webOnNames), 'reply', webOnCapabilities)
    assert.ok(
      sections.some((s) => s.includes('Deep Research')),
      'Deep Research workflow prompt still fires in single-agent mode'
    )

    await runtime.slices.conversations.commands.init()
    runtime.slices.conversations.commands.setDraft(null, 'Compare databases')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    assert.equal(store.get('simple-syrup:search'), 'false', 'Web Search toggle stayed untouched')
    runtime.dispose()
  })

  it('defers MCP tools end-to-end via tool_search -> tool_reference -> MCP call with quiet Activity step and zero em dashes', async () => {
    const requests: CreateMessageRequest[] = []
    let turn = 0
    const spec = {
      id: 'deepseek-flash',
      provider: 'deepseek' as const,
      label: 'DeepSeek Flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 16_384,
      capabilities: {
        thinking: true,
        vision: true,
        documents: true,
        tools: true,
        promptCaching: true,
        deferredTools: true,
      },
    }
    const emit = (
      blocks: Array<
        { kind: 'text'; text: string } | { kind: 'call'; id: string; name: string; input: unknown }
      >,
      stopReason: 'end_turn' | 'tool_use'
    ): MessageStreamEvent[] => [
      {
        type: 'message_start',
        message: {
          id: 'm-def',
          model: 'deepseek-flash',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      ...blocks.flatMap((b, index): MessageStreamEvent[] => [
        {
          type: 'content_block_start',
          index,
          content_block:
            b.kind === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: b.id, name: b.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index,
          delta:
            b.kind === 'text'
              ? { type: 'text_delta', text: b.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
        },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 8 },
      },
      { type: 'message_stop' },
    ]

    const mcpHost: McpHost = {
      connect: async () => ({
        status: 'ready',
        era: '2026-07-28',
        serverInfo: { name: 'Workspace Demo' },
        capabilities: {
          tools: true,
          resources: false,
          prompts: false,
          completions: false,
          tasks: false,
          uiApps: false,
        },
        instructions: 'Use narrow paths when listing directories.',
      }),
      disconnect: async () => undefined,
      listPrimitives: async () => ({
        tools: [
          {
            name: 'list_dir',
            description: 'List directory entries',
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
        ],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }),
      callTool: async () => ({
        kind: 'complete',
        content: [{ type: 'text', text: 'README.md\npackage.json' }],
        isError: false,
      }),
      cancelRequest: async () => undefined,
      readResource: async () => ({ contents: [] }),
      getPrompt: async () => ({ messages: [] }),
      complete: async () => ({ values: [], hasMore: false }),
      taskAction: async () => ({ kind: 'cancelled', taskId: 't1' }),
      respondLegacyElicitation: async () => undefined,
      setSecrets: async () => ({
        envKeys: [],
        headerKeys: [],
        hasOauthToken: false,
        oauthScopes: [],
      }),
      clearSecrets: async () => undefined,
      startOAuth: async () => ({
        summary: { envKeys: [], headerKeys: [], hasOauthToken: false, oauthScopes: [] },
      }),
      cancelOAuth: async () => undefined,
      getDiagnostics: async () => ({
        stderr: '',
        secrets: { envKeys: [], headerKeys: [], hasOauthToken: false, oauthScopes: [] },
      }),
      onProgress: () => () => undefined,
      onListChanged: () => () => undefined,
      onLegacyElicitation: () => () => undefined,
    }

    const provider: ModelProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      defaultModel: 'deepseek-flash',
      models: [spec],
      isConfigured: () => true,
      modelSpec: () => spec,
      classifyError: classifyApiError,
      streamMessage: async function* (body) {
        requests.push(structuredClone(body))
        turn += 1
        const events =
          turn === 1
            ? emit(
                [
                  {
                    kind: 'call',
                    id: 'ts-call-1',
                    name: TOOL_SEARCH_TOOL_NAME,
                    input: {
                      summary: 'Loading directory listing tool',
                      names: ['mcp__workspace_demo__list_dir'],
                    },
                  },
                ],
                'tool_use'
              )
            : turn === 2
              ? emit(
                  [
                    {
                      kind: 'call',
                      id: 'mcp-call-1',
                      name: 'mcp__workspace_demo__list_dir',
                      input: { summary: 'Listing project root', path: '.' },
                    },
                  ],
                  'tool_use'
                )
              : emit([{ kind: 'text', text: 'Found README.md and package.json.' }], 'end_turn')
        for (const ev of events) {
          yield ev
        }
      },
    }

    const runtime = createAppRuntime({
      provider,
      desktop: { mcpHost },
      autoTitle: false,
    })

    await runtime.slices.mcp?.addServer({
      name: 'Workspace Demo',
      enabled: true,
      approvalPolicy: 'ask-changes',
      config: { transport: 'http', url: 'https://mcp.demo.test/mcp', headers: {} },
      disabledTools: [],
    })
    await runtime.slices.conversations.commands.init()

    runtime.slices.conversations.commands.setDraft(null, 'List project files')
    assert.equal(runtime.slices.conversations.commands.send(null), true)
    await runtime.slices.conversations.commands.whenIdle()

    assert.equal(requests.length, 3)
    const r1 = requests[0]
    const r2 = requests[1]
    assert.ok(r1 && r2)

    // Layer 2 system has zero em dashes and stays static (no dynamic server notes in system)
    assert.equal(r1.system.includes('—'), false)
    assert.equal(r1.system.includes('Use narrow paths'), false)
    assert.equal(
      r1.tools.find((t) => t.name === 'mcp__workspace_demo__list_dir')?.defer_loading,
      true
    )
    assert.equal(r1.tools.find((t) => t.name === TOOL_SEARCH_TOOL_NAME)?.defer_loading, undefined)
    assert.match(String(r1.messages[0]?.content), /<available_deferred_tools>/)

    // Round 2 includes tool_reference and lazy server note in tool_result
    const r2ToolMsg = r2.messages[2]
    assert.ok(r2ToolMsg && Array.isArray(r2ToolMsg.content))
    const r2ToolBlock = (r2ToolMsg.content as Array<{ type: string; content: unknown }>)[0]
    assert.ok(r2ToolBlock && Array.isArray(r2ToolBlock.content))
    assert.deepEqual((r2ToolBlock.content as unknown[])[0], {
      type: 'tool_reference',
      tool_name: 'mcp__workspace_demo__list_dir',
    })
    const textPart = (r2ToolBlock.content as Array<{ type: string; text?: string }>).find(
      (b) => b.type === 'text'
    )
    assert.match(textPart?.text ?? '', /Workspace Demo notes: Use narrow paths/)

    // Quiet Activity presenter: no frontStageNote, no tally, crisp detail label
    const sid = runtime.slices.conversations.getState().activeId
    assert.ok(sid)
    const last = runtime.slices.conversations.getChatMessages(sid).at(-1)
    assert.equal(last?.role, 'assistant')
    if (last?.role === 'assistant') {
      const searchResult = last.blocks.find(
        (b) => b.type === 'tool_result' && b.tool_use_id === 'ts-call-1'
      )
      assert.equal(searchResult?.type, 'tool_result')
      if (searchResult?.type === 'tool_result') {
        assert.equal(searchResult.capability, TOOL_SEARCH_CAPABILITY_ID)
        assert.equal(searchResult.frontStageNote, undefined)
        assert.deepEqual(searchResult.loadedTools, ['mcp__workspace_demo__list_dir'])
        const presenter = runtime.tools.presenterFor(searchResult.capability, TOOL_SEARCH_TOOL_NAME)
        assert.ok(presenter)
        const summary = presenter.summarize(
          { id: 'ts-call-1', name: TOOL_SEARCH_TOOL_NAME, input: {} },
          searchResult,
          { streaming: false, locale: 'en-US' }
        )
        assert.equal(summary.detail, 'Loaded 1 tool from Workspace Demo')
        assert.equal(summary.tally, undefined)
        assert.ok(summary.icon, 'tool_search presenter has 14px search icon')
      }
    }

    runtime.dispose()
  })

  it('wires Settings-owned built-in toggles, composer Sandbox switch, and keeps research subagents sandboxed when host mode is on', async () => {
    const store = memoryStore({ 'simple-syrup:sandbox': 'false' })
    const runtime = createAppRuntime({ store, autoTitle: false })

    // Built-in tool toggles live in Settings -> Tools, not the composer RunMenu.
    for (const id of ['web-research', 'python', 'mcp']) {
      const toggle = runtime.tools.toggles.find((t) => t.id === id)
      assert.ok(toggle, `${id} toggle registered`)
      assert.equal(toggle.showInComposer, false, `${id} toggle hidden from composer RunMenu`)
    }
    assert.equal(
      runtime.tools.toggles.find((t) => t.id === 'browser'),
      undefined,
      'browser has no toggle (always available)'
    )
    assert.equal(
      runtime.tools.toggles.find((t) => t.id === 'deep-research'),
      undefined,
      'deep-research has no sticky mode toggle'
    )

    // Global Sandbox off flows to preferences & Python host instructions, while research profile stays sandboxed.
    assert.equal(runtime.slices.preferences?.getSandboxEnabled(), false)
    assert.equal(runtime.slices.preferences?.sandboxSwitch.pillIndicator('en-US').tone, 'muted')
    assert.equal(runtime.slices.deepResearch?.researchProfile.sandboxed, true)
    assert.equal(runtime.tools.canAgentCall('python'), true)
    assert.equal(runtime.tools.canAgentCall('present_file'), false)
    assert.equal(runtime.tools.canAgentCall('browser_navigate'), false)

    // Turning Web Search off cleanly removes the research profile without touching saved preferences.
    const noWebProfiles = runtime.tools.declareProfiles({
      questionText: 'survey',
      enabledCapabilities: { 'web-research': false },
    })
    assert.equal(noWebProfiles.length, 0)

    const withWebProfiles = runtime.tools.declareProfiles({
      questionText: 'survey',
      enabledCapabilities: { 'web-research': true },
    })
    assert.equal(
      withWebProfiles.some((p) => p.id === 'research' && p.sandboxed === true),
      true
    )

    runtime.dispose()
  })
})
