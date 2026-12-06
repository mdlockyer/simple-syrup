import {
  Badge,
  Button,
  Disclosure,
  DrillInPage,
  GroupedRow,
  IconKeyOutline16,
  InlineLink,
  KeyField,
  SettingInlineConfirm,
  SettingRow,
  SettingSection,
  Switch,
  TextField,
  useIsMobile,
  type KeyFieldPhase,
} from '@simple-syrup/lib-ui'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  KNOWN_PROVIDERS,
  providersMessages,
  type CatalogModel,
  type ProviderVerifyResult,
  type ProvidersSettingsPort,
  type ProvidersState,
} from '../../kernel/index.js'
import styles from './ProvidersSettings.module.css'

const SAVED_HOLD_MS = 650
const MODEL_SEARCH_THRESHOLD = 10
const MODEL_LIST_CAP = 80
const EMPTY_MODEL_IDS: readonly string[] = []
const EMPTY_CATALOG_MODELS: readonly CatalogModel[] = []

type ProviderKeyPhase =
  | { readonly kind: 'viewing'; readonly verified: boolean; readonly error: string | null }
  | { readonly kind: 'testing' }
  | { readonly kind: 'editing'; readonly draft: string; readonly error: string | null }
  | { readonly kind: 'verifying'; readonly draft: string; readonly fromSetup: boolean }
  | { readonly kind: 'saved'; readonly draft: string; readonly fromSetup: boolean }

export type ProviderDetailProps = {
  readonly providerId: string
  readonly state: ProvidersState
  readonly port: ProvidersSettingsPort
  readonly mark: ReactNode
  readonly onBack: () => void
  readonly describeVerifyError: (result: ProviderVerifyResult) => string
  readonly formatModelsCount: (count: number) => string
}

