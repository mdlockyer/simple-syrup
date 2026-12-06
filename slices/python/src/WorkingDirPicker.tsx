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
  parentPathOf,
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
  readonly label: string
  readonly description?: string
  readonly searchPath: string
  readonly isHome: boolean
}

const formatProjectSubtitle = (
  dirs: readonly string[],
  t: ReturnType<typeof pythonMessages.useTranslate>
): string => {
  const first = dirs[0]
  if (!first) {
    return ''
  }
  if (dirs.length === 1) {
    return compactPathOf(first)
  }
  return t('workingDirProjectDirsMore', {
    first: folderNameOf(first) ?? first,
    count: dirs.length - 1,
  })
}

/**
 * Quiet folder/project pill placed beside `+` under the composer when Sandbox is off.
 * Opens a `MorphMenu` styled identically to the model picker, listing Projects + recent folders + Home + picker.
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
    const defaultDir = port.getDefaultDir()
    const projects = port.getProjects()
    const homeLabel = t('workingDirHomeLabel')
    const defaultBadge = t('workingDirDefaultBadge')
    const isProjectActive = workspace.kind === 'project'
    const pillLabel = isProjectActive
      ? workspace.projectName
      : (folderNameOf(workspace.dir) ?? homeLabel)
    const fullPathTitle = isProjectActive
      ? `${workspace.projectName}\n${workspace.dirs.map(compactPathOf).join('\n')}`
      : workspace.dir || t('settingsPythonHostDirDefault')

    const entries: FolderEntry[] = [
      ...port.getRecentDirs(sessionId).map((dir) => {
        const parent = parentPathOf(dir)
        return {
          path: dir,
          label: folderNameOf(dir) ?? dir,
          ...(parent ? { description: parent } : {}),
          searchPath: compactPathOf(dir),
          isHome: false,
        }
      }),
      {
        path: '',
        label: homeLabel,
        searchPath: '~',
        isHome: true,
      },
    ]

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
            entry.label.toLowerCase().includes(query) ||
            entry.searchPath.toLowerCase().includes(query) ||
            entry.path.toLowerCase().includes(query)
        )
      : entries

    const totalItems = projects.length + entries.length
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
          className={open ? `${styles.pill} ${styles.pillOpen}` : styles.pill}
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
          measureKey={`${filteredProjects.length}:${filteredFolders.length}:${hasFilter ? 1 : 0}`}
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
                          description={formatProjectSubtitle(project.dirs, t)}
                          selected={selected}
                          className={styles.row}
                          {...hoverGlideItem()}
                          onClick={() => selectProject(project.id)}
                        />
                      )
                    })}
                  </div>
                  {filteredFolders.length > 0 ? (
                    <div className={styles.separator} role="separator" />
                  ) : null}
                </>
              ) : null}
              {filteredFolders.length > 0 ? (
                <>
                  <div className={styles.sectionLabel}>{foldersTitle}</div>
                  <div role="group" aria-label={foldersTitle}>
                    {filteredFolders.map((entry) => {
                      const selected = workspace.kind === 'dir' && entry.path === workspace.dir
                      const isCustomDefault =
                        !entry.isHome && defaultDir !== '' && entry.path === defaultDir
                      const removable = !entry.isHome && !selected && !isCustomDefault
                      const trailing = entry.isHome
                        ? '~'
                        : isCustomDefault && !selected
                          ? defaultBadge
                          : undefined

                      if (!removable) {
                        return (
                          <MenuRow
                            key={entry.path || '~'}
                            label={entry.label}
                            description={entry.description}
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
                            label={entry.label}
                            description={entry.description}
                            trailing={trailing}
                            selected={selected}
                            className={`${styles.row} ${styles.removableRow}`}
                            onClick={() => selectDir(entry.path)}
                          />
                          <button
                            type="button"
                            className={styles.removeButton}
                            aria-label={t('workingDirRemove', { folder: entry.label })}
                            onClick={() => port.removeRecentDir(entry.path)}
                          >
                            <IconCloseFill14 />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </>
              ) : null}
              {filteredProjects.length === 0 && filteredFolders.length === 0 ? (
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
