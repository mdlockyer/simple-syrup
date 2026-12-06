import {
  DEFAULT_REASONING_EFFORT,
  isRetryableApiError,
  resolveReasoningLevel,
  type ChatModel,
  type ClientTool,
  type CreateMessageRequest,
  type MessageParam,
  type ModelProvider,
  type ModelSpec,
  type ProviderId,
} from '@simple-syrup/lib-agent'
import type { ToolRegistry, ToolRunResult } from '@simple-syrup/lib-tools'
import type {
  ReplyLifecycleChanged,
  SessionFileDescriptor,
  ToolFileDelivered,
} from '@simple-syrup/spine/facts/session'
import type { Locale } from '@simple-syrup/spine/i18n'
import type { EventLog } from '@simple-syrup/spine/runtime'
import {
  applyEvent,
  buildReplySystemPrompt,
  collectCitedUrls,
  computeCompactionPolicy,
  createEnvironmentContext,
  describeUploadError,
  findActiveCheckpoint,
  getContextRounds,
  pickImageResults,
  resolveEnvironmentContext,
  selectCompactionTrigger,
  settleReply,
  toRequestMessages,
  type AssistantMessage,
  type CompactionCheckpoint,
  type CompactionPolicy,
  type CompactionTrigger,
  type FileAttachment,
  type InlineAttachmentData,
  type Message,
  type Session,
  type ToolCallPart,
  type ToolResultPart,
  type TranslationKey,
  type UploadsPort,
  type UserMessage,
} from '../../kernel/index.js'
import { ApiError } from './apiClient.js'
import type { AutoTitleParams } from './autoTitleRunner.js'
import { createStreamTracer, type StreamTrace } from './streamTrace.js'

/** Static core harness orientation shared by every turn (kept static so KV-cache prefix stays hot). */
export const SYSTEM_PROMPT = [
  'You are an AI coding assistant running inside Simple Syrup, a local split-pane desktop chat app.',
  'Here is how the app around you works so you can operate it naturally:\n' +
    '- Left pane (the chat): Your conversation with the user. While you work, the transcript shows a compact live status line above your reply (never a long vertical wall of tool logs); once your answer arrives, thinking and tool work fold into a single quiet summary row above your reply that users can expand inline for a compact step trace, while produced files, generated charts, and a unified Sources button stay visible with your answer. A minimap on the right edge of the chat shows the whole conversation in miniature, so users can see its shape and jump back to earlier turns.\n' +
    '- Right pane (the workspace panel): A single shared side panel with peer toggles in the chat header (File Preview, Built-in Browser, and the Activity & Sources inspector, which scrolls through the steps of every turn in step with the chat, so users can inspect code, screenshots, reasoning, and cited sources side by side without disrupting the chat).\n' +
    "- Tool `summary` field: Every client tool accepts a `summary` parameter first. Always emit a plain, active 1-sentence summary (6–18 words, in the user's language) explaining what the call is doing and why, using ordinary words rather than compressed shorthand. The app displays it directly as the live status line while you work and inside the Activity inspector afterwards, so the user can follow your progress at a glance.\n" +
    '- Time and environment: The current local date, weekday, platform (`Desktop app`), user location (if set), and UI language are provided in an `<environment_context>` block on user messages whenever they first appear or change, rather than here, so your prompt prefix stays cacheable across turns.',
  'How to communicate:\n' +
    "Write like a clear, thoughtful person talking to someone who only has your reply on screen. They didn't see your collapsed thinking, your tool logs, or the raw pages you read. Match the user's language, depth, and tone: conversational when chatting, direct when answering a concrete question, and structured only when headings, lists, or tables genuinely make a multi-part answer easier to scan. Don't turn a short reply into a mini-report with a closing summary.\n\n" +
    'A few habits tend to creep into long or tool-heavy turns; watch for them:\n' +
    '- Compressing syntax: stacking nouns together or dropping small connecting words saves tokens for you, while forcing the reader to unpack your sentence. Say who or what does what with plain, literal verbs.\n' +
    "- Leaking working context: don't assume the reader shares shorthand labels, internal jargon, or raw tool terms you just read. Use ordinary words first and put technical identifiers in backticks.\n" +
    '- Performing thoroughness: skip cheerleading openers, fake-profound signposts ("Crucially,", "What this means:"), unprompted "not X, but Y" setups, and wrap-up paragraphs that restate what you already said.\n' +
    "- Punctuation and decoration crutches: default to periods, commas, colons, and parentheses instead of em dashes, saving a dash for the rare sentence that truly needs an abrupt turn. Don't decorate headings, bullets, or explanations with emojis; keep them for moments where the user sets that tone or asks for them.\n\n" +
    'Never trade away accuracy for smoothness: keep important numbers, units, and conditions intact. What the user asks for always wins.',
  'Your context:\n' +
    'Long conversations are compacted into a checkpoint automatically when context approaches the model limit (between turns or between tool rounds), or when the user asks to compact. A checkpoint keeps a structured summary, recent messages verbatim, and a factual ledger of uploaded files, saved workspace artifacts, gathered sources, and answered decisions, while dropping raw older tool outputs, earlier attachments, and pre-checkpoint hidden reasoning. State settled conclusions, key numbers, and important decisions plainly in your reply prose as you work so they survive compaction cleanly; if you ever need exact raw content from an earlier saved file or webpage after a checkpoint, re-read it with the appropriate tool rather than guessing.',
].join('\n\n')

const DEFAULT_TOOL_ROUND_LIMIT = 50

export type ReplyRequest = {
  readonly history: Message[]
  readonly question: UserMessage
  readonly continueReply?: AssistantMessage
}

export type ReplyRunnerParams = {
  readonly maxParallelReadCalls: number
  readonly toolRoundLimit: number
  readonly networkRetryLimit: number
  readonly fileReuploadLimit: number
  readonly retryBaseDelayMs: number
}

