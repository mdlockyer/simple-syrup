import {
  IconCloseFill14,
  IconFolderOutline14,
  IconProjectOutline14,
  MenuRow,
  MorphMenu,
  TextField,
  handleMenuRowKey,
  hoverGlideItem,
  useHoverGlide,
} from '@simple-syrup/lib-ui'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { pythonMessages } from './messages.js'
import {
  compactPathOf,
  folderNameOf,
  splitPathLeaf,
  type ProjectSummary,
  type ResolvedWorkspace,
} from './workingDirs.js'
import styles from './WorkingDirPicker.module.css'

/** Above this many items the list gets a compact filter field (matching ModelList). */
const FILTER_THRESHOLD = 6

export type WorkingDirPickerPort = {
  readonly getVersion: () => number
  readonly subscribe: (listener: () => void) => () => void
  readonly isVisible: () => boolean
  readonly getDragPreviewDir?: () => string | null
  readonly getDefaultDir: () => string
  readonly getWorkspace: (sessionId: string | null) => ResolvedWorkspace
  readonly getProjects: () => readonly ProjectSummary[]
  readonly getRecentDirs: (sessionId: string | null) => readonly string[]
  readonly setWorkingDir: (sessionId: string | null, dir: string) => void
  readonly setProject: (sessionId: string | null, projectId: string) => void
  readonly removeRecentDir: (dir: string) => void
  readonly pickFolder: (defaultPath?: string) => Promise<string | null>
}

type FolderEntry = {
  readonly path: string
  /** The path as the row shows it: `~/Repositories/deepseek-chat`. */
  readonly shown: string
}

/**
 * A folder row's label: the whole path on one line. When the row is too narrow, the leading
 * folders shorten to an ellipsis first, so the folder itself stays readable.
 */
const PathLabel = ({ path }: { readonly path: string }) => {
  const { head, leaf } = splitPathLeaf(path)
  return (
    <span className={styles.path}>
      {head ? <span className={styles.pathHead}>{head}</span> : null}
      <span className={styles.pathLeaf}>{leaf}</span>
    </span>
  )
}

/**
 * Quiet folder/project pill placed beside `+` under the composer when Sandbox is off.
 * Opens a `MorphMenu` styled like the model picker: projects by name (their folders on hover),
 * then recent folders as paths followed by Home (named, matching the pill), then Choose folder
 * on its own below the scrolling list. A recent folder that is a project's only folder is listed
 * once, as the project, unless it is the chat's folder or the default.
 */
