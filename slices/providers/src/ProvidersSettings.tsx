import {
  Badge,
  Button,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconPlusOutline14,
  IconRefreshOutline16,
  SegmentedControl,
  SettingRow,
  Switch,
  TextField,
} from '@deepseek-chat/lib-ui'
import clsx from 'clsx'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { FEATURED_PROVIDER_ORDER, KNOWN_PROVIDERS } from './catalog.js'
import { detectProviderFromKey } from './detect.js'
import { providersMessages } from './messages.js'
import type {
  CustomEndpointConfig,
  ProviderVerifyResult,
  ProvidersState,
  WireFormat,
} from './types.js'
import styles from './ProvidersSettings.module.css'

export type ProvidersSettingsPort = {
  readonly getState: () => ProvidersState
  readonly subscribe: (listener: () => void) => () => void
  readonly setEnabled: (enabled: boolean) => void
  readonly verifyAndConnectProvider: (
    providerId: string,
    apiKey: string,
    options?: { readonly baseUrlOverride?: string }
  ) => Promise<ProviderVerifyResult>
  readonly removeProvider: (providerId: string) => Promise<void>
  readonly toggleModel: (providerId: string, modelId: string, enabled: boolean) => void
  readonly setProviderBaseUrl: (providerId: string, baseUrl: string) => void
  readonly probeCustomEndpoint: (params: {
    readonly baseUrl: string
    readonly wire: WireFormat
    readonly apiKey?: string | null
  }) => Promise<ProviderVerifyResult>
  readonly saveCustomEndpoint: (
    config: Omit<CustomEndpointConfig, 'id'> & { readonly id?: string },
    apiKey?: string | null
  ) => Promise<CustomEndpointConfig>
  readonly removeCustomEndpoint: (id: string) => Promise<void>
  readonly refreshCatalog: (force?: boolean) => Promise<boolean>
  readonly openExternal: (url: string) => Promise<void>
}

type DrillView =
  | { readonly kind: 'list' }
  | { readonly kind: 'provider'; readonly providerId: string }
  | { readonly kind: 'custom'; readonly endpointId: string | null }

