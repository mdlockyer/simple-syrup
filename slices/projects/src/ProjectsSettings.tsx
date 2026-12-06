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
import { useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { projectsMessages } from './messages.js'
import {
  compactPathOf,
  folderNameOf,
  normalizeProjectDir,
  parentPathOf,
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

const sameDirs = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((dir, idx) => dir === b[idx])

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
    const foldersLabelId = useId()
    const foldersHintId = useId()
    const foldersErrorId = useId()
    const foldersStatusId = useId()
    const nameRef = useRef<HTMLInputElement>(null)
    const addFolderRef = useRef<HTMLButtonElement>(null)

    const [name, setName] = useState(editing?.name ?? '')
    const [dirs, setDirs] = useState<string[]>(editing ? [...editing.dirs] : [])
    const [nameError, setNameError] = useState<string | null>(null)
    const [dirsError, setDirsError] = useState<string | null>(null)
    const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null)
    const [picking, setPicking] = useState(false)
    const [confirmingDiscard, setConfirmingDiscard] = useState(false)
    const [confirmingDelete, setConfirmingDelete] = useState(false)

    const isDirty = editing
      ? name.trim() !== editing.name || !sameDirs(dirs, editing.dirs)
      : name.trim().length > 0 || dirs.length > 0

    const handleRequestBack = () => {
      if (isDirty) {
        setConfirmingDiscard(true)
        return
      }
      onBack()
    }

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
        if (dirs.includes(normalized)) {
          setDuplicateNotice(t('projectsFolderAlreadyAdded', { folder: folderNameOf(normalized) }))
          return
        }
        setDuplicateNotice(null)
        setDirsError(null)
        setConfirmingDiscard(false)
        setDirs((prev) => [...prev, normalized])
        if (!name.trim()) {
          setName(folderNameOf(normalized))
          setNameError(null)
        }
      } finally {
        setPicking(false)
      }
    }

    const handleMakePrimary = (index: number) => {
      if (index <= 0 || index >= dirs.length) {
        return
      }
      setDuplicateNotice(null)
      setConfirmingDiscard(false)
      setDirs((prev) => {
        const chosen = prev[index]
        if (!chosen) {
          return prev
        }
        return [chosen, ...prev.filter((_, i) => i !== index)]
      })
    }

    const handleRemoveDir = (dir: string) => {
      setDuplicateNotice(null)
      setConfirmingDiscard(false)
      setDirs((prev) => prev.filter((item) => item !== dir))
    }

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      const trimmedName = name.trim()
      const missingName = !trimmedName
      const missingDirs = dirs.length === 0
      setNameError(missingName ? t('projectsNameRequired') : null)
      setDirsError(missingDirs ? t('projectsFoldersRequired') : null)
      if (missingName) {
        nameRef.current?.focus()
        return
      }
      if (missingDirs) {
        addFolderRef.current?.focus()
        return
      }
      const result = editing
        ? store.update(editing.id, { name: trimmedName, dirs })
        : store.create({ name: trimmedName, dirs })
      if (!result.ok) {
        if (result.error === 'emptyName') {
          setNameError(t('projectsNameRequired'))
          nameRef.current?.focus()
        } else if (result.error === 'emptyDirs') {
          setDirsError(t('projectsFoldersRequired'))
          addFolderRef.current?.focus()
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

    const foldersDescribedBy = [
      foldersHintId,
      duplicateNotice ? foldersStatusId : null,
      dirsError ? foldersErrorId : null,
    ]
      .filter(Boolean)
      .join(' ')

    return (
      <DrillInPage
        variant="inline"
        focusHeading={Boolean(editing)}
        backLabel={t('projectsBackLabel')}
        onBack={handleRequestBack}
        title={editing ? editing.name : t('projectsNewTitle')}
      >
        <form className={styles.form} onSubmit={handleSubmit} noValidate>
          <TextField
            ref={nameRef}
            autoFocus={!editing}
            label={t('projectsNameLabel')}
            placeholder={t('projectsNamePlaceholder')}
            value={name}
            error={nameError}
            onChange={(event) => {
              setName(event.target.value)
              setConfirmingDiscard(false)
              if (nameError) {
                setNameError(null)
              }
            }}
          />

          <div
            className={styles.foldersField}
            role="group"
            aria-labelledby={foldersLabelId}
            aria-describedby={foldersDescribedBy}
          >
            <div className={styles.foldersLabelGroup}>
              <span id={foldersLabelId} className={styles.foldersLabel}>
                {t('projectsFoldersLabel')}
              </span>
              <p id={foldersHintId} className={styles.foldersHint}>
                {pickFolder ? t('projectsFoldersHint') : t('projectsPickerUnavailable')}
              </p>
            </div>
            <div
              className={
                dirsError ? `${styles.foldersList} ${styles.foldersListError}` : styles.foldersList
              }
            >
              {dirs.map((dir, index) => {
                const label = folderNameOf(dir)
                const parent = parentPathOf(dir)
                return (
                  <div key={dir} className={styles.folderRow}>
                    <span className={styles.folderIcon} aria-hidden="true">
                      <IconFolderOutline14 />
                    </span>
                    <div className={styles.folderText}>
                      <span className={styles.folderName}>{label}</span>
                      {parent ? (
                        <span className={styles.folderPath} title={dir}>
                          {parent}
                        </span>
                      ) : null}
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
              })}
              {pickFolder ? (
                <button
                  ref={addFolderRef}
                  type="button"
                  className={
                    dirs.length > 0
                      ? `${styles.addFolderRow} ${styles.addFolderRowDivided}`
                      : styles.addFolderRow
                  }
                  disabled={picking}
                  aria-describedby={dirsError ? foldersErrorId : undefined}
                  onClick={() => void handleAddFolder()}
                >
                  <span className={styles.addFolderIcon} aria-hidden="true">
                    <IconPlusOutline14 />
                  </span>
                  <span>{t('projectsAddFolder')}</span>
                </button>
              ) : dirs.length === 0 ? (
                <p className={styles.foldersEmpty}>{t('projectsPickerUnavailable')}</p>
              ) : null}
            </div>
            {duplicateNotice ? (
              <p id={foldersStatusId} className={styles.statusText} role="status">
                {duplicateNotice}
              </p>
            ) : null}
            {dirsError ? (
              <p id={foldersErrorId} className={styles.errorText} role="alert">
                {dirsError}
              </p>
            ) : null}
          </div>

          {confirmingDiscard ? (
            <div className={styles.discardBar} role="status">
              <p className={styles.discardText}>{t('projectsDiscardTitle')}</p>
              <div className={styles.discardActions}>
                <Button
                  type="button"
                  variant="outlined"
                  size="s"
                  shape="rounded"
                  onClick={() => setConfirmingDiscard(false)}
                >
                  {t('projectsKeepEditing')}
                </Button>
                <Button type="button" variant="danger" size="s" shape="rounded" onClick={onBack}>
                  {t('projectsDiscardAction')}
                </Button>
              </div>
            </div>
          ) : null}

          <div className={styles.formActions}>
            <Button type="submit" variant="primary" size="s" shape="rounded">
              {editing ? t('projectsSaveUpdate') : t('projectsSaveCreate')}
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
