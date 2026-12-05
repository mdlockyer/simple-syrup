import { IconBrowseOutline16, IconButton } from '@simple-syrup/lib-ui'
import type { PanelSlot } from '@simple-syrup/spine/ports'
import { useMemo, type ComponentType } from 'react'
import {
  collectWorkspaceArtifacts,
  workspaceMessages,
  type FileRecord,
} from '../../kernel/index.js'
import headerToggleStyles from './HeaderToggle.module.css'
import type { PreviewState } from './state.js'

export type HeaderToggleDeps = {
  readonly panel: PanelSlot
  readonly state: PreviewState
  readonly useSessionFiles: (sessionId: string | null) => readonly FileRecord[]
}

export const createHeaderToggle = ({
  panel,
  state,
  useSessionFiles,
}: HeaderToggleDeps): ComponentType<{ readonly sessionId: string }> => {
  const HeaderToggle: ComponentType<{ readonly sessionId: string }> = ({ sessionId }) => {
    const t = workspaceMessages.useTranslate()
    const records = useSessionFiles(sessionId)
    const sessionPreview = state.usePreviewStore((current) =>
      state.getSessionPreview(current, sessionId)
    )
    const open = panel.useLayout(() => panel.isOpen(sessionId))
    const artifactKeys = useMemo(
      () => collectWorkspaceArtifacts(records).map((item) => item.key),
      [records]
    )
    const visible = artifactKeys.length > 0 || sessionPreview.uploadKeys.length > 0
    if (!visible) {
      return null
    }
    return (
      <IconButton
        size="m"
        tone="primary"
        className={open ? headerToggleStyles.active : undefined}
        icon={<IconBrowseOutline16 />}
        tooltip={t(open ? 'previewClosePanel' : 'previewOpenPanel')}
        tooltipPlacement="bottom"
        aria-pressed={open}
        onClick={() => state.togglePreviewPanel(sessionId, artifactKeys)}
      />
    )
  }
  return HeaderToggle
}
