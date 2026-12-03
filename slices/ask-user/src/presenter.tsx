import { IconCheckedOutline14 } from '@simple-syrup/lib-ui'
import type {
  ActivityStepDetailProps,
  ArchiveFragment,
  ToolCallRecord,
  ToolResultRecord,
  ToolStepPresenter,
} from '@simple-syrup/lib-tools'
import type { AskActionMeta } from './askUser.js'
import { askUserMessages } from './messages.js'
import styles from './AskActivity.module.css'

const readAskMeta = (result: ToolResultRecord | undefined): AskActionMeta | null => {
  const payload = result?.payload
  if (
    payload &&
    typeof payload === 'object' &&
    'status' in payload &&
    'items' in payload &&
    Array.isArray((payload as { items?: unknown }).items)
  ) {
    return payload as AskActionMeta
  }
  return null
}

const fence = (lang: string, body: string) => {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const marks = '`'.repeat(longest + 1)
  return `${marks}${lang}\n${body}\n${marks}`
}

export const serializeAskForArchive = (
  _call: ToolCallRecord,
  result: ToolResultRecord | undefined
): readonly ArchiveFragment[] => {
  const ask = readAskMeta(result)
  if (ask?.status === 'answered') {
    const lines = ask.items.map((item) => {
      const val = Array.isArray(item.answer)
        ? item.answer.join(', ')
        : (item.answer ?? '(unanswered)')
      return `${item.header}: ${val}`
    })
    return [{ type: 'MARKDOWN', content: fence('text', lines.join('\n')), separate: true }]
  }
  if (ask?.status === 'skipped') {
    return [
      {
        type: 'MARKDOWN',
        content: fence('text', '[Skipped clarifying questions]'),
        separate: true,
      },
    ]
  }
  return []
}

const AskStepDetail = ({ entry }: ActivityStepDetailProps) => {
  const ask = readAskMeta(entry.result)
  if (ask?.status !== 'answered' || ask.items.length === 0) {
    return null
  }
  return (
    <div className={styles.items}>
      {ask.items.map((item) => (
        <div key={item.id} className={styles.item}>
          <span className={styles.icon} aria-hidden="true">
            <IconCheckedOutline14 />
          </span>
          <span className={styles.label}>{item.header}:</span>
          <span className={styles.value}>
            {Array.isArray(item.answer) ? item.answer.join(', ') : (item.answer ?? '—')}
          </span>
        </div>
      ))}
    </div>
  )
}

export const askUserPresenter: ToolStepPresenter = {
  summarize: (_call, result, { streaming, locale }) => {
    const ask = readAskMeta(result)
    const running = !result || result.status === 'running'
    const failed = !running && result.status !== 'ok'
    const titleText = running
      ? askUserMessages.translate(locale, 'askWaiting')
      : ask?.status === 'skipped'
        ? askUserMessages.translate(locale, 'askSkipped')
        : askUserMessages.translate(locale, 'askAnswered')
    const meta = running
      ? undefined
      : ask?.status === 'skipped'
        ? askUserMessages.translate(locale, 'askSkippedShort')
        : askUserMessages.translate(locale, 'askAnswered')
    return {
      lane: 'ask',
      icon: <IconCheckedOutline14 />,
      liveVerb: askUserMessages.translate(locale, 'askWaiting'),
      detail: titleText,
      ...(meta ? { meta } : {}),
      hasDetail: Boolean(ask?.status === 'answered' && ask.items.length > 0),
      waitingForUser: running && streaming,
      stillRunning: running && streaming,
      failed,
    }
  },
  renderStepDetail: AskStepDetail,
}
