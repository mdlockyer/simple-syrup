import {
  Button,
  DrillInPage,
  EmptyState,
  IconChevronRightOutline14,
  IconCloseFill14,
  IconFolderOutline14,
  IconPlusOutline14,
  IconProjectOutline14,
  SettingInlineConfirm,
  SettingRow,
  SettingSection,
  SettingsPageHeader,
  TextField,
} from '@simple-syrup/lib-ui'
import { useState, useSyncExternalStore, type FormEvent } from 'react'
import { projectsMessages } from './messages.js'
import {
  compactPathOf,
  folderNameOf,
  normalizeProjectDir,
  type ProjectRecord,
  type ProjectsStore,
} from './store.js'
import styles from './ProjectsSettings.module.css'

type SettingsRoute =
  | { readonly kind: 'list' }
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly projectId: string }

const formatProjectSubtitle = (
  dirs: readonly string[],
  t: ReturnType<typeof projectsMessages.useTranslate>
): string => {
  const first = dirs[0]
  if (!first) {
    return ''
  }
  if (dirs.length === 1) {
    return compactPathOf(first)
  }
  return t('projectsDirsMore', { first: folderNameOf(first), count: dirs.length - 1 })
}

export const createProjectsSettings = (deps: {
  readonly store: ProjectsStore
  readonly pickFolder?: (defaultDir?: string) => Promise<string | null>
}) => {
  const { store, pickFolder } = deps

  const ProjectEditorView = ({
    editing,
    onBack,
  }: {
    readonly editing: ProjectRecord | null
    readonly onBack: () => void
  }) => {
    const t = projectsMessages.useTranslate()
    const [name, setName] = useState(editing?.name ?? '')
    const [dirs, setDirs] = useState<string[]>(editing ? [...editing.dirs] : [])
    const [nameError, setNameError] = useState<string | null>(null)
    const [dirsError, setDirsError] = useState<string | null>(null)
    const [picking, setPicking] = useState(false)
    const [confirmingDelete, setConfirmingDelete] = useState(false)

    const handleAddFolder = async () => {
      if (!pickFolder) {
        return
      }
      setPicking(true)
      try {
        const picked = await pickFolder(dirs.at(-1))
        if (!picked) {
          return
        }
        const normalized = normalizeProjectDir(picked)
        if (!normalized) {
          return
        }
        setDirs((prev) => (prev.includes(normalized) ? prev : [...prev, normalized]))
        setDirsError(null)
      } finally {
        setPicking(false)
      }
    }

    const handleMakePrimary = (index: number) => {
      if (index <= 0 || index >= dirs.length) {
        return
      }
      setDirs((prev) => {
        const chosen = prev[index]
        if (!chosen) {
          return prev
        }
        return [chosen, ...prev.filter((_, i) => i !== index)]
      })
    }

    const handleRemoveDir = (dir: string) => {
      setDirs((prev) => prev.filter((item) => item !== dir))
    }

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const trimmedName = name.trim()
      let valid = true
      if (!trimmedName) {
        setNameError(t('projectsNameRequired'))
        valid = false
      } else {
        setNameError(null)
      }
      if (dirs.length === 0) {
        setDirsError(t('projectsFoldersRequired'))
        valid = false
      } else {
        setDirsError(null)
      }
      if (!valid) {
        return
      }
      const result = editing
        ? store.update(editing.id, { name: trimmedName, dirs })
        : store.create({ name: trimmedName, dirs })
      if (!result.ok) {
        if (result.error === 'emptyName') {
          setNameError(t('projectsNameRequired'))
        } else if (result.error === 'emptyDirs') {
          setDirsError(t('projectsFoldersRequired'))
        }
        return
      }
      onBack()
    }

    const handleDelete = () => {
      if (!editing) {
        return
      }
      store.remove(editing.id)
      onBack()
    }

    return (
      <DrillInPage
        variant="inline"
        focusHeading
        backLabel={t('projectsBackLabel')}
        onBack={onBack}
        title={editing ? editing.name : t('projectsNewTitle')}
      >
        <form className={styles.form} onSubmit={handleSubmit} noValidate>
          <TextField
            label={t('projectsNameLabel')}
            placeholder={t('projectsNamePlaceholder')}
            value={name}
            error={nameError}
            onChange={(event) => {
              setName(event.target.value)
              if (nameError) {
                setNameError(null)
              }
            }}
          />

          <div className={styles.foldersField}>
            <div className={styles.foldersHeader}>
              <span className={styles.foldersLabel}>{t('projectsFoldersLabel')}</span>
              {pickFolder ? (
                <Button
                  type="button"
                  variant="outlined"
                  size="s"
                  shape="rounded"
                  icon={<IconPlusOutline14 />}
                  loading={picking}
                  onClick={() => void handleAddFolder()}
                >
                  {t('projectsAddFolder')}
                </Button>
              ) : null}
            </div>
            <p className={styles.foldersHint}>
              {pickFolder ? t('projectsFoldersHint') : t('projectsPickerUnavailable')}
            </p>
            <div
              className={
                dirsError ? `${styles.foldersList} ${styles.foldersListError}` : styles.foldersList
              }
            >
              {dirs.length === 0 ? (
                <p className={styles.foldersEmpty}>{t('projectsFoldersEmpty')}</p>
              ) : (
                dirs.map((dir, index) => {
                  const label = folderNameOf(dir)
                  return (
                    <div key={dir} className={styles.folderRow}>
                      <span className={styles.folderIcon} aria-hidden="true">
                        <IconFolderOutline14 />
                      </span>
                      <div className={styles.folderText}>
                        <span className={styles.folderName}>{label}</span>
                        <span className={styles.folderPath} title={dir}>
                          {compactPathOf(dir)}
                        </span>
                      </div>
                      <div className={styles.folderActions}>
                        {dirs.length > 1 && index === 0 ? (
                          <span className={styles.primaryTag}>{t('projectsFolderPrimary')}</span>
                        ) : null}
                        {dirs.length > 1 && index > 0 ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="s"
                            shape="rounded"
                            onClick={() => handleMakePrimary(index)}
                          >
                            {t('projectsFolderSetPrimary')}
                          </Button>
                        ) : null}
                        <button
                          type="button"
                          className={styles.removeButton}
                          aria-label={t('projectsFolderRemove', { folder: label })}
                          onClick={() => handleRemoveDir(dir)}
                        >
                          <IconCloseFill14 />
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
            {dirsError ? (
              <p className={styles.errorText} role="alert">
                {dirsError}
              </p>
            ) : null}
          </div>

          <div className={styles.formActions}>
            <Button type="submit" variant="primary" size="s" shape="rounded">
              {editing ? t('projectsSaveUpdate') : t('projectsSaveCreate')}
            </Button>
            <Button type="button" variant="ghost" size="s" shape="rounded" onClick={onBack}>
              {t('projectsCancel')}
            </Button>
          </div>
        </form>

        {editing ? (
          <div className={styles.dangerSection}>
            <SettingSection>
              <SettingRow
                label={t('projectsDeleteAction')}
                description={
                  confirmingDelete
                    ? t('projectsDeleteConfirmTitle', { name: editing.name })
                    : t('projectsDeleteConfirmDescription')
                }
                action={
                  <SettingInlineConfirm
                    confirming={confirmingDelete}
                    triggerLabel={t('projectsDeleteAction')}
                    confirmLabel={t('projectsDeleteConfirmButton')}
                    cancelLabel={t('projectsCancel')}
                    onOpen={() => setConfirmingDelete(true)}
                    onConfirm={handleDelete}
                    onCancel={() => setConfirmingDelete(false)}
                  />
                }
              />
            </SettingSection>
          </div>
        ) : null}
      </DrillInPage>
    )
  }

  const ProjectsSettings = () => {
    const t = projectsMessages.useTranslate()
    useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
    const projects = store.list()
    const [route, setRoute] = useState<SettingsRoute>({ kind: 'list' })

    if (route.kind === 'add') {
      return (
        <ProjectEditorView key="new" editing={null} onBack={() => setRoute({ kind: 'list' })} />
      )
    }

    if (route.kind === 'edit') {
      const target = projects.find((project) => project.id === route.projectId)
      if (target) {
        return (
          <ProjectEditorView
            key={target.id}
            editing={target}
            onBack={() => setRoute({ kind: 'list' })}
          />
        )
      }
    }

    if (projects.length === 0) {
      return (
        <div className={styles.root}>
          <SettingsPageHeader
            title={t('projectsPageTitle')}
            description={t('projectsPageDescription')}
          />
          <div className={styles.emptyStage}>
            <EmptyState
              title={t('projectsEmptyTitle')}
              description={t('projectsEmptyDescription')}
              action={
                <Button
                  variant="primary"
                  size="s"
                  shape="rounded"
                  icon={<IconPlusOutline14 />}
                  onClick={() => setRoute({ kind: 'add' })}
                >
                  {t('projectsAddButton')}
                </Button>
              }
            />
          </div>
        </div>
      )
    }

    return (
      <div className={styles.root}>
        <SettingsPageHeader
          title={t('projectsPageTitle')}
          description={t('projectsPageDescription')}
          action={
            <Button
              variant="primary"
              size="s"
              shape="rounded"
              icon={<IconPlusOutline14 />}
              onClick={() => setRoute({ kind: 'add' })}
            >
              {t('projectsAddButton')}
            </Button>
          }
        />
        <div className={styles.sectionsStack}>
          <SettingSection
            title={
              projects.length === 1
                ? t('projectsCountOne')
                : t('projectsCountMany', { count: projects.length })
            }
          >
            {projects.map((project) => (
              <div key={project.id} className={styles.projectRow}>
                <button
                  type="button"
                  className={styles.projectRowTrigger}
                  onClick={() => setRoute({ kind: 'edit', projectId: project.id })}
                >
                  <span className={styles.projectRowLeading} aria-hidden="true">
                    <IconProjectOutline14 />
                  </span>
                  <span className={styles.projectRowText}>
                    <span className={styles.projectName}>{project.name}</span>
                    <span className={styles.projectSecondary}>
                      {formatProjectSubtitle(project.dirs, t)}
                    </span>
                  </span>
                  <span className={styles.rowChevron} aria-hidden="true">
                    <IconChevronRightOutline14 />
                  </span>
                </button>
              </div>
            ))}
          </SettingSection>
        </div>
      </div>
    )
  }

  return ProjectsSettings
}
