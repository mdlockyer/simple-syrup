import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyApiError,
  type CreateMessageRequest,
  type MessageStreamEvent,
  type ModelProvider,
  type ModelSpec,
} from '@deepseek-chat/lib-agent'
import {
  TOOL_SEARCH_TOOL_NAME,
  createToolRegistry,
  type ToolCapability,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-chat/lib-tools'
import { createSubagentsSlice } from '@deepseek-chat/slice-subagents'
import { EventLog } from '@deepseek-chat/spine/runtime'

const emit = (
  blocks: readonly (
    | { readonly kind: 'text'; readonly text: string }
    | {
        readonly kind: 'call'
        readonly id: string
        readonly name: string
        readonly input: unknown
      }
  )[],
  stopReason: 'end_turn' | 'tool_use'
): MessageStreamEvent[] => [
  {
    type: 'message_start',
    message: {
      id: 'c1',
      model: 'deepseek-flash',
      usage: {
        input_tokens: 50,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
    },
  },
  ...blocks.flatMap((block, index): MessageStreamEvent[] => [
    {
      type: 'content_block_start',
      index,
      content_block:
        block.kind === 'text'
          ? { type: 'text', text: '' }
          : { type: 'tool_use', id: block.id, name: block.name, input: {} },
    },
    {
      type: 'content_block_delta',
      index,
      delta:
        block.kind === 'text'
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    },
    { type: 'content_block_stop', index },
  ]),
  {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 10 },
  },
  { type: 'message_stop' },
]

const FLASH_SPEC: ModelSpec = {
  id: 'deepseek-flash',
  provider: 'deepseek',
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

const makeDeferredExtCap = (
  getDefs: () => readonly {
    readonly name: string
    readonly readOnly: boolean
    readonly groupLabel: string
  }[]
): ToolCapability => ({
  id: 'ext',
  declareTools: () =>
    getDefs().map(
      (item): ToolDefinition => ({
        name: item.name,
        description: `Tool ${item.name}`,
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        defer_loading: true,
      })
    ),
  deferredMeta: (name) => {
    const found = getDefs().find((item) => item.name === name)
    return found
      ? {
          groupId: found.groupLabel.toLowerCase(),
          groupLabel: found.groupLabel,
          shortName: name.split('__').at(-1) ?? name,
        }
      : null
  },
  instructions: (declaredNames, audience) =>
    declaredNames.size > 0
      ? audience === 'agent'
        ? 'Agent external read tools.'
        : 'Lead external tools.'
      : null,
  handles: (name) => name.startsWith('ext__'),
  effectOf: (name) => {
    const found = getDefs().find((item) => item.name === name)
    return found?.readOnly ? 'read' : 'interactive'
  },
  run: async (call) => ({ status: 'ok', content: `result:${call.name}` }),
})

describe('slices/subagents deferred tool loading & static schema invariance', () => {
  it('keeps subagent schema byte-identical when deferred read-only tools are added or removed', () => {
    let defs = [
      { name: 'ext__alpha__read_doc', readOnly: true, groupLabel: 'Alpha' },
      { name: 'ext__alpha__write_doc', readOnly: false, groupLabel: 'Alpha' },
    ]
    const extCap = makeDeferredExtCap(() => defs)
    const childHost = createToolRegistry([extCap])
    const provider: ModelProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      defaultModel: 'deepseek-flash',
      models: [FLASH_SPEC],
      isConfigured: () => true,
      modelSpec: () => FLASH_SPEC,
      classifyError: classifyApiError,
      streamMessage: async function* () {},
    }
    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: childHost,
    })
    const parentRegistry = createToolRegistry([extCap, subagents.capability])

    const schema1 = parentRegistry
      .declare({
        questionText: 'hi',
        enabledCapabilities: { ext: true },
        deferredSupported: true,
      })
      .find((t) => t.name === 'subagent')

    defs = [
      ...defs,
      { name: 'ext__beta__list_items', readOnly: true, groupLabel: 'Beta' },
      { name: 'ext__beta__get_item', readOnly: true, groupLabel: 'Beta' },
    ]

    const schema2 = parentRegistry
      .declare({
        questionText: 'hi',
        enabledCapabilities: { ext: true },
        deferredSupported: true,
      })
      .find((t) => t.name === 'subagent')

    assert.ok(schema1 && schema2)
    assert.deepEqual(
      schema1,
      schema2,
      'subagent tool schema does not mutate when deferred tools change'
    )
    assert.equal(
      JSON.stringify(schema2).includes('ext__beta__list_items'),
      false,
      'deferred tool names are not interpolated into eager subagent schema'
    )
    subagents.dispose()
  })

  it('gives general children strictly read-only deferred tool_search (exempt from maxToolCalls) and eagerly loads explicit tools allow-list', async () => {
    const defs = [
      { name: 'ext__alpha__read_doc', readOnly: true, groupLabel: 'Alpha' },
      { name: 'ext__alpha__delete_all', readOnly: false, groupLabel: 'Alpha' },
    ]
    const extCap = makeDeferredExtCap(() => defs)
    const childHost = createToolRegistry([extCap])

    const seenRequests: CreateMessageRequest[] = []
    let runCounter = 0
    const provider: ModelProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      defaultModel: 'deepseek-flash',
      models: [FLASH_SPEC],
      isConfigured: () => true,
      modelSpec: () => FLASH_SPEC,
      classifyError: classifyApiError,
      streamMessage: async function* (body) {
        const idx = seenRequests.length
        seenRequests.push(structuredClone(body))
        const isExplicitChild =
          body.tools.some((t) => t.name === 'ext__alpha__read_doc' && !t.defer_loading) &&
          !body.tools.some((t) => t.name === TOOL_SEARCH_TOOL_NAME)
        if (isExplicitChild) {
          for (const ev of emit([{ kind: 'text', text: 'Explicit child done.' }], 'end_turn')) {
            yield ev
          }
          return
        }
        // Deferred general child: Round 1 calls tool_search for BOTH read and mutating tool;
        // Round 2 calls ext__alpha__read_doc (proving tool_reference worked + budget wasn't consumed);
        // Round 3 finishes with text.
        if (idx === 0) {
          for (const ev of emit(
            [
              {
                kind: 'call',
                id: 'ch-search-1',
                name: TOOL_SEARCH_TOOL_NAME,
                input: {
                  summary: 'Loading alpha tools',
                  names: ['ext__alpha__read_doc', 'ext__alpha__delete_all'],
                },
              },
            ],
            'tool_use'
          )) {
            yield ev
          }
          return
        }
        if (idx === 1) {
          for (const ev of emit(
            [
              {
                kind: 'call',
                id: 'ch-read-1',
                name: 'ext__alpha__read_doc',
                input: { summary: 'Reading doc', path: 'README.md' },
              },
            ],
            'tool_use'
          )) {
            yield ev
          }
          return
        }
        for (const ev of emit([{ kind: 'text', text: 'Child read doc cleanly.' }], 'end_turn')) {
          yield ev
        }
      },
    }

    const subagents = createSubagentsSlice({
      log: new EventLog(),
      provider,
      toolHost: childHost,
      newId: () => `sub-${++runCounter}`,
    })
    const parentRegistry = createToolRegistry([extCap, subagents.capability])
    const parentDeclared = parentRegistry.declare({
      questionText: '',
      enabledCapabilities: { ext: true },
      deferredSupported: true,
    })
    const parentDeclaredNames = new Set(parentDeclared.map((t) => t.name))

    let replyState: unknown
    const makeLeadCtx = (): ToolRunContext => ({
      sessionId: 's1',
      replyId: 'r1',
      signal: new AbortController().signal,
      caller: { kind: 'reply' },
      citedUrls: new Map(),
      isActive: () => true,
      onProgress: () => undefined,
      readReplyState: () => replyState as never,
      writeReplyState: (next) => {
        replyState = next
      },
      declaredToolNames: parentDeclaredNames,
      declaredTools: parentDeclared,
      enabledCapabilities: { ext: true },
    })

    // 1. General child (omitted tools) receives read-only deferred tool + tool_search, NEVER mutating tool
    const spawn1 = await subagents.capability.run(
      {
        id: 'spawn-1',
        name: 'subagent',
        input: {
          summary: 'Inspecting doc',
          title: 'Doc check',
          task: 'Read README.md',
          effort: 'quick',
        },
      },
      makeLeadCtx()
    )
    assert.equal(spawn1.status, 'ok')

    const wait1 = await subagents.capability.run(
      { id: 'wait-1', name: 'wait', input: { until: 'all', timeout_s: 5 } },
      makeLeadCtx()
    )
    assert.equal(wait1.status, 'ok')
    assert.match(wait1.content, /Child read doc cleanly/)

    const childReq1 = seenRequests[0]
    const childReq2 = seenRequests[1]
    assert.ok(childReq1 && childReq2)
    assert.equal(
      childReq1.tools.some((t) => t.name === 'ext__alpha__delete_all'),
      false,
      'mutating deferred tool must never appear in child tools'
    )
    assert.equal(
      childReq1.tools.find((t) => t.name === 'ext__alpha__read_doc')?.defer_loading,
      true
    )
    assert.ok(childReq1.tools.some((t) => t.name === TOOL_SEARCH_TOOL_NAME))
    assert.match(String(childReq1.messages[0]?.content), /<available_deferred_tools>/)
    assert.equal(
      String(childReq1.messages[0]?.content).includes('ext__alpha__delete_all'),
      false,
      'mutating deferred tool must never leak into child manifest'
    )

    // Verify child Round 2 replayed tool_reference ONLY for ext__alpha__read_doc (not delete_all)
    const childResultMsg = childReq2.messages[2]
    assert.ok(childResultMsg && Array.isArray(childResultMsg.content))
    const childResultBlock = (
      childResultMsg.content as Array<{ type: string; content: unknown }>
    )[0]
    assert.ok(Array.isArray(childResultBlock?.content))
    const childRefs = (childResultBlock.content as Array<{ type: string; tool_name?: string }>)
      .filter((b) => b.type === 'tool_reference')
      .map((b) => b.tool_name)
    assert.deepEqual(childRefs, ['ext__alpha__read_doc'])

    // 2. Explicit tools allow-list eagerly loads ext__alpha__read_doc without defer_loading or tool_search
    const beforeExplicit = seenRequests.length
    const spawn2 = await subagents.capability.run(
      {
        id: 'spawn-2',
        name: 'subagent',
        input: {
          summary: 'Focused explicit check',
          title: 'Explicit doc',
          task: 'Read README.md',
          tools: ['ext__alpha__read_doc'],
        },
      },
      makeLeadCtx()
    )
    assert.equal(spawn2.status, 'ok')
    await subagents.capability.run(
      { id: 'wait-2', name: 'wait', input: { until: 'all', timeout_s: 5 } },
      makeLeadCtx()
    )
    const explicitReq = seenRequests[beforeExplicit]
    assert.ok(explicitReq)
    const explicitReadTool = explicitReq.tools.find((t) => t.name === 'ext__alpha__read_doc')
    assert.ok(explicitReadTool)
    assert.equal(
      Object.hasOwn(explicitReadTool, 'defer_loading'),
      false,
      'explicit allow-list tool loads eagerly on child'
    )
    assert.equal(
      explicitReq.tools.some((t) => t.name === TOOL_SEARCH_TOOL_NAME),
      false,
      'explicit allow-list child needs no tool_search'
    )

    subagents.dispose()
  })
})