export const createProvidersSettingsView = (port: ProvidersSettingsPort) => {
  const ProvidersSettings = () => {
    const t = providersMessages.useTranslate()
    const state = useSyncExternalStore(port.subscribe, port.getState, port.getState)
    const [view, setView] = useState<DrillView>({ kind: 'list' })
    const [quickKey, setQuickKey] = useState('')
    const [chosenProviderId, setChosenProviderId] = useState<string>('')
    const [verifying, setVerifying] = useState(false)
    const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null)
    const [refreshingCatalog, setRefreshingCatalog] = useState(false)

    // Drill-in states
    const [modelSearch, setModelSearch] = useState('')
    const [replaceKeyInput, setReplaceKeyInput] = useState('')
    const [baseUrlInput, setBaseUrlInput] = useState('')
    const [confirmRemove, setConfirmRemove] = useState(false)

    // Custom endpoint editor states
    const [customName, setCustomName] = useState('')
    const [customUrl, setCustomUrl] = useState('')
    const [customKey, setCustomKey] = useState('')
    const [customWire, setCustomWire] = useState<WireFormat>('openai')
    const [customManualModels, setCustomManualModels] = useState('')
    const [customProbing, setCustomProbing] = useState(false)

    const detection = useMemo(() => detectProviderFromKey(quickKey), [quickKey])
    const effectiveProviderId = useMemo(() => {
      if (detection.kind === 'exact') {
        return detection.providerId
      }
      if (detection.kind === 'ambiguous') {
        return chosenProviderId && detection.candidates.includes(chosenProviderId)
          ? chosenProviderId
          : (detection.candidates[0] ?? 'openai')
      }
      return chosenProviderId
    }, [detection, chosenProviderId])

    const connectedSet = useMemo(
      () => new Set(state.connectedProviderIds),
      [state.connectedProviderIds]
    )

    const describeVerifyError = (result: ProviderVerifyResult): string => {
      if (result.kind === 'invalid') {
        return t('quickAddInvalid')
      }
      if (result.kind === 'unreachable') {
        return t('quickAddUnreachable')
      }
      if (result.kind === 'failed') {
        return t('quickAddFailed', { message: result.message })
      }
      return ''
    }

    const handleQuickConnect = async () => {
      const key = quickKey.trim()
      if (!key || !effectiveProviderId || verifying) {
        return
      }
      setVerifying(true)
      setFeedback(null)
      try {
        const result = await port.verifyAndConnectProvider(effectiveProviderId, key)
        if (result.kind === 'valid') {
          const updated = port.getState()
          const count = updated.providers[effectiveProviderId]?.enabledModels.length ?? 0
          const providerName = KNOWN_PROVIDERS[effectiveProviderId]?.name ?? effectiveProviderId
          setQuickKey('')
          setChosenProviderId('')
          setFeedback({
            text: t('quickAddConnected', { provider: providerName, count }),
            error: false,
          })
        } else {
          setFeedback({ text: describeVerifyError(result), error: true })
        }
      } finally {
        setVerifying(false)
      }
    }

    const openProviderDrill = (providerId: string) => {
      setModelSearch('')
      setReplaceKeyInput('')
      setBaseUrlInput(state.providers[providerId]?.baseUrlOverride ?? '')
      setConfirmRemove(false)
      setFeedback(null)
      setView({ kind: 'provider', providerId })
    }

    const openCustomDrill = (endpoint: CustomEndpointConfig | null) => {
      setCustomName(endpoint?.name ?? '')
      setCustomUrl(endpoint?.baseUrl ?? 'http://localhost:11434/v1')
      setCustomKey('')
      setCustomWire(endpoint?.wire ?? 'openai')
      setCustomManualModels(endpoint ? endpoint.enabledModels.join(', ') : '')
      setConfirmRemove(false)
      setFeedback(null)
      setView({ kind: 'custom', endpointId: endpoint?.id ?? null })
    }

    const toggleRow = (
      <SettingRow
        label={t('byokToggleLabel')}
        description={t('byokToggleDescription')}
        action={
          <Switch
            checked={state.enabled}
            onChange={(next) => port.setEnabled(next)}
            aria-label={t('byokToggleLabel')}
          />
        }
      />
    )

    if (!state.enabled) {
      return <>{toggleRow}</>
    }

    if (view.kind === 'provider') {
      const providerId = view.providerId
      const meta = KNOWN_PROVIDERS[providerId]
      const catalogProvider = state.catalog.providers[providerId]
      const providerName = meta?.name ?? catalogProvider?.name ?? providerId
      const isConnected = connectedSet.has(providerId)
      const configured = state.providers[providerId]
      const enabledSet = new Set(configured?.enabledModels ?? [])
      const q = modelSearch.trim().toLowerCase()
      const catalogModels = (catalogProvider?.models ?? []).filter((m) =>
        q ? m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) : true
      )

      return (
        <div className={styles.container}>
          <div className={styles.drillHeader}>
            <div className={styles.drillTitle}>
              <Button
                variant="ghost"
                size="s"
                icon={<IconChevronLeftOutline14 />}
                onClick={() => setView({ kind: 'list' })}
              >
                {t('back')}
              </Button>
              <span>{providerName}</span>
            </div>
            {meta?.keyUrl ? (
              <Button
                variant="secondary"
                size="s"
                onClick={() => {
                  void port.openExternal(meta.keyUrl)
                }}
              >
                {t('getKey')}
              </Button>
            ) : null}
          </div>

          <div className={styles.formStack}>
            <div className={styles.quickAddRow}>
              <TextField
                containerClassName={styles.quickAddField}
                type="password"
                compact
                monospace
                value={replaceKeyInput}
                onChange={(e) => setReplaceKeyInput(e.target.value)}
                placeholder={isConnected ? t('replaceKey') : t('quickAddPlaceholder')}
              />
              <Button
                variant="primary"
                size="s"
                disabled={!replaceKeyInput.trim() || verifying}
                loading={verifying}
                onClick={async () => {
                  setVerifying(true)
                  setFeedback(null)
                  try {
                    const res = await port.verifyAndConnectProvider(providerId, replaceKeyInput, {
                      baseUrlOverride: baseUrlInput,
                    })
                    if (res.kind === 'valid') {
                      setReplaceKeyInput('')
                      const count = port.getState().providers[providerId]?.enabledModels.length ?? 0
                      setFeedback({
                        text: t('quickAddConnected', { provider: providerName, count }),
                        error: false,
                      })
                    } else {
                      setFeedback({ text: describeVerifyError(res), error: true })
                    }
                  } finally {
                    setVerifying(false)
                  }
                }}
              >
                {verifying ? t('quickAddConnecting') : t('save')}
              </Button>
            </div>

            {feedback ? (
              <div className={feedback.error ? styles.statusError : styles.statusOk}>
                {feedback.text}
              </div>
            ) : null}

            <div className={styles.quickAddRow}>
              <TextField
                containerClassName={styles.quickAddField}
                label={t('baseUrlLabel')}
                compact
                monospace
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder={meta?.baseUrl ?? t('baseUrlPlaceholder')}
              />
              <Button
                variant="secondary"
                size="s"
                onClick={() => port.setProviderBaseUrl(providerId, baseUrlInput)}
              >
                {t('save')}
              </Button>
            </div>

            {isConnected ? (
              <>
                <TextField
                  compact
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder={t('searchModelsPlaceholder')}
                />
                <div className={styles.modelList}>
                  {catalogModels.length === 0 ? (
                    <div className={styles.emptyModels}>{t('noModelsFound')}</div>
                  ) : (
                    catalogModels.slice(0, 80).map((m) => {
                      const checked = enabledSet.has(m.id)
                      return (
                        <div key={m.id} className={styles.modelRow}>
                          <div className={styles.modelInfo}>
                            <span className={styles.modelName}>{m.name}</span>
                            <span className={styles.modelId}>{m.id}</span>
                          </div>
                          <Switch
                            checked={checked}
                            onChange={(next) => port.toggleModel(providerId, m.id, next)}
                            aria-label={m.name}
                          />
                        </div>
                      )
                    })
                  )}
                </div>

                <div className={styles.actionRow}>
                  {!confirmRemove ? (
                    <Button
                      variant="dangerOutlined"
                      size="s"
                      onClick={() => setConfirmRemove(true)}
                    >
                      {t('removeProvider')}
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="danger"
                        size="s"
                        onClick={async () => {
                          await port.removeProvider(providerId)
                          setView({ kind: 'list' })
                        }}
                      >
                        {t('removeProviderConfirm')}
                      </Button>
                      <Button variant="ghost" size="s" onClick={() => setConfirmRemove(false)}>
                        {t('cancel')}
                      </Button>
                    </>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )
    }

    if (view.kind === 'custom') {
      const existing = view.endpointId
        ? (state.customEndpoints.find((e) => e.id === view.endpointId) ?? null)
        : null

      return (
        <div className={styles.container}>
          <div className={styles.drillHeader}>
            <div className={styles.drillTitle}>
              <Button
                variant="ghost"
                size="s"
                icon={<IconChevronLeftOutline14 />}
                onClick={() => setView({ kind: 'list' })}
              >
                {t('back')}
              </Button>
              <span>{existing ? existing.name : t('addCustomButton')}</span>
            </div>
          </div>

          <div className={styles.formStack}>
            <TextField
              label={t('customNameLabel')}
              compact
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder={t('customNamePlaceholder')}
            />
            <TextField
              label={t('customUrlLabel')}
              compact
              monospace
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              placeholder={t('customUrlPlaceholder')}
            />
            <TextField
              label={t('customKeyLabel')}
              type="password"
              compact
              monospace
              value={customKey}
              onChange={(e) => setCustomKey(e.target.value)}
              placeholder={t('customKeyPlaceholder')}
            />
            <SegmentedControl<WireFormat>
              ariaLabel={t('customWireLabel')}
              value={customWire}
              onChange={setCustomWire}
              options={[
                { value: 'openai', label: t('customWireOpenAI') },
                { value: 'openai-responses', label: t('customWireResponses') },
                { value: 'anthropic', label: t('customWireAnthropic') },
                { value: 'gemini-interactions', label: t('customWireGeminiInteractions') },
                { value: 'gemini', label: t('customWireGemini') },
              ]}
            />
            <TextField
              label={t('customModelsManual')}
              compact
              monospace
              value={customManualModels}
              onChange={(e) => setCustomManualModels(e.target.value)}
              placeholder={t('customModelsManualPlaceholder')}
            />

            {feedback ? (
              <div className={feedback.error ? styles.statusError : styles.statusOk}>
                {feedback.text}
              </div>
            ) : null}

            <div className={styles.actionRow}>
              <Button
                variant="primary"
                size="s"
                disabled={!customUrl.trim() || customProbing}
                loading={customProbing}
                onClick={async () => {
                  setCustomProbing(true)
                  setFeedback(null)
                  try {
                    const manual = customManualModels
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                    const probe = await port.probeCustomEndpoint({
                      baseUrl: customUrl,
                      wire: customWire,
                      apiKey: customKey || null,
                    })
                    const discovered = probe.kind === 'valid' ? (probe.availableModelIds ?? []) : []
                    const enabledModels = manual.length > 0 ? manual : discovered.slice(0, 5)
                    if (probe.kind !== 'valid' && enabledModels.length === 0) {
                      setFeedback({ text: describeVerifyError(probe), error: true })
                      return
                    }
                    await port.saveCustomEndpoint(
                      {
                        ...(existing ? { id: existing.id } : {}),
                        name: customName.trim() || 'Custom Endpoint',
                        baseUrl: customUrl.trim(),
                        wire: customWire,
                        allowEmptyKey: !customKey.trim(),
                        enabledModels,
                        discoveredModels: discovered,
                      },
                      customKey.trim() ? customKey.trim() : existing ? undefined : null
                    )
                    setView({ kind: 'list' })
                  } finally {
                    setCustomProbing(false)
                  }
                }}
              >
                {customProbing ? t('customProbing') : t('customProbeButton')}
              </Button>
              {existing ? (
                <Button
                  variant="dangerOutlined"
                  size="s"
                  onClick={async () => {
                    await port.removeCustomEndpoint(existing.id)
                    setView({ kind: 'list' })
                  }}
                >
                  {t('removeProvider')}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      )
    }

    const connectedFeatured = FEATURED_PROVIDER_ORDER.filter((id) => connectedSet.has(id))
    const availableFeatured = FEATURED_PROVIDER_ORDER.filter((id) => !connectedSet.has(id))

    return (
      <>
        {toggleRow}
        <div className={styles.container}>
          <div className={styles.quickAdd}>
            <div className={styles.quickAddRow}>
              <TextField
                containerClassName={styles.quickAddField}
                type="password"
                compact
                monospace
                value={quickKey}
                onChange={(e) => {
                  setQuickKey(e.target.value)
                  setFeedback(null)
                }}
                placeholder={t('quickAddPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleQuickConnect()
                  }
                }}
              />
              <Button
                variant="primary"
                size="s"
                disabled={!quickKey.trim() || !effectiveProviderId || verifying}
                loading={verifying}
                onClick={() => {
                  void handleQuickConnect()
                }}
              >
                {verifying ? t('quickAddConnecting') : t('quickAddConnect')}
              </Button>
            </div>

            {detection.kind === 'exact' ? (
              <div className={styles.detectedRow}>
                <Badge tone="accent">
                  {t('quickAddDetected', {
                    provider: KNOWN_PROVIDERS[detection.providerId]?.name ?? detection.providerId,
                  })}
                </Badge>
              </div>
            ) : quickKey.trim() ? (
              <div className={styles.detectedRow}>
                <span>{t('quickAddPickProvider')}</span>
                {(detection.kind === 'ambiguous'
                  ? detection.candidates
                  : FEATURED_PROVIDER_ORDER
                ).map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={clsx(
                      styles.candidateChip,
                      effectiveProviderId === id && styles.candidateChipActive
                    )}
                    onClick={() => setChosenProviderId(id)}
                  >
                    {KNOWN_PROVIDERS[id]?.name ?? id}
                  </button>
                ))}
              </div>
            ) : null}

            {feedback ? (
              <div className={feedback.error ? styles.statusError : styles.statusOk}>
                {feedback.text}
              </div>
            ) : null}
          </div>

          {connectedFeatured.length > 0 ? (
            <>
              <div className={styles.sectionHeader}>
                <span>{t('connectedHeading')}</span>
                <Button
                  variant="ghost"
                  size="s"
                  icon={<IconRefreshOutline16 />}
                  disabled={refreshingCatalog}
                  onClick={async () => {
                    setRefreshingCatalog(true)
                    try {
                      await port.refreshCatalog(true)
                    } finally {
                      setRefreshingCatalog(false)
                    }
                  }}
                >
                  {refreshingCatalog ? t('refreshingCatalog') : t('refreshCatalog')}
                </Button>
              </div>
              <div className={styles.providerList}>
                {connectedFeatured.map((id) => {
                  const count = state.providers[id]?.enabledModels.length ?? 0
                  return (
                    <button
                      key={id}
                      type="button"
                      className={styles.providerRow}
                      onClick={() => openProviderDrill(id)}
                    >
                      <div className={styles.providerMeta}>
                        <span className={styles.providerName}>
                          {KNOWN_PROVIDERS[id]?.name ?? id}
                        </span>
                        <span className={styles.providerSub}>{t('modelsCount', { count })}</span>
                      </div>
                      <span className={styles.providerTrailing}>
                        <IconChevronRightOutline14 />
                      </span>
                    </button>
                  )
                })}
              </div>
            </>
          ) : null}

          <div className={styles.sectionHeader}>
            <span>{t('availableHeading')}</span>
          </div>
          <div className={styles.providerList}>
            {availableFeatured.map((id) => (
              <button
                key={id}
                type="button"
                className={styles.providerRow}
                onClick={() => openProviderDrill(id)}
              >
                <div className={styles.providerMeta}>
                  <span className={styles.providerName}>{KNOWN_PROVIDERS[id]?.name ?? id}</span>
                  <span className={styles.providerSub}>{t('notConnected')}</span>
                </div>
                <span className={styles.providerTrailing}>
                  <IconChevronRightOutline14 />
                </span>
              </button>
            ))}
          </div>

          <div className={styles.sectionHeader}>
            <span>{t('customHeading')}</span>
          </div>
          {state.customEndpoints.length > 0 ? (
            <div className={styles.providerList}>
              {state.customEndpoints.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  className={styles.providerRow}
                  onClick={() => openCustomDrill(ep)}
                >
                  <div className={styles.providerMeta}>
                    <span className={styles.providerName}>{ep.name}</span>
                    <span className={styles.providerSub}>
                      {t('modelsCount', { count: ep.enabledModels.length })}
                    </span>
                  </div>
                  <span className={styles.providerTrailing}>
                    <IconChevronRightOutline14 />
                  </span>
                </button>
              ))}
            </div>
          ) : null}
          <div className={styles.actionRow}>
            <Button
              variant="secondary"
              size="s"
              icon={<IconPlusOutline14 />}
              onClick={() => openCustomDrill(null)}
            >
              {t('addCustomButton')}
            </Button>
          </div>
        </div>
      </>
    )
  }

  return ProvidersSettings
}