export const createWorkingDirPicker = (port: WorkingDirPickerPort) => {
  const WorkingDirPicker = ({ sessionId }: { readonly sessionId: string | null }) => {
    const t = pythonMessages.useTranslate()
    useSyncExternalStore(port.subscribe, port.getVersion, port.getVersion)

    const [open, setOpen] = useState(false)
    const [search, setSearch] = useState('')
    const [picking, setPicking] = useState(false)
    const anchorRef = useRef<HTMLButtonElement>(null)
    const contentRef = useRef<HTMLDivElement>(null)
    const glide = useHoverGlide<HTMLDivElement>({ disabled: !open })
    const resetGlide = glide.reset
    const visible = port.isVisible()

    useEffect(() => {
      if (!visible && open) {
        setOpen(false)
        setSearch('')
      }
    }, [visible, open])

    useEffect(() => {
      if (!open) {
        resetGlide()
      }
    }, [open, resetGlide])

    if (!visible) {
      return null
    }

    const workspace = port.getWorkspace(sessionId)
    const dragPreviewDir = port.getDragPreviewDir?.() ?? null
    const defaultDir = port.getDefaultDir()
    const projects = port.getProjects()
    const homeLabel = t('workingDirHomeLabel')
    const defaultBadge = t('workingDirDefaultBadge')
    const isProjectActive = dragPreviewDir === null && workspace.kind === 'project'
    const pillLabel =
      dragPreviewDir !== null
        ? (folderNameOf(dragPreviewDir) ?? homeLabel)
        : isProjectActive
          ? workspace.projectName
          : (folderNameOf(workspace.dir) ?? homeLabel)
    const fullPathTitle =
      dragPreviewDir !== null
        ? compactPathOf(dragPreviewDir)
        : isProjectActive
          ? `${workspace.projectName}\n${workspace.dirs.map(compactPathOf).join('\n')}`
          : workspace.dir || t('settingsPythonHostDirDefault')

    const projectFolders = new Set(
      projects.flatMap((project) =>
        project.dirs.length === 1 && project.dirs[0] ? [compactPathOf(project.dirs[0])] : []
      )
    )
    const entries: FolderEntry[] = port
      .getRecentDirs(sessionId)
      .map((dir) => ({ path: dir, shown: compactPathOf(dir) }))
      .filter(
        (entry) =>
          !projectFolders.has(entry.shown) ||
          (workspace.kind === 'dir' && entry.path === workspace.dir) ||
          (defaultDir !== '' && entry.path === defaultDir)
      )

    const query = search.trim().toLowerCase()
    const filteredProjects = query
      ? projects.filter(
          (project) =>
            project.name.toLowerCase().includes(query) ||
            project.dirs.some(
              (dir) =>
                dir.toLowerCase().includes(query) ||
                compactPathOf(dir).toLowerCase().includes(query)
            )
        )
      : projects
    const filteredFolders = query
      ? entries.filter(
          (entry) =>
            entry.shown.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query)
        )
      : entries

    const homeShown = !query || homeLabel.toLowerCase().includes(query) || '~'.includes(query)
    const folderGroupShown = filteredFolders.length > 0 || homeShown
    const noMatch = filteredProjects.length === 0 && !folderGroupShown

    // Home counts toward the filter threshold like any other row.
    const totalItems = projects.length + entries.length + 1
    const hasFilter = totalItems > FILTER_THRESHOLD

    const handleOpenChange = (next: boolean) => {
      setOpen(next)
      if (!next) {
        setSearch('')
      }
    }

    const selectDir = (dir: string) => {
      port.setWorkingDir(sessionId, dir)
      handleOpenChange(false)
    }

    const selectProject = (projectId: string) => {
      port.setProject(sessionId, projectId)
      handleOpenChange(false)
    }

    const chooseFolder = async () => {
      handleOpenChange(false)
      setPicking(true)
      try {
        const picked = await port.pickFolder(workspace.dir || undefined)
        if (picked) {
          port.setWorkingDir(sessionId, picked)
        }
      } finally {
        setPicking(false)
      }
    }

    const foldersTitle =
      projects.length > 0 ? t('workingDirFoldersTitle') : t('workingDirPickerTitle')

    return (
      <>
        <button
          ref={anchorRef}
          type="button"
          className={
            dragPreviewDir !== null
              ? `${styles.pill} ${styles.pillDropPreview}`
              : open
                ? `${styles.pill} ${styles.pillOpen}`
                : styles.pill
          }
          data-drag-preview={dragPreviewDir !== null ? 'true' : undefined}
          title={fullPathTitle}
          aria-label={t('workingDirTrigger', { folder: pillLabel })}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={picking}
          onClick={() => handleOpenChange(!open)}
        >
          <span className={styles.pillIcon} aria-hidden="true">
            {isProjectActive ? <IconProjectOutline14 /> : <IconFolderOutline14 />}
          </span>
          <span className={styles.folderName}>{pillLabel}</span>
        </button>
        <MorphMenu
          open={open}
          onOpenChange={handleOpenChange}
          anchorRef={anchorRef}
          side="top"
          align="start"
          measureKey={`${filteredProjects.length}:${filteredFolders.length}:${homeShown ? 1 : 0}:${hasFilter ? 1 : 0}`}
          autoFocusSurface
          role="dialog"
          ariaLabel={t('workingDirPickerTitle')}
          className={styles.menu}
          contentRef={contentRef}
          onKeyDown={(event) => {
            if (handleMenuRowKey(contentRef.current, event)) {
              event.preventDefault()
            }
          }}
        >
          {hasFilter ? (
            <TextField
              compact
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('workingDirPickerSearch')}
              aria-label={t('workingDirPickerSearch')}
              containerClassName={styles.filter}
            />
          ) : null}
          <div
            {...glide.containerProps}
            className={`${glide.surfaceClassName} ${styles.glideSurface}`}
          >
            <div {...glide.indicatorProps} />
            <div className={styles.list}>
              {filteredProjects.length > 0 ? (
                <>
                  <div className={styles.sectionLabel}>{t('workingDirProjectsTitle')}</div>
                  <div role="group" aria-label={t('workingDirProjectsTitle')}>
                    {filteredProjects.map((project) => {
                      const selected =
                        workspace.kind === 'project' && workspace.projectId === project.id
                      return (
                        <MenuRow
                          key={project.id}
                          label={project.name}
                          title={project.dirs.map(compactPathOf).join('\n')}
                          selected={selected}
                          className={styles.row}
                          {...hoverGlideItem()}
                          onClick={() => selectProject(project.id)}
                        />
                      )
                    })}
                  </div>
                  {folderGroupShown ? <div className={styles.separator} role="separator" /> : null}
                </>
              ) : null}
              {folderGroupShown ? (
                <div role="group" aria-label={foldersTitle}>
                  {filteredFolders.map((entry) => {
                    const selected = workspace.kind === 'dir' && entry.path === workspace.dir
                    const isCustomDefault = defaultDir !== '' && entry.path === defaultDir
                    const removable = !selected && !isCustomDefault
                    const trailing = isCustomDefault && !selected ? defaultBadge : undefined

                    if (!removable) {
                      return (
                        <MenuRow
                          key={entry.path}
                          label={<PathLabel path={entry.shown} />}
                          title={entry.shown}
                          trailing={trailing}
                          selected={selected}
                          className={styles.row}
                          {...hoverGlideItem()}
                          onClick={() => selectDir(entry.path)}
                        />
                      )
                    }

                    return (
                      <div key={entry.path} className={styles.rowWrap} {...hoverGlideItem()}>
                        <MenuRow
                          label={<PathLabel path={entry.shown} />}
                          title={entry.shown}
                          trailing={trailing}
                          selected={selected}
                          className={`${styles.row} ${styles.removableRow}`}
                          onClick={() => selectDir(entry.path)}
                        />
                        <button
                          type="button"
                          className={styles.removeButton}
                          aria-label={t('workingDirRemove', { folder: entry.shown })}
                          onClick={() => port.removeRecentDir(entry.path)}
                        >
                          <IconCloseFill14 />
                        </button>
                      </div>
                    )
                  })}
                  {homeShown ? (
                    <MenuRow
                      label={homeLabel}
                      title={compactPathOf('')}
                      selected={workspace.kind === 'dir' && workspace.dir === ''}
                      className={styles.row}
                      {...hoverGlideItem()}
                      onClick={() => selectDir('')}
                    />
                  ) : null}
                </div>
              ) : null}
              {noMatch ? (
                <p className={styles.empty} role="status">
                  {t('workingDirPickerNoMatch', { query: search.trim() })}
                </p>
              ) : null}
            </div>
            <div className={styles.separator} role="separator" />
            <MenuRow
              label={t('workingDirPickerChoose')}
              className={styles.row}
              disabled={picking}
              {...hoverGlideItem()}
              onClick={() => void chooseFolder()}
            />
          </div>
        </MorphMenu>
      </>
    )
  }

  return WorkingDirPicker
}
