import type { Locale } from '@simple-syrup/spine/i18n'
import {
  Banner,
  Button,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconThinkOutline14,
} from '@simple-syrup/lib-ui'
import type {
  ActivityStepDetailProps,
  ArchiveFragment,
  LiveTrack,
  ToolCallRecord,
  ToolResultRecord,
  ToolStepPresenter,
} from '@simple-syrup/lib-tools'
import clsx from 'clsx'
import { useState } from 'react'
import { subagentsMessages } from './messages.js'
import { POST_TOOL_NAME, STOP_SUBAGENT_TOOL_NAME, WAIT_TOOL_NAME } from './tools.js'
import {
  isSubagentsReplyState,
  type AgentRun,
  type BoardPost,
  type ChildBlock,
  type ChildToolResultBlock,
} from './types.js'
import styles from './SubagentsActivity.module.css'

const SHORT_RESULT_AUTO_OPEN_CHARS = 600

const fence = (lang: string, body: string) => {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const marks = '`'.repeat(longest + 1)
  return `${marks}${lang}\n${body}\n${marks}`
}

const firstErrorLine = (content: string | undefined): string | null => {
  if (!content) {
    return null
  }
  const line = content
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean)
  if (!line) {
    return null
  }
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}

const displayNameOf = (agent: AgentRun): string => agent.title || agent.label || agent.profile

const latestChildStepText = (blocks: readonly ChildBlock[]): string | null => {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block?.type === 'tool_use') {
      const summary =
        block.input && typeof (block.input as { summary?: unknown }).summary === 'string'
          ? (block.input as { summary: string }).summary.trim()
          : ''
      return summary || block.name
    }
  }
  return null
}

const toLiveTrack = (agent: AgentRun): LiveTrack => ({
  id: agent.runId,
  callId: agent.startedBy,
  label: displayNameOf(agent),
  detail: latestChildStepText(agent.blocks) ?? agent.summary ?? null,
  status: agent.state.status,
})

const notesForAgent = (board: readonly BoardPost[], runId: string): readonly BoardPost[] =>
  board.filter((post) => {
    if (post.author.kind === 'agent' && post.author.runId === runId) {
      return true
    }
    if (post.kind === 'direction') {
      return post.to.kind === 'all' || post.to.runId === runId
    }
    return false
  })

const statusLabelOf = (agent: AgentRun, locale?: Locale): string | undefined => {
  switch (agent.state.status) {
    case 'running':
      return subagentsMessages.translate(locale, 'statusRunning')
    case 'finished':
      return subagentsMessages.translate(locale, 'statusFinished')
    case 'exhausted':
      return subagentsMessages.translate(locale, 'statusExhausted')
    case 'stopped':
      return subagentsMessages.translate(locale, 'statusStopped')
    case 'failed':
      return undefined
  }
}

export const serializeSubagentForArchive = (
  _call: ToolCallRecord,
  result: ToolResultRecord | undefined
): readonly ArchiveFragment[] => {
  // Keep every tool result text (including wait results and board digests), omitting child transcripts.
  if (result && result.status !== 'running' && result.content.trim()) {
    return [{ type: 'MARKDOWN', content: fence('text', result.content), separate: true }]
  }
  return []
}

export type SubagentsPresenterDeps = {
  readonly cancelRun?: (sessionId: string | null, runId: string) => void
}