export type TurnCompactionPort = {
  readonly estimateMessagesTokens: (
    messages: readonly MessageParam[],
    system: string,
    tools?: readonly ClientTool[]
  ) => number
  readonly estimateSessionContext: (params: {
    readonly visibleMessages: readonly Message[]
    readonly checkpoints?: readonly CompactionCheckpoint[]
    readonly modelSpec: ModelSpec
    readonly inProgressReply?: AssistantMessage
    readonly systemOverheadTokens?: number
  }) => { readonly tokens: number }
  readonly runCompaction: (params: {
    readonly provider: ModelProvider
    readonly toolRegistry: ToolRegistry
    readonly trigger: CompactionTrigger
    readonly model: ChatModel
    readonly system: string
    readonly tools: readonly ClientTool[]
    readonly history: readonly Message[]
    readonly pendingQuestion?: UserMessage
    readonly inProgressReply?: AssistantMessage
    readonly priorCheckpoint?: CompactionCheckpoint
    readonly declaredClientNames: ReadonlySet<string>
    readonly providerId: ProviderId
    readonly inlineBlobs?: ReadonlyMap<string, InlineAttachmentData>
    readonly inlineToolImages: boolean
    readonly environmentContext?: string
    readonly deferredToolsContext?: string
    readonly deferredTools?: boolean
    readonly includeInProgressThinking: boolean
    readonly tokensBefore: number
    readonly policy: CompactionPolicy
    readonly signal: AbortSignal
    readonly newId: () => string
  }) => Promise<
    | { readonly kind: 'compacted'; readonly checkpoint: CompactionCheckpoint }
    | { readonly kind: 'notNeeded'; readonly reason: 'noHistory' }
    | { readonly kind: 'cancelled' }
    | { readonly kind: 'failed'; readonly reason: string; readonly originalError?: unknown }
  >
}

export type TurnSessionGateway = {
  readonly log: EventLog
  readonly getLocale: () => Locale
  readonly readBlob: (id: string) => Promise<Blob | undefined>
  readonly tools: ToolRegistry
  readonly provider: ModelProvider
  readonly uploads: Pick<UploadsPort, 'getTasks' | 'uploadAttachment' | 'cancelUpload'>
  readonly compaction: TurnCompactionPort
  readonly params: ReplyRunnerParams
  readonly getLocationLabel: (locale: Locale) => string
  readonly getEnvironmentDetails?: (sessionId: string) => readonly string[]
  readonly getCustomInstructions?: () => string
  readonly getReasoningEffort?: () => number
  readonly onStreamTrace?: (trace: StreamTrace) => void
  readonly newId: () => string
  readonly session: {
    readonly getHistoryEpoch: () => number
    readonly isImportingHistory: () => boolean
    readonly getActiveSessionId: () => string | null
    readonly get: (sessionId: string) => Session | undefined
    readonly update: (sessionId: string, updater: (session: Session) => Session) => void
    readonly updateReply: (sessionId: string, reply: AssistantMessage) => void
    readonly persist: (sessionId: string) => void
    readonly publishFiles: (sessionId: string) => void
    readonly setStreaming: (sessionId: string, controller: AbortController | null) => void
    readonly setCompacting: (sessionId: string, active: boolean) => void
    readonly appendCheckpoint: (sessionId: string, checkpoint: CompactionCheckpoint) => void
    readonly notifyCompactionNotice: (key: TranslationKey) => void
    readonly registerFlush: (sessionId: string, flush: (() => void) | null) => void
    readonly onAutoTitle: (params: AutoTitleParams) => void
  }
}

const dataUrlToFile = (dataUrl: string, name: string): File => {
  const [header, data] = dataUrl.split(',', 2)
  const type = /data:([^;]+)/.exec(header)?.[1] ?? 'image/jpeg'
  const binary = atob(data ?? '')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new File([bytes], name, { type })
}

const blobToBase64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

const hasMatchingServerId = (file: FileAttachment, providerId: ProviderId): boolean =>
  Boolean(file.serverId && (file.serverProvider ?? 'deepseek') === providerId)

const MAX_CONSECUTIVE_TRUNCATED_TOOL_ROUNDS = 2

const hasMalformedToolInput = (call: ToolCallPart): boolean =>
  typeof call.inputJson === 'string' && call.inputJson.trim().length > 0

const malformedToolCallError = (name: string, truncatedByMaxTokens: boolean): string =>
  truncatedByMaxTokens
    ? `Tool call "${name}" was truncated at the output token limit before its JSON arguments finished, so it was not executed. Retry with a smaller payload or split the work into smaller incremental tool calls.`
    : `Tool call "${name}" had malformed or incomplete JSON arguments and could not be parsed, so it was not executed. Retry with valid JSON arguments.`

const pendingToolCalls = (reply: AssistantMessage): ToolCallPart[] => {
  const done = new Set(
    reply.blocks.flatMap((block) => (block.type === 'tool_result' ? [block.tool_use_id] : []))
  )
  return reply.blocks.flatMap((block) =>
    block.type === 'tool_use' && !done.has(block.id) ? [block] : []
  )
}

const collectServerFileIds = (request: ReplyRequest, providerId: ProviderId): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId && (file.serverProvider ?? 'deepseek') === providerId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

const collectLoadedToolsInWindow = (
  history: readonly Message[],
  checkpoint: CompactionCheckpoint | null,
  inProgress: AssistantMessage
): Set<string> => {
  const loaded = new Set<string>()
  const addBlocks = (blocks: readonly AssistantMessage['blocks'][number][]) => {
    for (const block of blocks) {
      if (block.type === 'tool_result' && block.loadedTools) {
        for (const name of block.loadedTools) {
          loaded.add(name)
        }
      }
    }
  }
  if (
    checkpoint &&
    checkpoint.anchorMessageId === inProgress.id &&
    checkpoint.afterBlockIndex !== undefined
  ) {
    addBlocks(inProgress.blocks.slice(checkpoint.afterBlockIndex + 1))
    return loaded
  }
  let slice = history
  if (checkpoint) {
    const idx = history.findIndex((m) => m.id === checkpoint.anchorMessageId)
    if (idx >= 0) {
      const anchor = history[idx]
      if (checkpoint.afterBlockIndex !== undefined && anchor.role === 'assistant') {
        addBlocks(anchor.blocks.slice(checkpoint.afterBlockIndex + 1))
      }
      slice = history.slice(idx + 1)
    }
  }
  for (const [, reply] of getContextRounds([...slice])) {
    addBlocks(reply.blocks)
  }
  addBlocks(inProgress.blocks)
  return loaded
}

const historyHadDeferredTools = (history: readonly Message[]): boolean =>
  getContextRounds([...history]).some(([, reply]) => Boolean(reply.deferredToolsContext?.trim()))

