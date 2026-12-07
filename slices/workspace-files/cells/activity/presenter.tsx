import {
  Banner,
  Button,
  IconBrowseOutline16,
  IconChevronRightOutline14,
} from '@simple-syrup/lib-ui'
import type {
  ActivityStepDetailProps,
  ToolCallRecord,
  ToolResultRecord,
  ToolStepPresenter,
} from '@simple-syrup/lib-tools'
import {
  EDIT_FILE_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  PREVIEW_SCREENSHOT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  workspaceMessages,
} from '../../kernel/index.js'
import styles from './FileActivity.module.css'

type FileActionPayload = {
  readonly tool:
    | 'write_file'
    | 'present_file'
    | 'edit_file'
    | 'read_file'
    | 'list_files'
    | 'preview_screenshot'
  readonly path: string
  readonly title?: string
  readonly version?: number
}

const readAction = (
  call: ToolCallRecord,
  result: ToolResultRecord | undefined
): FileActionPayload => {
  const payload = result?.payload
  if (payload && typeof payload === 'object' && 'path' in payload) {
    return payload as FileActionPayload
  }
  const input =
    call.input && typeof call.input === 'object'
      ? (call.input as { path?: unknown; title?: unknown })
      : null
  const tool =
    call.name === WRITE_FILE_TOOL_NAME
      ? 'write_file'
      : call.name === EDIT_FILE_TOOL_NAME
        ? 'edit_file'
        : call.name === READ_FILE_TOOL_NAME
          ? 'read_file'
          : call.name === LIST_FILES_TOOL_NAME
            ? 'list_files'
            : call.name === PREVIEW_SCREENSHOT_TOOL_NAME
              ? 'preview_screenshot'
              : 'present_file'
  return {
    tool,
    path: typeof input?.path === 'string' ? input.path : tool === 'list_files' ? '' : 'file',
    ...(typeof input?.title === 'string' && input.title.trim()
      ? { title: input.title.trim() }
      : {}),
  }
}

const FileStepDetail = ({ entry, sessionId, openFile }: ActivityStepDetailProps) => {
  const t = workspaceMessages.useTranslate()
  const { call, result } = entry
  const action = readAction(call, result)
  const actionLabel =
    action.tool === 'list_files'
      ? t('activityFileListed')
      : t(
          action.tool === 'write_file'
            ? 'activityFileWritten'
            : action.tool === 'edit_file'
              ? 'activityFileEdited'
              : action.tool === 'read_file'
                ? 'activityFileRead'
                : action.tool === 'preview_screenshot'
                  ? 'activityFileInspected'
                  : 'activityFilePresented',
          { path: action.title || action.path }
        )
  const fileRef = result?.files?.[0]
  const images = result?.previewImages?.length ? result.previewImages : (result?.images ?? [])
  const failed = Boolean(result && result.status !== 'ok' && result.status !== 'running')

  return (
    <div className={styles.detail}>
      <div className={styles.infoRow}>
        <span className={styles.actionLabel}>{actionLabel}</span>
        {action.version ? (
          <span className={styles.meta}>
            {t('previewVersionLabel', { version: action.version })}
          </span>
        ) : null}
      </div>
      {action.title && action.path && action.title !== action.path ? (
        <div className={styles.path}>{action.path}</div>
      ) : null}
      {images.length > 0 ? (
        <div className={styles.previewImages}>
          {images.map((src, index) => (
            <img
              key={`${call.id}-img-${index}`}
              src={src}
              alt={action.title || action.path}
              className={styles.previewImage}
            />
          ))}
        </div>
      ) : null}
      {failed && result?.content?.trim() ? (
        <Banner tone="error" compact role="note">
          <div className={styles.errorText}>{result.content.trim()}</div>
        </Banner>
      ) : null}
      {fileRef && sessionId && openFile ? (
        <div className={styles.actions}>
          <Button
            variant="ghost"
            size="s"
            trailingIcon={<IconChevronRightOutline14 />}
            onClick={() => openFile(sessionId, fileRef)}
          >
            {t('activityFileOpenPreview')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export const workspaceFilesPresenter: ToolStepPresenter = {
  summarize: (call, result, { streaming, locale }) => {
    const action = readAction(call, result)
    const running = !result || result.status === 'running'
    const version = action.version
      ? workspaceMessages.translate(locale, 'previewVersionLabel', { version: action.version })
      : undefined
    return {
      lane: 'files',
      icon: <IconBrowseOutline16 />,
      liveVerb: workspaceMessages.translate(locale, 'activityFileWorking'),
      detail:
        action.tool === 'list_files'
          ? workspaceMessages.translate(locale, 'activityFileListed')
          : action.title || action.path,
      ...(version ? { meta: version } : {}),
      hasDetail: true,
      stillRunning: running && streaming,
      failed: !running && result.status !== 'ok',
      tally: {
        key: 'files',
        count: 1,
        label: (count) =>
          workspaceMessages.translate(
            locale,
            count === 1 ? 'activityFileCountOne' : 'activityFileCountMany',
            {
              count,
            }
          ),
      },
    }
  },
  renderStepDetail: FileStepDetail,
}