export const createSubagentsPresenter = (deps: SubagentsPresenterDeps = {}): ToolStepPresenter => {
  const SubagentStepDetail = ({
    sessionId,
    entry,
    streaming,
    capabilityState,
    renderMarkdown,
  }: ActivityStepDetailProps) => {
    const t = subagentsMessages.useTranslate()
    const state = isSubagentsReplyState(capabilityState) ? capabilityState : null
    const agent = state?.agents.find((a) => a.startedBy === entry.call.id) ?? null
    const resultText =
      agent && (agent.state.status === 'finished' || agent.state.status === 'exhausted')
        ? agent.state.result.content.trim()
        : ''
    const [resultOpenOverride, setResultOpenOverride] = useState<boolean | null>(null)
    const defaultResultOpen =
      resultText.length > 0 && resultText.length <= SHORT_RESULT_AUTO_OPEN_CHARS
    const resultOpen = resultOpenOverride ?? defaultResultOpen
    const [reasoningOpen, setReasoningOpen] = useState(false)

    if (!agent) {
      return null
    }

    const toolResultsById = new Map<string, ChildToolResultBlock>()
    const thinkingParts: string[] = []
    for (const block of agent.blocks) {
      if (block.type === 'tool_result') {
        toolResultsById.set(block.tool_use_id, block)
      } else if (block.type === 'thinking' && block.thinking.trim()) {
        thinkingParts.push(block.thinking.trim())
      }
    }
    const toolCalls = agent.blocks.filter((b) => b.type === 'tool_use')
    const notes = notesForAgent(state?.board ?? [], agent.runId)
    const reasoningMarkdown = thinkingParts.join('\n\n')
    const briefText = agent.taskPreview || agent.summary || ''
    const agentNamesById = new Map<string, string>(
      (state?.agents ?? []).map((item) => [item.runId, displayNameOf(item)])
    )
    const canCancel = Boolean(deps.cancelRun && streaming && agent.state.status === 'running')

    const authorLabelOf = (post: BoardPost): string => {
      if (post.author.kind === 'lead') {
        return t('boardFromLead')
      }
      return agentNamesById.get(post.author.runId) ?? post.author.runId
    }

    return (
      <div className={styles.detail}>
        {agent.context || canCancel ? (
          <div className={styles.metaBar}>
            {agent.context ? (
              <span className={styles.metaBadge}>
                {t(agent.context === 'fork' ? 'contextFork' : 'contextClean')}
              </span>
            ) : (
              <span />
            )}
            {canCancel ? (
              <Button
                variant="ghost"
                size="s"
                aria-label={t('stopActionLabel', { name: displayNameOf(agent) })}
                onClick={() => deps.cancelRun?.(sessionId, agent.runId)}
              >
                {t('stopAction')}
              </Button>
            ) : null}
          </div>
        ) : null}

        {briefText ? <div className={styles.brief}>{briefText}</div> : null}

        {toolCalls.length > 0 ? (
          <div className={styles.section}>
            <div className={styles.sectionHeading}>{t('stepsHeading')}</div>
            <div className={styles.steps}>
              {toolCalls.map((call) => {
                const summary =
                  call.input && typeof (call.input as { summary?: unknown }).summary === 'string'
                    ? (call.input as { summary: string }).summary.trim()
                    : ''
                const label = summary || call.name
                const res = toolResultsById.get(call.id)
                const isRunning = streaming && (!res || res.status === 'running')
                const isError = Boolean(res && res.status !== 'ok' && res.status !== 'running')
                const errLine = isError ? firstErrorLine(res?.content) : null
                return (
                  <div key={call.id} className={styles.stepItem}>
                    <div className={styles.stepHeader}>
                      <span className={clsx(styles.stepRow, isError && styles.stepRowError)}>
                        {label}
                      </span>
                      {isRunning ? (
                        <span className={styles.stepBadge}>{t('stepStatusRunning')}</span>
                      ) : isError ? (
                        <span className={clsx(styles.stepBadge, styles.stepBadgeError)}>
                          {t('stepStatusError')}
                        </span>
                      ) : null}
                    </div>
                    {errLine ? <div className={styles.stepErrorLine}>{errLine}</div> : null}
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {agent.state.status === 'failed' ? (
          <Banner tone="error" compact role="note">
            <div className={styles.errorText}>
              {agent.state.error.message || agent.state.error.kind}
            </div>
          </Banner>
        ) : null}

        {resultText ? (
          <div className={styles.section}>
            <button
              type="button"
              className={styles.disclosureButton}
              aria-expanded={resultOpen}
              onClick={() => setResultOpenOverride(!resultOpen)}
            >
              <span className={styles.disclosureIcon} aria-hidden="true">
                {resultOpen ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
              </span>
              <span>{t('resultHeading')}</span>
            </button>
            {resultOpen ? (
              <div className={styles.markdownBody}>
                {renderMarkdown({
                  content: resultText,
                  cacheKey: `subagent-${agent.runId}-result`,
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {reasoningMarkdown ? (
          <div className={styles.section}>
            <button
              type="button"
              className={styles.disclosureButton}
              aria-expanded={reasoningOpen}
              onClick={() => setReasoningOpen((open) => !open)}
            >
              <span className={styles.disclosureIcon} aria-hidden="true">
                {reasoningOpen ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
              </span>
              <span>{t('reasoningHeading')}</span>
            </button>
            {reasoningOpen ? (
              <div className={clsx(styles.markdownBody, styles.reasoningBody)}>
                {renderMarkdown({
                  content: reasoningMarkdown,
                  cacheKey: `subagent-${agent.runId}-reasoning`,
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {notes.length > 0 ? (
          <div className={styles.section}>
            <div className={styles.sectionHeading}>{t('boardNotes')}</div>
            <div className={styles.noteList}>
              {notes.map((post) => (
                <div key={post.id} className={styles.note}>
                  <div className={styles.noteHeader}>
                    <span className={styles.noteKind}>
                      {t(
                        post.kind === 'finding'
                          ? 'boardFinding'
                          : post.kind === 'question'
                            ? 'boardQuestion'
                            : 'boardDirection'
                      )}
                    </span>
                    <span className={styles.noteAuthor}>{authorLabelOf(post)}</span>
                  </div>
                  <span className={styles.noteBody}>
                    {post.kind === 'finding'
                      ? post.text
                      : post.kind === 'question'
                        ? `${post.question} (${t('boardAssumption', { text: post.assumption })})`
                        : post.text}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  return {
    summarize: (call, result, { streaming, capabilityState, locale }) => {
      const state = isSubagentsReplyState(capabilityState) ? capabilityState : null
      const liveTrackVerb = (count: number) =>
        subagentsMessages.translate(locale, count === 1 ? 'liveWorkingOne' : 'liveWorkingMany', {
          count,
        })
      if (
        call.name === WAIT_TOOL_NAME ||
        call.name === POST_TOOL_NAME ||
        call.name === STOP_SUBAGENT_TOOL_NAME
      ) {
        const running = !result || result.status === 'running'
        return {
          lane: 'subagents',
          liveVerb: subagentsMessages.translate(locale, 'liveWorking'),
          liveTrackVerb,
          hiddenInTimeline: true,
          stillRunning: running && streaming,
          liveTracks: state ? state.agents.map(toLiveTrack) : undefined,
          failed: !running && result.status !== 'ok',
        }
      }
      const agent = state?.agents.find((a) => a.startedBy === call.id)
      const running = agent
        ? agent.state.status === 'running'
        : !result || result.status === 'running'
      const failed = agent
        ? agent.state.status === 'failed'
        : Boolean(result && result.status !== 'ok')
      const meta = agent ? statusLabelOf(agent, locale) : undefined
      const hasResult = Boolean(
        agent &&
        (agent.state.status === 'finished' || agent.state.status === 'exhausted') &&
        agent.state.result.content.trim().length > 0
      )
      const hasDetail = Boolean(
        agent &&
        (hasResult ||
          agent.blocks.some((b) => b.type === 'tool_use' || b.type === 'thinking') ||
          agent.state.status === 'failed' ||
          Boolean(agent.taskPreview || agent.summary) ||
          notesForAgent(state?.board ?? [], agent.runId).length > 0)
      )
      return {
        lane: 'subagents',
        icon: <IconThinkOutline14 />,
        liveVerb: subagentsMessages.translate(locale, 'liveWorking'),
        liveTrackVerb,
        detail: agent ? displayNameOf(agent) : undefined,
        ...(meta ? { meta } : {}),
        hasDetail,
        stillRunning: running && streaming,
        failed,
        tally: {
          key: 'subagents',
          count: 1,
          label: (count) =>
            subagentsMessages.translate(locale, count === 1 ? 'countOne' : 'countMany', { count }),
        },
        liveTracks: state ? state.agents.map(toLiveTrack) : undefined,
      }
    },
    renderStepDetail: SubagentStepDetail,
  }
}

export const subagentsPresenter: ToolStepPresenter = createSubagentsPresenter()