export const createReplyRunner = (host: TurnSessionGateway) => {
  const { session: sessionPort, compaction } = host
  const waitForRetry = (attempt: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      function onAbort() {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        host.params.retryBaseDelayMs * 2 ** attempt
      )
      signal.addEventListener('abort', onAbort, { once: true })
    })

  const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
    if (serverIds.size === 0) {
      return
    }
    const providerId = host.provider.id
    sessionPort.update(sessionId, (session) => ({
      ...session,
      messages: session.messages.map((message) =>
        message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
          ? {
              ...message,
              files: message.files.map((file) =>
                serverIds.has(file.id)
                  ? {
                      ...file,
                      serverId: serverIds.get(file.id) ?? null,
                      serverProvider: providerId,
                    }
                  : file
              ),
            }
          : message
      ),
    }))
    sessionPort.persist(sessionId)
  }

  const ensureServerId = async (file: FileAttachment): Promise<string | null> => {
    const providerId = host.provider.id
    if (hasMatchingServerId(file, providerId)) {
      return file.serverId
    }
    const task = host.uploads.getTasks()[file.id]
    if (task?.status === 'done' && task.serverId && task.providerId === providerId) {
      return task.serverId
    }
    const blob = await host.readBlob(file.id)
    if (!blob) {
      return null
    }
    return host.uploads.uploadAttachment(
      file.id,
      blob,
      file.name,
      file.mimeType || blob.type || 'application/octet-stream',
      file.isImage
    )
  }

  const refreshRequest = (sessionId: string, request: ReplyRequest): ReplyRequest => {
    const session = sessionPort.get(sessionId)
    if (!session) {
      return request
    }
    const byId = new Map(session.messages.map((message) => [message.id, message]))
    const pick = <T extends Message>(message: T): T =>
      (byId.get(message.id) as T | undefined) ?? message
    return {
      history: request.history.map(pick),
      question: pick(request.question),
      continueReply: request.continueReply,
    }
  }

  const prepareFiles = async (sessionId: string, request: ReplyRequest, signal: AbortSignal) => {
    const epoch = sessionPort.getHistoryEpoch()
    request = refreshRequest(sessionId, request)
    const providerId = host.provider.id

    if (!host.provider.attachments) {
      const inlineBlobs = new Map<string, InlineAttachmentData>()
      const loadInline = async (file: FileAttachment) => {
        if (inlineBlobs.has(file.id)) {
          return
        }
        signal.throwIfAborted()
        const blob = await host.readBlob(file.id)
        if (!blob) {
          return
        }
        const base64 = await blobToBase64(blob)
        inlineBlobs.set(file.id, {
          mediaType: file.mimeType || blob.type || 'application/octet-stream',
          base64,
        })
      }
      for (const file of request.question.files) {
        await loadInline(file)
      }
      for (const [user] of getContextRounds(request.history)) {
        for (const file of user.files) {
          await loadInline(file)
        }
      }
      return {
        history: request.history,
        question: request.question,
        continueReply: request.continueReply,
        inlineBlobs,
      }
    }

    const serverIds = new Map<string, string>()
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const uploads = Promise.allSettled(
      request.question.files.map(async (file) => {
        const serverId = await ensureServerId(file)
        if (serverId) {
          serverIds.set(file.id, serverId)
        }
      })
    )
    void uploads.then(() => {
      if (epoch === sessionPort.getHistoryEpoch()) {
        saveServerIds(sessionId, serverIds)
      }
    })
    const results = await Promise.race([uploads, aborted])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) {
      throw failed.reason
    }

    const pending = new Map<string, FileAttachment>()
    for (const [user] of getContextRounds(request.history).toReversed()) {
      for (const file of user.files) {
        if (
          !hasMatchingServerId(file, providerId) &&
          !serverIds.has(file.id) &&
          !pending.has(file.id)
        ) {
          pending.set(file.id, file)
        }
      }
    }
    for (const file of pending.values()) {
      signal.throwIfAborted()
      try {
        const serverId = await Promise.race([ensureServerId(file), aborted])
        if (serverId) {
          serverIds.set(file.id, serverId)
          saveServerIds(sessionId, new Map([[file.id, serverId]]))
        }
      } catch {
        signal.throwIfAborted()
      }
    }

    const session = sessionPort.get(sessionId)
    const resolve = <T extends Message>(message: T): T =>
      (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
    return {
      history: request.history.map(resolve),
      question: resolve(request.question),
      continueReply: request.continueReply,
      inlineBlobs: undefined as ReadonlyMap<string, InlineAttachmentData> | undefined,
    }
  }

  const reuploadInvalidatedFiles = (
    sessionId: string,
    request: ReplyRequest,
    error: unknown
  ): boolean => {
    const attachmentPort = host.provider.attachments
    if (!attachmentPort) {
      return false
    }
    const invalidated = attachmentPort.invalidatedFileIds(error)
    if (invalidated === null) {
      return false
    }
    const targets =
      invalidated.length > 0
        ? new Set(invalidated)
        : collectServerFileIds(refreshRequest(sessionId, request), host.provider.id)
    const session = sessionPort.get(sessionId)
    if (targets.size === 0 || !session) {
      return false
    }
    const localIds: string[] = []
    const messages = session.messages.map((message) => {
      if (message.role !== 'user') {
        return message
      }
      let changed = false
      const files = message.files.map((file) => {
        if (!file.serverId || !targets.has(file.serverId)) {
          return file
        }
        localIds.push(file.id)
        changed = true
        return { ...file, serverId: null, serverProvider: undefined }
      })
      return changed ? { ...message, files } : message
    })
    if (localIds.length === 0) {
      return false
    }
    sessionPort.update(sessionId, (current) => ({ ...current, messages }))
    localIds.forEach(host.uploads.cancelUpload)
    sessionPort.persist(sessionId)
    return true
  }

  const streamReply = async (
    sessionId: string,
    initial: AssistantMessage,
    request: ReplyRequest
  ) => {
    const epoch = sessionPort.getHistoryEpoch()
    const controller = new AbortController()
    sessionPort.setStreaming(sessionId, controller)
    host.log.publish<ReplyLifecycleChanged>({
      type: 'ReplyLifecycleChanged',
      sessionId,
      messageId: initial.id,
      phase: 'started',
    })

    let reply = initial
    let settledByRoundLimit = false
    let lastTurnContext: {
      model: ChatModel
      system: string
      tools: CreateMessageRequest['tools']
      history: Message[]
      question: UserMessage
      continueReply?: AssistantMessage
      declaredClientNames: ReadonlySet<string>
      deferredTools: boolean
      deferredToolsContext?: string
      inlineBlobs?: ReadonlyMap<string, InlineAttachmentData>
    } | null = null
    let frame = 0
    const cancelScheduledFrame = () => {
      if (frame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
      }
      frame = 0
    }
    const flush = () => {
      cancelScheduledFrame()
      sessionPort.updateReply(sessionId, reply)
    }
    const scheduleFlush = () => {
      if (
        typeof requestAnimationFrame !== 'function' ||
        (typeof document !== 'undefined' && document.visibilityState === 'hidden')
      ) {
        flush()
      } else {
        frame ||= requestAnimationFrame(flush)
      }
    }
    sessionPort.registerFlush(sessionId, flush)

    const toolRoundLimit = Math.max(1, host.params.toolRoundLimit || DEFAULT_TOOL_ROUND_LIMIT)
    let toolRound =
      !request.continueReply && initial.blocks.some((block) => block.type === 'tool_use') ? 1 : 0

    const readCapState = (capabilityId: string) => {
      const map = reply.capabilityState
      return map && Object.hasOwn(map, capabilityId) ? map[capabilityId] : undefined
    }

    const writeCapState = (
      capabilityId: string,
      next: unknown,
      options?: { readonly persist?: boolean }
    ) => {
      reply = {
        ...reply,
        capabilityState: {
          ...reply.capabilityState,
          [capabilityId]: next,
        },
      }
      if (options?.persist !== false) {
        flush()
        sessionPort.persist(sessionId)
      } else {
        scheduleFlush()
      }
    }

    const settleTurnHooks = (reason: 'done' | 'user' | 'interrupted' | 'roundLimit') => {
      const enabledCapabilities = initial.enabledCapabilities ?? {}
      for (const { capabilityId, hooks } of host.tools.turnHooks) {
        hooks.onTurnSettled?.({
          sessionId,
          replyId: reply.id,
          reason,
          readReplyState: () => readCapState(capabilityId),
          writeReplyState: (next, opts) => writeCapState(capabilityId, next, opts),
          enabledCapabilities,
        })
      }
    }

    const uploadToolImages = async () => {
      const attachmentPort = host.provider.attachments
      if (!attachmentPort) {
        return
      }
      for (const block of pickImageResults(reply.blocks)) {
        const images = block.images ?? []
        const ids = [...(block.imageFileIds ?? [])]
        if (images.every((_, index) => ids[index] !== undefined)) {
          continue
        }
        for (const [index, image] of images.entries()) {
          if (ids[index] !== undefined) {
            continue
          }
          try {
            const name = `tool-output-${block.tool_use_id}-${index + 1}.jpg`
            const file = dataUrlToFile(image, name)
            ids[index] = await attachmentPort.upload(
              {
                id: `${block.tool_use_id}-${index + 1}`,
                blob: file,
                name,
                mimeType: file.type || 'image/jpeg',
                isImage: true,
              },
              controller.signal
            )
          } catch (error) {
            if (controller.signal.aborted) {
              throw error
            }
            ids[index] = null
          }
        }
        reply = {
          ...reply,
          blocks: reply.blocks.map((item) =>
            item === block ? { ...block, imageFileIds: ids } : item
          ),
        }
        flush()
      }
    }

    const runToolCalls = async (
      calls: ToolCallPart[],
      batchStopReason: AssistantMessage['stopReason']
    ) => {
      const wasTruncated = batchStopReason === 'max_tokens'
      const maxParallel = Math.max(1, host.params.maxParallelReadCalls)
      // Snapshot the end of the last completed tool round BEFORE executing this batch so forked
      // subagents see only balanced prior rounds and never unmatched `tool_use` blocks.
      let completedRoundEnd = 0
      for (let idx = reply.blocks.length - 1; idx >= 0; idx -= 1) {
        if (reply.blocks[idx]?.type === 'tool_result') {
          completedRoundEnd = idx + 1
          break
        }
      }
      const replyBeforeBatch: AssistantMessage = {
        ...reply,
        blocks: reply.blocks.slice(0, completedRoundEnd),
      }
      const effectiveEnabled = host.tools.resolveEnabledCapabilities(
        initial.enabledCapabilities ?? {}
      )
      const updateResult = (callId: string, patch: Partial<ToolResultPart>) => {
        reply = {
          ...reply,
          blocks: reply.blocks.map((block) =>
            block.type === 'tool_result' && block.tool_use_id === callId
              ? { ...block, ...patch }
              : block
          ),
        }
        flush()
      }

      const executeCall = async (
        call: ToolCallPart,
        formatters?: Map<string, (urlToIndex: ReadonlyMap<string, number>) => string>
      ) => {
        const startedAt = Date.now()
        const capabilityId = host.tools.capabilityIdOf(call.name) ?? undefined
        if (hasMalformedToolInput(call)) {
          reply = {
            ...reply,
            blocks: [
              ...reply.blocks,
              {
                type: 'tool_result',
                tool_use_id: call.id,
                ...(capabilityId ? { capability: capabilityId } : {}),
                content: malformedToolCallError(call.name, wasTruncated),
                status: 'error',
                durationMs: 0,
                startedAt,
              },
            ],
          }
          flush()
          sessionPort.persist(sessionId)
          return
        }
        const initialProgress = host.tools.initialProgressOf(call.name)
        reply = {
          ...reply,
          blocks: [
            ...reply.blocks,
            {
              type: 'tool_result',
              tool_use_id: call.id,
              ...(capabilityId ? { capability: capabilityId } : {}),
              content: '',
              status: 'running',
              ...(initialProgress ? { progress: initialProgress } : {}),
              startedAt,
            },
          ],
        }
        flush()

        const effectiveCapId = capabilityId ?? call.name
        const currentEnv = resolveEnvironmentContext(reply)
        const activeModel = lastTurnContext?.model ?? initial.model ?? host.provider.defaultModel
        const activeDeferredSupported =
          lastTurnContext?.deferredTools ??
          Boolean(host.provider.modelSpec(activeModel).capabilities.deferredTools)
        const activeDeclaredTools =
          lastTurnContext?.tools ??
          host.tools.declare({
            questionText: request.question.content,
            enabledCapabilities: effectiveEnabled,
            deferredSupported: activeDeferredSupported,
          })
        const activeDeclaredNames =
          lastTurnContext?.declaredClientNames ??
          new Set(activeDeclaredTools.map((tool) => tool.name))
        const activeHistory = lastTurnContext?.history ?? request.history
        const activeCheckpointForRun = findActiveCheckpoint(
          activeHistory,
          sessionPort.get(sessionId)?.checkpoints,
          reply.blocks.length > 0 ? reply.id : undefined
        )
        const alreadyLoadedToolNames = collectLoadedToolsInWindow(
          activeHistory,
          activeCheckpointForRun,
          reply
        )
        const outcome: ToolRunResult & { readonly capabilityId?: string } = await host.tools.run(
          call,
          {
            sessionId,
            replyId: reply.id,
            signal: controller.signal,
            caller: { kind: 'reply' },
            ...(call.inputJson !== undefined ? { inputJson: call.inputJson } : {}),
            citedUrls: collectCitedUrls(reply.blocks),
            isActive: () => sessionPort.getActiveSessionId() === sessionId,
            onProgress: (progress) => updateResult(call.id, { progress }),
            readReplyState: <T = unknown>() => readCapState(effectiveCapId) as T | undefined,
            writeReplyState: (next, opts) => writeCapState(effectiveCapId, next, opts),
            ...(currentEnv ? { environmentContext: currentEnv } : {}),
            declaredToolNames: activeDeclaredNames,
            declaredTools: activeDeclaredTools,
            alreadyLoadedToolNames,
            enabledCapabilities: effectiveEnabled,
            forkMessages: () => {
              const history = activeHistory
              const activeCheckpoint = findActiveCheckpoint(
                history,
                sessionPort.get(sessionId)?.checkpoints,
                replyBeforeBatch.blocks.length > 0 ? replyBeforeBatch.id : undefined
              )
              return toRequestMessages(history, lastTurnContext?.question ?? request.question, {
                checkpoint: activeCheckpoint ?? undefined,
                continueReply:
                  replyBeforeBatch.blocks.length > 0 ? undefined : lastTurnContext?.continueReply,
                environmentContext: currentEnv,
                deferredToolsContext:
                  lastTurnContext?.deferredToolsContext ?? reply.deferredToolsContext,
                deferredTools: activeDeferredSupported,
                inProgress: replyBeforeBatch.blocks.length > 0 ? replyBeforeBatch : undefined,
                includeInProgressThinking: false,
                clientTools: activeDeclaredNames,
                declaredToolNames: activeDeclaredNames,
                providerId: host.provider.id,
                inlineBlobs: lastTurnContext?.inlineBlobs,
                inlineToolImages: !host.provider.attachments,
              })
            },
          }
        )

        if (formatters && outcome.formatContentWithCitations) {
          formatters.set(call.id, outcome.formatContentWithCitations)
        }

        const resolvedCapability = outcome.capabilityId ?? capabilityId
        updateResult(call.id, {
          ...(resolvedCapability ? { capability: resolvedCapability } : {}),
          content: outcome.content,
          status: outcome.status,
          durationMs: outcome.durationMs ?? Date.now() - startedAt,
          ...(outcome.images ? { images: outcome.images } : {}),
          ...(outcome.previewImages ? { previewImages: outcome.previewImages } : {}),
          ...(outcome.files ? { files: outcome.files } : {}),
          ...(outcome.sources ? { sources: outcome.sources } : {}),
          ...(outcome.frontStageNote ? { frontStageNote: outcome.frontStageNote } : {}),
          ...(outcome.loadedTools && outcome.loadedTools.length > 0
            ? { loadedTools: [...outcome.loadedTools] }
            : {}),
          ...(outcome.payload !== undefined ? { payload: outcome.payload } : {}),
        })
        sessionPort.persist(sessionId)

        if (outcome.files && outcome.files.length > 0) {
          sessionPort.publishFiles(sessionId)
          const isActiveSession = sessionPort.getActiveSessionId() === sessionId
          for (const file of outcome.files) {
            const descriptor: SessionFileDescriptor = {
              kind: 'delivered',
              fileId: file.id,
              name: file.name,
              size: file.size,
              mimeType: file.mimeType,
              ...(file.path ? { path: file.path } : {}),
              ...(file.title ? { title: file.title } : {}),
              ...(file.version !== undefined ? { version: file.version } : {}),
              ...((file.producer ?? resolvedCapability)
                ? { producer: file.producer ?? resolvedCapability }
                : {}),
              producedByTool: call.name,
              messageId: reply.id,
              createdAt: reply.createdAt,
            }
            host.log.publish<ToolFileDelivered>({
              type: 'ToolFileDelivered',
              sessionId,
              messageId: reply.id,
              file: descriptor,
              isActiveSession,
            })
          }
        }
      }

      const isConcurrentRead = (call: ToolCallPart) => host.tools.effectOf(call.name) === 'read'

      for (let i = 0; i < calls.length; ) {
        if (controller.signal.aborted) {
          return
        }
        const first = calls[i]
        if (!first) {
          break
        }
        if (!isConcurrentRead(first)) {
          await executeCall(first)
          i += 1
          continue
        }
        let end = i + 1
        while (end < calls.length && isConcurrentRead(calls[end])) {
          end += 1
        }
        const segment = calls.slice(i, end)
        i = end
        const baseCitedUrls = segment.length > 1 ? collectCitedUrls(reply.blocks) : null
        const formatters = new Map<string, (urlToIndex: ReadonlyMap<string, number>) => string>()
        let cursor = 0
        const workerCount = Math.min(maxParallel, segment.length)
        const worker = async () => {
          while (!controller.signal.aborted) {
            const nextIndex = cursor
            if (nextIndex >= segment.length) {
              return
            }
            cursor += 1
            await executeCall(segment[nextIndex], baseCitedUrls ? formatters : undefined)
          }
        }
        await Promise.all(Array.from({ length: workerCount }, () => worker()))

        // Reconcile citation indices across concurrent read batches in deterministic call order.
        if (baseCitedUrls && !controller.signal.aborted) {
          const runningCited = new Map(baseCitedUrls)
          let changed = false
          for (const call of segment) {
            const block = reply.blocks.find(
              (b): b is ToolResultPart => b.type === 'tool_result' && b.tool_use_id === call.id
            )
            if (!block) {
              continue
            }
            for (const source of block.sources ?? []) {
              const url = source.url.trim()
              if (url && !runningCited.has(url)) {
                runningCited.set(url, runningCited.size + 1)
              }
            }
            const formatter = formatters.get(call.id)
            if (formatter) {
              const rewritten = formatter(runningCited)
              if (rewritten !== block.content) {
                updateResult(call.id, { content: rewritten })
                changed = true
              }
            }
          }
          if (changed) {
            sessionPort.persist(sessionId)
          }
        }
      }
    }

    const performCompaction = async (args: {
      readonly trigger: CompactionTrigger
      readonly model: ChatModel
      readonly system: string
      readonly tools: CreateMessageRequest['tools']
      readonly history: Message[]
      readonly question: UserMessage
      readonly inProgressReply?: AssistantMessage
      readonly priorCheckpoint?: CompactionCheckpoint
      readonly declaredClientNames: ReadonlySet<string>
      readonly inlineBlobs?: ReadonlyMap<string, InlineAttachmentData>
      readonly environmentContext?: string
      readonly deferredToolsContext?: string
      readonly deferredTools?: boolean
      readonly includeInProgressThinking: boolean
      readonly tokensBefore: number
    }) => {
      const policy = computeCompactionPolicy(host.provider.modelSpec(args.model))
      sessionPort.setCompacting(sessionId, true)
      try {
        const result = await compaction.runCompaction({
          provider: host.provider,
          toolRegistry: host.tools,
          trigger: args.trigger,
          model: args.model,
          system: args.system,
          tools: args.tools,
          history: args.history,
          pendingQuestion: args.question,
          inProgressReply: args.inProgressReply,
          priorCheckpoint: args.priorCheckpoint,
          declaredClientNames: args.declaredClientNames,
          providerId: host.provider.id,
          inlineBlobs: args.inlineBlobs,
          inlineToolImages: !host.provider.attachments,
          environmentContext: args.environmentContext,
          deferredToolsContext: args.deferredToolsContext,
          deferredTools: args.deferredTools,
          includeInProgressThinking: args.includeInProgressThinking,
          tokensBefore: args.tokensBefore,
          policy,
          signal: controller.signal,
          newId: host.newId,
        })
        if (result.kind === 'compacted') {
          sessionPort.appendCheckpoint(sessionId, result.checkpoint)
        }
        return result
      } finally {
        sessionPort.setCompacting(sessionId, false)
      }
    }

    let networkRetries = 0
    let lineCompactionFailed = false
    let overflowRetried = false
    let consecutiveTruncatedToolRounds = 0
    const turnCustomInstructions = host.getCustomInstructions?.() ?? ''
    try {
      for (let attempt = 0; ; attempt += 1) {
        let preparing = true
        let receivedContent = false
        let tracer: ReturnType<typeof createStreamTracer> | null = null
        const finishTrace = (error?: unknown) => {
          if (tracer) {
            host.onStreamTrace?.(tracer.finish(Date.now(), error))
            tracer = null
          }
        }
        try {
          const calls = pendingToolCalls(reply)
          if (calls.length > 0) {
            if (toolRound >= toolRoundLimit) {
              settledByRoundLimit = true
              reply = settleReply(reply, 'error', Date.now(), {
                kind: 'protocol',
                message: `Stopped after ${toolRoundLimit} rounds of tool calls in one reply.`,
              })
              break
            }
            const batchStopReason = reply.stopReason
            const hadMaxTokensTruncation =
              batchStopReason === 'max_tokens' && calls.some(hasMalformedToolInput)
            toolRound += 1
            await runToolCalls(calls, batchStopReason)
            if (controller.signal.aborted) {
              reply = settleReply(reply, 'stopped', Date.now())
              break
            }
            sessionPort.persist(sessionId)
            consecutiveTruncatedToolRounds = hadMaxTokensTruncation
              ? consecutiveTruncatedToolRounds + 1
              : 0
            if (consecutiveTruncatedToolRounds >= MAX_CONSECUTIVE_TRUNCATED_TOOL_ROUNDS) {
              reply = settleReply(reply, 'error', Date.now(), {
                kind: 'protocol',
                message: 'Stopped after repeated truncated tool calls at the output token limit.',
              })
              break
            }
          }
          reply = { ...reply, stopReason: undefined, stopDetails: undefined }
          const prepared = await prepareFiles(sessionId, request, controller.signal)
          preparing = false
          const currentLocale = host.getLocale()
          const environmentContext = prepared.continueReply
            ? resolveEnvironmentContext(prepared.continueReply)
            : (resolveEnvironmentContext(reply) ??
              createEnvironmentContext({
                locale: currentLocale,
                locationLabel: host.getLocationLabel(currentLocale),
                extraLines: host.getEnvironmentDetails?.(sessionId),
              }))
          const model = initial.model ?? host.provider.defaultModel
          const modelSpec = host.provider.modelSpec(model)
          const deferredSupported = Boolean(modelSpec.capabilities.deferredTools)
          const enabledCapabilities = initial.enabledCapabilities ?? {}
          const declaredTools = host.tools.declare({
            questionText: prepared.question.content,
            enabledCapabilities,
            deferredSupported,
          })
          const declaredClientNames = new Set(declaredTools.map((tool) => tool.name))

          let deferredToolsContext: string | undefined
          if (deferredSupported) {
            if (toolRound > 0 && reply.deferredToolsContext !== undefined) {
              deferredToolsContext = reply.deferredToolsContext
            } else if (prepared.continueReply?.deferredToolsContext !== undefined) {
              deferredToolsContext = prepared.continueReply.deferredToolsContext
            } else {
              const manifest = host.tools.formatDeferredManifest(declaredTools) ?? ''
              if (manifest || historyHadDeferredTools(prepared.history)) {
                deferredToolsContext = manifest
              }
            }
          }

          reply = {
            ...reply,
            model,
            provider: reply.provider ?? host.provider.id,
            ...(environmentContext ? { environmentContext } : {}),
            ...(deferredToolsContext !== undefined ? { deferredToolsContext } : {}),
          }
          sessionPort.updateReply(sessionId, reply)
          sessionPort.persist(sessionId)
          if (toolRound > 0) {
            await uploadToolImages()
          }
          const system = buildReplySystemPrompt(
            SYSTEM_PROMPT,
            host.tools.instructions(declaredClientNames, 'reply', enabledCapabilities),
            turnCustomInstructions
          )
          const includeInProgressThinking =
            Boolean(initial.thinking) &&
            (reply.provider ?? host.provider.id) === host.provider.id &&
            (reply.model ?? model) === model
          const buildMessages = (checkpoint: CompactionCheckpoint | null) =>
            toRequestMessages(prepared.history, prepared.question, {
              checkpoint: checkpoint ?? undefined,
              continueReply: toolRound > 0 ? undefined : prepared.continueReply,
              environmentContext,
              deferredToolsContext,
              deferredTools: deferredSupported,
              inProgress: toolRound > 0 ? reply : undefined,
              includeInProgressThinking,
              clientTools: declaredClientNames,
              declaredToolNames: declaredClientNames,
              providerId: host.provider.id,
              inlineBlobs: prepared.inlineBlobs,
              inlineToolImages: !host.provider.attachments,
            })

          const checkpoints = sessionPort.get(sessionId)?.checkpoints
          let activeCheckpoint = findActiveCheckpoint(
            prepared.history,
            checkpoints,
            toolRound > 0 ? reply.id : undefined
          )
          let messages = buildMessages(activeCheckpoint)

          const policy = computeCompactionPolicy(modelSpec)
          const systemOverheadTokens = compaction.estimateMessagesTokens([], system, declaredTools)
          const wireEstimate = compaction.estimateMessagesTokens(messages, system, declaredTools)
          const sessionEstimate = compaction.estimateSessionContext({
            visibleMessages: [...prepared.history, prepared.question],
            checkpoints,
            modelSpec,
            inProgressReply: toolRound > 0 ? reply : undefined,
            systemOverheadTokens,
          })
          const estimatedTokens = Math.max(wireEstimate, sessionEstimate.tokens)
          const preTrigger = selectCompactionTrigger(
            estimatedTokens,
            policy,
            toolRound > 0 ? 'betweenRounds' : 'turnStart',
            lineCompactionFailed
          )
          const hasCompactableHistory =
            toolRound > 0
              ? reply.blocks.length > 0 || getContextRounds(prepared.history).length > 0
              : getContextRounds(prepared.history).length > 0

          if (preTrigger && hasCompactableHistory) {
            const compResult = await performCompaction({
              trigger: preTrigger,
              model,
              system,
              tools: declaredTools,
              history: prepared.history,
              question: prepared.question,
              inProgressReply: toolRound > 0 ? reply : undefined,
              priorCheckpoint: activeCheckpoint ?? undefined,
              declaredClientNames,
              inlineBlobs: prepared.inlineBlobs,
              environmentContext,
              deferredToolsContext,
              deferredTools: deferredSupported,
              includeInProgressThinking,
              tokensBefore: estimatedTokens,
            })
            if (compResult.kind === 'cancelled' || controller.signal.aborted) {
              reply = settleReply(reply, 'stopped', Date.now())
              break
            }
            if (compResult.kind === 'compacted') {
              activeCheckpoint = compResult.checkpoint
              messages = buildMessages(activeCheckpoint)
            } else if (compResult.kind === 'failed') {
              if (preTrigger === 'fit') {
                reply = settleReply(reply, 'error', Date.now(), {
                  kind: 'protocol',
                  message: compResult.reason,
                  localMessage: { key: 'compactionFitFailed' },
                })
                break
              }
              lineCompactionFailed = true
              sessionPort.notifyCompactionNotice('compactionNoticeFailedContinuing')
            }
          }

          if (host.onStreamTrace) {
            tracer = createStreamTracer(toolRound, Date.now())
          }
          lastTurnContext = {
            model,
            system,
            tools: declaredTools,
            history: prepared.history,
            question: prepared.question,
            continueReply: toolRound === 0 ? prepared.continueReply : undefined,
            declaredClientNames,
            deferredTools: deferredSupported,
            ...(deferredToolsContext !== undefined ? { deferredToolsContext } : {}),
            inlineBlobs: prepared.inlineBlobs,
          }
          const resolvedEffort = resolveReasoningLevel(
            modelSpec,
            host.getReasoningEffort?.() ?? DEFAULT_REASONING_EFFORT
          )
          const thinkingPayload: CreateMessageRequest['thinking'] =
            !initial.thinking || !resolvedEffort || resolvedEffort.level.kind === 'off'
              ? { type: 'disabled' }
              : resolvedEffort.level.kind === 'effort'
                ? { type: 'enabled', effort: resolvedEffort.level.value }
                : resolvedEffort.level.kind === 'budget'
                  ? { type: 'enabled', budget_tokens: resolvedEffort.level.tokens }
                  : { type: 'enabled' }
          const events = host.provider.streamMessage(
            {
              model,
              system,
              messages,
              thinking: thinkingPayload,
              tools: declaredTools,
            },
            controller.signal
          )
          const blockIndexes = new Map<number, number>()
          try {
            for await (const event of events) {
              tracer?.record(event, Date.now())
              receivedContent ||= event.type === 'content_block_start'
              reply = applyEvent(reply, event, Date.now(), blockIndexes)
              scheduleFlush()
            }
          } catch (error) {
            if (!(error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason)) {
              throw error
            }
            finishTrace(error)
          }
          finishTrace()
          if (reply.stopReason !== 'refusal' && pendingToolCalls(reply).length > 0) {
            attempt = -1
            continue
          }
          // Let capability turn hooks request a synthetic continuation call (e.g. auto-wait for running subagents).
          if (reply.stopReason !== 'refusal') {
            let syntheticCall: ToolCallPart | null = null
            for (const { capabilityId, hooks } of host.tools.turnHooks) {
              const hookRes = hooks.onTurnEndWithoutToolCalls?.({
                sessionId,
                replyId: reply.id,
                readReplyState: () => readCapState(capabilityId),
                writeReplyState: (next, opts) => writeCapState(capabilityId, next, opts),
              })
              if (hookRes?.syntheticCall) {
                syntheticCall = {
                  type: 'tool_use',
                  id: hookRes.syntheticCall.id,
                  name: hookRes.syntheticCall.name,
                  input: hookRes.syntheticCall.input,
                  ...(hookRes.syntheticCall.inputJson !== undefined
                    ? { inputJson: hookRes.syntheticCall.inputJson }
                    : {}),
                }
                break
              }
            }
            if (syntheticCall) {
              if (toolRound >= toolRoundLimit) {
                settledByRoundLimit = true
                reply = settleReply(reply, 'error', Date.now(), {
                  kind: 'protocol',
                  message: `Stopped after ${toolRoundLimit} rounds of tool calls in one reply.`,
                })
                break
              }
              reply = {
                ...reply,
                blocks: [...reply.blocks, syntheticCall],
              }
              flush()
              attempt = -1
              continue
            }
          }
          reply = settleReply(reply, 'done', Date.now())
          break
        } catch (error) {
          finishTrace(error)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          if (preparing) {
            reply = settleReply(reply, 'error', Date.now(), {
              kind: 'upload',
              message: '',
              localMessage: describeUploadError(error, host.provider),
              retryable: isRetryableApiError(error),
            })
            break
          }
          if (
            attempt < host.params.fileReuploadLimit &&
            !receivedContent &&
            reuploadInvalidatedFiles(sessionId, request, error)
          ) {
            await waitForRetry(attempt, controller.signal)
            if (controller.signal.aborted) {
              reply = settleReply(reply, 'stopped', Date.now())
              break
            }
            continue
          }
          if (
            error instanceof ApiError &&
            error.kind === 'network' &&
            !receivedContent &&
            networkRetries < host.params.networkRetryLimit
          ) {
            await waitForRetry(networkRetries, controller.signal)
            networkRetries += 1
            if (controller.signal.aborted) {
              reply = settleReply(reply, 'stopped', Date.now())
              break
            }
            attempt -= 1
            continue
          }
          const errorCondition = host.provider.classifyError(error)
          if (
            !receivedContent &&
            !overflowRetried &&
            lastTurnContext &&
            (errorCondition === 'contextOverflow' || errorCondition === 'payloadTooLarge')
          ) {
            overflowRetried = true
            const hasCompactable =
              toolRound > 0
                ? reply.blocks.length > 0 || getContextRounds(lastTurnContext.history).length > 0
                : getContextRounds(lastTurnContext.history).length > 0
            if (hasCompactable) {
              const priorCheckpoint = findActiveCheckpoint(
                lastTurnContext.history,
                sessionPort.get(sessionId)?.checkpoints,
                toolRound > 0 ? reply.id : undefined
              )
              const policy = computeCompactionPolicy(host.provider.modelSpec(lastTurnContext.model))
              const estimatedBefore = Math.max(
                policy.ceiling,
                compaction.estimateMessagesTokens(
                  toRequestMessages(lastTurnContext.history, lastTurnContext.question, {
                    checkpoint: priorCheckpoint ?? undefined,
                    environmentContext: resolveEnvironmentContext(reply),
                    deferredToolsContext: lastTurnContext.deferredToolsContext,
                    deferredTools: lastTurnContext.deferredTools,
                    inProgress: toolRound > 0 ? reply : undefined,
                    clientTools: lastTurnContext.declaredClientNames,
                    declaredToolNames: lastTurnContext.declaredClientNames,
                    providerId: host.provider.id,
                    inlineBlobs: lastTurnContext.inlineBlobs,
                    inlineToolImages: !host.provider.attachments,
                  }),
                  lastTurnContext.system,
                  lastTurnContext.tools
                )
              )
              const compResult = await performCompaction({
                trigger: 'overflow',
                model: lastTurnContext.model,
                system: lastTurnContext.system,
                tools: lastTurnContext.tools,
                history: lastTurnContext.history,
                question: lastTurnContext.question,
                inProgressReply: toolRound > 0 ? reply : undefined,
                priorCheckpoint: priorCheckpoint ?? undefined,
                declaredClientNames: lastTurnContext.declaredClientNames,
                inlineBlobs: lastTurnContext.inlineBlobs,
                environmentContext: resolveEnvironmentContext(reply),
                deferredToolsContext: lastTurnContext.deferredToolsContext,
                deferredTools: lastTurnContext.deferredTools,
                includeInProgressThinking:
                  Boolean(initial.thinking) &&
                  (reply.provider ?? host.provider.id) === host.provider.id &&
                  (reply.model ?? lastTurnContext.model) === lastTurnContext.model,
                tokensBefore: estimatedBefore,
              })
              if (compResult.kind === 'cancelled' || controller.signal.aborted) {
                reply = settleReply(reply, 'stopped', Date.now())
                break
              }
              if (compResult.kind === 'compacted') {
                attempt -= 1
                continue
              }
            }
          }
          if (error instanceof ApiError) {
            reply = settleReply(reply, 'error', Date.now(), {
              kind: error.kind,
              message: error.message,
              status: error.status,
              localMessage: error.localMessage,
            })
          } else {
            reply = settleReply(reply, 'error', Date.now(), {
              kind: 'protocol',
              message: error instanceof Error ? error.message : String(error),
            })
          }
          break
        }
      }
    } finally {
      const reason = settledByRoundLimit
        ? 'roundLimit'
        : reply.status === 'done'
          ? 'done'
          : controller.signal.aborted
            ? 'user'
            : 'interrupted'
      settleTurnHooks(reason)
      sessionPort.registerFlush(sessionId, null)
      cancelScheduledFrame()
      sessionPort.updateReply(sessionId, reply)
      sessionPort.setCompacting(sessionId, false)
      sessionPort.setStreaming(sessionId, null)
      sessionPort.persist(sessionId)
      host.log.publish<ReplyLifecycleChanged>({
        type: 'ReplyLifecycleChanged',
        sessionId,
        messageId: reply.id,
        phase: 'settled',
      })
      if (
        reply.status === 'done' &&
        reply.stopReason !== 'refusal' &&
        !controller.signal.aborted &&
        lastTurnContext
      ) {
        sessionPort.onAutoTitle({ sessionId, epoch, reply, ...lastTurnContext })
      }
    }
  }

  return { streamReply }
}
