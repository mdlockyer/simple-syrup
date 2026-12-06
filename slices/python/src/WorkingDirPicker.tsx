import {
  IconFolderOutline14,
  MenuRow,
  MorphMenu,
  TextField,
  handleMenuRowKey,
} from '@simple-syrup/lib-ui'
import { useRef, useState, useSyncExternalStore } from 'react'
import { pythonMessages } from './messages.js'
import { compactPathOf, folderNameOf } from './workingDirs.js'
import styles from './WorkingDirPicker.module.css'

/** Above this many folders the list gets a compact filter field (matching ModelList). */
const FILTER_THRESHOLD = 6

export type WorkingDirPickerPort = {
  readonly getVersion: () => number
  readonly subscribe: (listener: () => void) => () => void
  readonly isVisible: () => boolean
  readonly getWorkingDir: (sessionId: string | null) => string
  readonly getRecentDirs: (sessionId: string | null) => readonly string[]
  readonly setWorkingDir: (sessionId: string | null, dir: string) => void
  readonly pickFolder: (defaultPath?: string) => Promise<string | null>
}

type FolderEntry = {
  readonly path: string
  readonly label: string
  readonly description: string
}

/**
 * Quiet folder pill placed beside `+` under the composer when Sandbox is off.
 * Opens a `MorphMenu` styled identically to the model picker, listing used folders + Home + picker.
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

    if (!port.isVisible()) {
      return null
    }

    const currentDir = port.getWorkingDir(sessionId)
    const homeLabel = t('workingDirHomeLabel')
    const pillLabel = folderNameOf(currentDir) ?? homeLabel
    const fullPathTitle = currentDir || t('settingsPythonHostDirDefault')

    const entries: FolderEntry[] = [
      ...port.getRecentDirs(sessionId).map((dir) => ({
        path: dir,
        label: folderNameOf(dir) ?? dir,
        description: compactPathOf(dir),
      })),
      {
        path: '',
        label: homeLabel,
        description: '~',
      },
    ]

    const query = search.trim().toLowerCase()
    const filtered = query
      ? entries.filter(
          (entry) =>
            entry.label.toLowerCase().includes(query) ||
            entry.description.toLowerCase().includes(query) ||
            entry.path.toLowerCase().includes(query)
        )
      : entries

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

    const chooseFolder = async () => {
      handleOpenChange(false)
      setPicking(true)
      try {
        const picked = await port.pickFolder(currentDir || undefined)
        if (picked) {
          port.setWorkingDir(sessionId, picked)
        }
      } finally {
        setPicking(false)
      }
    }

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
            <IconFolderOutline14 />
          </span>
          <span className={styles.folderName}>{pillLabel}</span>
        </button>
        <MorphMenu
          open={open}
          onOpenChange={handleOpenChange}
          anchorRef={anchorRef}
          side="top"
          align="start"
          measureKey={`${filtered.length}:${entries.length > FILTER_THRESHOLD ? 1 : 0}`}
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
          <div className={styles.sectionLabel}>{t('workingDirPickerTitle')}</div>
          {entries.length > FILTER_THRESHOLD ? (
            <TextField
              compact
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('workingDirPickerSearch')}
              aria-label={t('workingDirPickerSearch')}
              containerClassName={styles.filter}
            />
          ) : null}
          <div className={styles.list} role="group" aria-label={t('workingDirPickerTitle')}>
            {filtered.map((entry) => (
              <MenuRow
                key={entry.path || '~'}
                label={entry.label}
                description={entry.description}
                selected={entry.path === currentDir}
                onClick={() => selectDir(entry.path)}
              />
            ))}
            {filtered.length === 0 ? (
              <p className={styles.empty} role="status">
                {t('workingDirPickerNoMatch', { query: search.trim() })}
              </p>
            ) : null}
          </div>
          <div className={styles.separator} role="separator" />
          <MenuRow
            icon={<IconFolderOutline14 />}
            label={t('workingDirPickerChoose')}
            disabled={picking}
            onClick={() => void chooseFolder()}
          />
        </MorphMenu>
      </>
    )
  }

  return WorkingDirPicker
}