export const ProviderDetail = ({
  providerId,
  state,
  port,
  mark,
  onBack,
  describeVerifyError,
  formatModelsCount,
}: ProviderDetailProps) => {
  const t = providersMessages.useTranslate()
  const isMobile = useIsMobile()

  const meta = KNOWN_PROVIDERS[providerId]
  const catalogProvider = state.catalog.providers[providerId]
  const providerName = meta?.name ?? catalogProvider?.name ?? providerId
  const isConnected = state.connectedProviderIds.includes(providerId)
  const configured = state.providers[providerId]
  const enabledModels = configured?.enabledModels ?? EMPTY_MODEL_IDS
  const enabledSet = useMemo(() => new Set(enabledModels), [enabledModels])
  const savedBaseUrl = configured?.baseUrlOverride ?? ''
  const keyHint = state.keyHints[providerId]

  const [modelSearch, setModelSearch] = useState('')
  // Snapshot initial enabled IDs so floating enabled models to the top does not jump rows while toggling.
  const [pinnedEnabledIds, setPinnedEnabledIds] = useState<ReadonlySet<string>>(
    () => new Set(enabledModels)
  )
  const [keyPhase, setKeyPhase] = useState<ProviderKeyPhase>({
    kind: 'viewing',
    verified: false,
    error: null,
  })
  const [baseUrlEditing, setBaseUrlEditing] = useState(false)
  const [baseUrlDraft, setBaseUrlDraft] = useState(savedBaseUrl)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)

  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearSavedTimer = useCallback(() => {
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current)
      savedTimerRef.current = null
    }
  }, [])

  useEffect(() => clearSavedTimer, [clearSavedTimer])

  const allCatalogModels = catalogProvider?.models ?? EMPTY_CATALOG_MODELS
  const showModelSearch = allCatalogModels.length > MODEL_SEARCH_THRESHOLD

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    if (q) {
      return allCatalogModels.filter(
        (m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
      )
    }
    if (!showModelSearch || pinnedEnabledIds.size === 0) {
      return allCatalogModels
    }
    const enabled = allCatalogModels.filter((m) => pinnedEnabledIds.has(m.id))
    const disabled = allCatalogModels.filter((m) => !pinnedEnabledIds.has(m.id))
    return [...enabled, ...disabled]
  }, [allCatalogModels, modelSearch, showModelSearch, pinnedEnabledIds])

  const visibleModels = filteredModels.slice(0, MODEL_LIST_CAP)
  const isTruncated = filteredModels.length > MODEL_LIST_CAP

  // Hold the setup view briefly after connecting so the KeyField checkmark completes before transitioning.
  const showSetupMode =
    !isConnected ||
    (keyPhase.kind === 'verifying' && keyPhase.fromSetup) ||
    (keyPhase.kind === 'saved' && keyPhase.fromSetup)

  const keyEditing =
    keyPhase.kind === 'editing' || keyPhase.kind === 'verifying' || keyPhase.kind === 'saved'
  const keyDraft = keyEditing ? keyPhase.draft : ''
  const keyVerifying = keyPhase.kind === 'verifying'
  const keySaved = keyPhase.kind === 'saved'
  const keyTesting = keyPhase.kind === 'testing'
  const keyVerified = keyPhase.kind === 'viewing' && keyPhase.verified
  const keyError =
    keyPhase.kind === 'editing' || keyPhase.kind === 'viewing' ? keyPhase.error : null
  const keyFieldPhase: KeyFieldPhase = keyVerifying ? 'busy' : keySaved ? 'done' : 'idle'

  const baseUrlDirty = baseUrlDraft.trim() !== savedBaseUrl.trim()

  const setKeyDraft = (next: string) => {
    clearSavedTimer()
    setKeyPhase((prev) => {
      if (prev.kind === 'editing') {
        return { kind: 'editing', draft: next, error: null }
      }
      return { kind: 'editing', draft: next, error: null }
    })
  }

  const startKeyEdit = () => {
    clearSavedTimer()
    setBaseUrlEditing(false)
    setBaseUrlDraft(savedBaseUrl)
    setKeyPhase({ kind: 'editing', draft: '', error: null })
  }

  const cancelKeyEdit = () => {
    clearSavedTimer()
    setKeyPhase({ kind: 'viewing', verified: false, error: null })
  }

  const startBaseUrlEdit = () => {
    clearSavedTimer()
    if (keyPhase.kind === 'editing') {
      setKeyPhase({ kind: 'viewing', verified: false, error: null })
    }
    setBaseUrlDraft(savedBaseUrl)
    setBaseUrlEditing(true)
  }

  const cancelBaseUrlEdit = () => {
    setBaseUrlDraft(savedBaseUrl)
    setBaseUrlEditing(false)
  }

  const handleSubmitKey = async (fromSetup: boolean) => {
    if (keyPhase.kind === 'verifying' || keyPhase.kind === 'saved') {
      return
    }
    const trimmed = keyDraft.trim()
    if (!trimmed) {
      setKeyPhase({ kind: 'editing', draft: keyDraft, error: t('emptyKeyError') })
      return
    }
    clearSavedTimer()
    setKeyPhase({ kind: 'verifying', draft: keyDraft, fromSetup })
    try {
      const result = await port.verifyAndConnectProvider(providerId, trimmed, {
        ...(fromSetup && baseUrlDraft.trim() ? { baseUrlOverride: baseUrlDraft.trim() } : {}),
      })
      if (result.kind !== 'valid') {
        setKeyPhase({
          kind: 'editing',
          draft: keyDraft,
          error: describeVerifyError(result),
        })
        return
      }
      if (fromSetup) {
        const nextEnabled = port.getState().providers[providerId]?.enabledModels ?? []
        setPinnedEnabledIds(new Set(nextEnabled))
      }
      setKeyPhase({ kind: 'saved', draft: keyDraft, fromSetup })
      savedTimerRef.current = setTimeout(() => {
        savedTimerRef.current = null
        setKeyPhase({ kind: 'viewing', verified: true, error: null })
      }, SAVED_HOLD_MS)
    } catch (error) {
      setKeyPhase({
        kind: 'editing',
        draft: keyDraft,
        error: t('quickAddFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    }
  }

  const handleTestKey = async () => {
    if (keyPhase.kind === 'testing' || keyVerifying || keySaved || disconnecting) {
      return
    }
    clearSavedTimer()
    setKeyPhase({ kind: 'testing' })
    try {
      const result = await port.verifyProvider(providerId)
      if (result.kind === 'valid') {
        setKeyPhase({ kind: 'viewing', verified: true, error: null })
      } else {
        setKeyPhase({
          kind: 'viewing',
          verified: false,
          error: describeVerifyError(result),
        })
      }
    } catch (error) {
      setKeyPhase({
        kind: 'viewing',
        verified: false,
        error: t('quickAddFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    }
  }

  const handleSaveBaseUrl = () => {
    const trimmed = baseUrlDraft.trim()
    port.setProviderBaseUrl(providerId, trimmed)
    setBaseUrlDraft(trimmed)
    setBaseUrlEditing(false)
    if (keyPhase.kind === 'viewing' && keyPhase.verified) {
      setKeyPhase({ kind: 'viewing', verified: false, error: null })
    }
  }

  const handleResetBaseUrl = () => {
    port.setProviderBaseUrl(providerId, '')
    setBaseUrlDraft('')
    setBaseUrlEditing(false)
    if (keyPhase.kind === 'viewing' && keyPhase.verified) {
      setKeyPhase({ kind: 'viewing', verified: false, error: null })
    }
  }

  const handleOpenKeyUrl = () => {
    if (meta?.keyUrl) {
      void port.openExternal(meta.keyUrl)
    }
  }

  const titleNode = (
    <span className={styles.drillTitle}>
      <span className={styles.drillMark}>{mark}</span>
      <span>{providerName}</span>
    </span>
  )

  const descriptionNode = showSetupMode ? (
    meta?.keyUrl ? (
      <span className={styles.drillDescRow}>
        <span>{t('notConnected')}</span>
        <InlineLink tone="accent" external onClick={handleOpenKeyUrl}>
          {t('getKey')}
        </InlineLink>
      </span>
    ) : (
      t('notConnected')
    )
  ) : (
    formatModelsCount(enabledSet.size)
  )

  return (
    <div className={styles.root}>
      <DrillInPage
        variant="inline"
        backLabel={t('providersHeading')}
        onBack={onBack}
        title={titleNode}
        description={descriptionNode}
      >
        <div className={styles.sectionsStack}>
          {showSetupMode ? (
            <SettingSection>
              <SettingRow stack>
                <form
                  className={styles.keyForm}
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault()
                    void handleSubmitKey(true)
                  }}
                >
                  <KeyField
                    label={t('apiKeyLabel')}
                    leading={<IconKeyOutline16 />}
                    value={keyDraft}
                    onChange={setKeyDraft}
                    phase={keyFieldPhase}
                    error={keyError}
                    locked={keyVerifying || keySaved}
                    submitDisabled={!keyDraft.trim() || keyVerifying || keySaved}
                    actionLabel={t('connectAction')}
                    busyLabel={t('quickAddConnecting')}
                    showKeyLabel={t('keyShow')}
                    hideKeyLabel={t('keyHide')}
                    autoFocus={!isMobile}
                    placeholder={t('providerKeyPlaceholder', { provider: providerName })}
                  />
                  <Disclosure label={t('baseUrlCustomDisclosure')}>
                    <div className={styles.disclosureBody}>
                      <TextField
                        label={t('baseUrlRowLabel')}
                        monospace
                        disabled={keyVerifying || keySaved}
                        value={baseUrlDraft}
                        onChange={(e) => setBaseUrlDraft(e.target.value)}
                        placeholder={meta?.baseUrl ?? t('baseUrlPlaceholder')}
                      />
                    </div>
                  </Disclosure>
                </form>
              </SettingRow>
            </SettingSection>
          ) : (
            <>
              <SettingSection title={t('modelsSection')}>
                {showModelSearch ? (
                  <div className={styles.modelSearchBar}>
                    <TextField
                      compact
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={t('searchModelsPlaceholder')}
                    />
                  </div>
                ) : null}
                <div className={styles.modelList}>
                  {visibleModels.length === 0 ? (
                    <div className={styles.emptyModels}>{t('noModelsFound')}</div>
                  ) : (
                    visibleModels.map((m) => {
                      const checked = enabledSet.has(m.id)
                      return (
                        <GroupedRow
                          key={m.id}
                          title={m.name}
                          meta={m.id}
                          action={
                            <Switch
                              checked={checked}
                              onChange={(next) => port.toggleModel(providerId, m.id, next)}
                              aria-label={m.name}
                            />
                          }
                        />
                      )
                    })
                  )}
                  {isTruncated ? (
                    <div className={styles.truncatedHint}>
                      {t('modelsTruncatedHint', {
                        shown: visibleModels.length,
                        total: filteredModels.length,
                      })}
                    </div>
                  ) : null}
                </div>
              </SettingSection>

              <SettingSection title={t('connectionSection')}>
                {keyEditing ? (
                  <SettingRow stack>
                    <form
                      className={styles.keyForm}
                      noValidate
                      onSubmit={(event) => {
                        event.preventDefault()
                        void handleSubmitKey(false)
                      }}
                    >
                      <KeyField
                        label={t('apiKeyLabel')}
                        leading={<IconKeyOutline16 />}
                        value={keyDraft}
                        onChange={setKeyDraft}
                        phase={keyFieldPhase}
                        error={keyError}
                        locked={keyVerifying || keySaved}
                        submitDisabled={!keyDraft.trim() || keyVerifying || keySaved}
                        actionLabel={t('save')}
                        busyLabel={t('quickAddConnecting')}
                        showKeyLabel={t('keyShow')}
                        hideKeyLabel={t('keyHide')}
                        autoFocus={!isMobile}
                        placeholder={t('replaceProviderKeyPlaceholder', { provider: providerName })}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.stopPropagation()
                            cancelKeyEdit()
                          }
                        }}
                      />
                      <div className={styles.editorFooter}>
                        <Button
                          variant="outlined"
                          size="s"
                          shape="rounded"
                          disabled={keyVerifying || keySaved}
                          onClick={cancelKeyEdit}
                        >
                          {t('cancel')}
                        </Button>
                        {meta?.keyUrl ? (
                          <InlineLink tone="accent" external onClick={handleOpenKeyUrl}>
                            {t('getKey')}
                          </InlineLink>
                        ) : null}
                      </div>
                    </form>
                  </SettingRow>
                ) : (
                  <SettingRow
                    label={
                      <span className={styles.rowTitleWithBadge}>
                        <span>{t('apiKeyLabel')}</span>
                        {keyVerified ? <Badge tone="success">{t('keyVerified')}</Badge> : null}
                      </span>
                    }
                    description={
                      <span className={styles.savedKeyStack}>
                        <span className={styles.savedMask}>{keyHint ?? t('keySaved')}</span>
                        {keyError ? (
                          <span role="alert" aria-live="assertive" className={styles.statusError}>
                            {keyError}
                          </span>
                        ) : null}
                      </span>
                    }
                    action={
                      <div className={styles.actionRow}>
                        <Button
                          variant="outlined"
                          size="s"
                          shape="rounded"
                          loading={keyTesting}
                          disabled={keyTesting || disconnecting}
                          onClick={() => void handleTestKey()}
                        >
                          {keyTesting ? t('keyTesting') : t('keyTest')}
                        </Button>
                        <Button
                          variant="outlined"
                          size="s"
                          shape="rounded"
                          disabled={keyTesting || disconnecting}
                          onClick={startKeyEdit}
                        >
                          {t('keyChange')}
                        </Button>
                      </div>
                    }
                  />
                )}

                {baseUrlEditing ? (
                  <SettingRow stack>
                    <form
                      className={styles.keyForm}
                      noValidate
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (baseUrlDirty) {
                          handleSaveBaseUrl()
                        }
                      }}
                    >
                      <TextField
                        label={t('baseUrlRowLabel')}
                        monospace
                        autoFocus={!isMobile}
                        value={baseUrlDraft}
                        onChange={(e) => setBaseUrlDraft(e.target.value)}
                        placeholder={meta?.baseUrl ?? t('baseUrlPlaceholder')}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.stopPropagation()
                            cancelBaseUrlEdit()
                          }
                        }}
                      />
                      <div className={styles.editorFooter}>
                        <div className={styles.actionRow}>
                          <Button
                            type="submit"
                            variant="primary"
                            size="s"
                            shape="rounded"
                            disabled={!baseUrlDirty}
                          >
                            {t('save')}
                          </Button>
                          <Button
                            variant="outlined"
                            size="s"
                            shape="rounded"
                            onClick={cancelBaseUrlEdit}
                          >
                            {t('cancel')}
                          </Button>
                        </div>
                        {savedBaseUrl ? (
                          <Button
                            variant="ghost"
                            size="s"
                            shape="rounded"
                            onClick={handleResetBaseUrl}
                          >
                            {t('baseUrlReset')}
                          </Button>
                        ) : null}
                      </div>
                    </form>
                  </SettingRow>
                ) : (
                  <SettingRow
                    label={t('baseUrlRowLabel')}
                    description={
                      savedBaseUrl ? (
                        <span className={styles.monoValue}>{savedBaseUrl}</span>
                      ) : (
                        t('baseUrlDefault')
                      )
                    }
                    action={
                      <Button
                        variant="outlined"
                        size="s"
                        shape="rounded"
                        disabled={disconnecting}
                        onClick={startBaseUrlEdit}
                      >
                        {t('baseUrlEdit')}
                      </Button>
                    }
                  />
                )}
              </SettingSection>

              <SettingSection>
                <SettingRow
                  label={t('disconnectProvider', { provider: providerName })}
                  description={t('disconnectProviderDescription')}
                  action={
                    <SettingInlineConfirm
                      confirming={confirmDisconnect}
                      triggerLabel={t('disconnectAction')}
                      confirmLabel={t('disconnectConfirm')}
                      cancelLabel={t('cancel')}
                      triggerVariant="dangerOutlined"
                      align="end"
                      busy={disconnecting}
                      onOpen={() => setConfirmDisconnect(true)}
                      onCancel={() => setConfirmDisconnect(false)}
                      onConfirm={async () => {
                        setDisconnecting(true)
                        try {
                          await port.removeProvider(providerId)
                          onBack()
                        } finally {
                          setDisconnecting(false)
                        }
                      }}
                    />
                  }
                />
              </SettingSection>
            </>
          )}
        </div>
      </DrillInPage>
    </div>
  )
}
