import {
  ActionKeyField,
  Badge,
  Button,
  DrillInPage,
  GroupedList,
  GroupedRow,
  IconChevronRightOutline14,
  IconPlusOutline14,
  IconRefreshOutline16,
  IconServerOutline24,
  InlineLink,
  PasswordField,
  SegmentedControl,
  Select,
  SettingInlineConfirm,
  Switch,
  TextField,
  TileButton,
  TileGrid,
  boxOf,
  flyNode,
  useEnterOnChange,
  type ActionKeyFieldPhase,
  type ElementBox,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react'
import {
  FEATURED_PROVIDER_ORDER,
  KNOWN_PROVIDERS,
  LOCAL_PRESET_URLS,
  detectProviderFromKey,
  getProviderMark,
  providersMessages,
  type CustomEndpointConfig,
  type LocalPreset,
  type ProviderVerifyResult,
  type ProvidersSettingsPort,
  type WireFormat,
} from '../../kernel/index.js'
import styles from './ProvidersSettings.module.css'

type DrillView =
  | { readonly kind: 'list' }
  | { readonly kind: 'provider'; readonly providerId: string }
  | { readonly kind: 'custom'; readonly endpointId: string | null }

type PendingMarkFlight = {
  readonly targetSelector: string
  readonly svg: SVGElement
  readonly from: ElementBox
}

const SettingsProviderMark = ({ id }: { readonly id: string }) => {
  const mark = getProviderMark(id)
  if (!mark) {
    return <IconServerOutline24 />
  }
  return (
    <svg viewBox={mark.viewBox} fill="none" aria-hidden="true" focusable="false">
      {mark.paths.map((path, index) => (
        <path
          key={index}
          d={path.d}
          fill="currentColor"
          opacity={path.opacity}
          transform={path.transform}
        />
      ))}
    </svg>
  )
}

export const createProvidersSettingsView = (port: ProvidersSettingsPort) => {
  const ProvidersSettings = () => {
    const t = providersMessages.useTranslate()
    const state = useSyncExternalStore(port.subscribe, port.getState, port.getState)
    const rootRef = useRef<HTMLDivElement>(null)
    const flightLayerRef = useRef<HTMLDivElement>(null)
    const feedbackRef = useRef<HTMLDivElement>(null)
    const pendingFlightRef = useRef<PendingMarkFlight | null>(null)

    const [view, setView] = useState<DrillView>({ kind: 'list' })
    const [quickKey, setQuickKey] = useState('')
    const [chosenProviderId, setChosenProviderId] = useState<string>('')
    const [quickPhase, setQuickPhase] = useState<ActionKeyFieldPhase>('idle')
    const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null)
    const [refreshingCatalog, setRefreshingCatalog] = useState(false)

    // Drill-in states
    const [modelSearch, setModelSearch] = useState('')
    const [replaceKeyInput, setReplaceKeyInput] = useState('')
    const [replacePhase, setReplacePhase] = useState<ActionKeyFieldPhase>('idle')
    const [baseUrlInput, setBaseUrlInput] = useState('')
    const [confirmRemove, setConfirmRemove] = useState(false)

    // Custom endpoint editor states
    const [customPreset, setCustomPreset] = useState<LocalPreset>('ollama')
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

    useEnterOnChange(feedbackRef, feedback ? `${feedback.error}:${feedback.text}` : '')

    // Runs any queued shared-element mark flight after the destination view paints.
    useLayoutEffect(() => {
      const pending = pendingFlightRef.current
      const root = rootRef.current
      const layer = flightLayerRef.current
      if (!pending || !root || !layer) {
        return
      }
      pendingFlightRef.current = null
      const target = root.querySelector<HTMLElement>(pending.targetSelector)
      if (!target) {
        return
      }
      const to = boxOf(target, root)
      target.style.visibility = 'hidden'
      const { animation } = flyNode(layer, pending.svg, pending.from, to, {
        duration: 360,
        className: styles.flightMark,
        autoRemove: true,
      })
      if (!animation) {
        target.style.visibility = ''
        return
      }
      const reveal = () => {
        target.style.visibility = ''
      }
      animation.addEventListener('finish', reveal, { once: true })
      animation.addEventListener('cancel', reveal, { once: true })
      return () => {
        animation.cancel()
        target.style.visibility = ''
      }
    }, [view, state.connectedProviderIds.length])

    const queueFlightFromElement = (sourceEl: Element | null, targetSelector: string) => {
      const root = rootRef.current
      const svg = sourceEl?.querySelector('svg')
      if (!root || !svg) {
        return
      }
      pendingFlightRef.current = {
        targetSelector,
        svg,
        from: boxOf(svg, root),
      }
    }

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
      if (!key || !effectiveProviderId || quickPhase !== 'idle') {
        return
      }
      setQuickPhase('busy')
      setFeedback(null)
      try {
        const result = await port.verifyAndConnectProvider(effectiveProviderId, key)
        if (result.kind === 'valid') {
          const updated = port.getState()
          const count = updated.providers[effectiveProviderId]?.enabledModels.length ?? 0
          const providerName = KNOWN_PROVIDERS[effectiveProviderId]?.name ?? effectiveProviderId
          const leadingMark = rootRef.current?.querySelector('[data-quick-mark]') ?? null
          queueFlightFromElement(leadingMark, `[data-connected-mark="${effectiveProviderId}"]`)
          setQuickPhase('done')
          setFeedback({
            text: t('quickAddConnected', { provider: providerName, count }),
            error: false,
          })
          window.setTimeout(() => {
            setQuickKey('')
            setChosenProviderId('')
            setQuickPhase('idle')
          }, 700)
        } else {
          setQuickPhase('idle')
          setFeedback({ text: describeVerifyError(result), error: true })
        }
      } catch {
        setQuickPhase('idle')
      }
    }

    const openProviderDrill = (providerId: string, event?: MouseEvent<HTMLElement>) => {
      if (event) {
        queueFlightFromElement(event.currentTarget, '[data-drill-mark]')
      }
      setModelSearch('')
      setReplaceKeyInput('')
      setReplacePhase('idle')
      setBaseUrlInput(state.providers[providerId]?.baseUrlOverride ?? '')
      setConfirmRemove(false)
      setFeedback(null)
      setView({ kind: 'provider', providerId })
    }

    const openCustomDrill = (endpoint: CustomEndpointConfig | null) => {
      const preset: LocalPreset = endpoint ? 'custom' : 'ollama'
      setCustomPreset(preset)
      setCustomName(endpoint?.name ?? '')
      setCustomUrl(endpoint?.baseUrl ?? LOCAL_PRESET_URLS.ollama)
      setCustomKey('')
      setCustomWire(endpoint?.wire ?? 'openai')
      setCustomManualModels(endpoint ? endpoint.enabledModels.join(', ') : '')
      setConfirmRemove(false)
      setFeedback(null)
      setView({ kind: 'custom', endpointId: endpoint?.id ?? null })
    }

    const wireOptions: readonly { readonly value: WireFormat; readonly label: string }[] = [
      { value: 'openai', label: t('customWireOpenAI') },
      { value: 'openai-responses', label: t('customWireResponses') },
      { value: 'anthropic', label: t('customWireAnthropic') },
      { value: 'gemini-interactions', label: t('customWireGeminiInteractions') },
      { value: 'gemini', label: t('customWireGemini') },
    ]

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
        <div ref={rootRef} className={styles.root}>
          <DrillInPage
            variant="inline"
            backLabel={t('back')}
            onBack={() => setView({ kind: 'list' })}
            title={
              <span className={styles.drillTitle}>
                <span className={styles.drillMark} data-drill-mark="">
                  <SettingsProviderMark id={providerId} />
                </span>
                <span>{providerName}</span>
              </span>
            }
            description={
              meta?.keyUrl ? (
                <span className={styles.drillDescRow}>
                  <span>
                    {isConnected ? t('modelsCount', { count: enabledSet.size }) : t('notConnected')}
                  </span>
                  <InlineLink
                    tone="accent"
                    external
                    onClick={() => {
                      void port.openExternal(meta.keyUrl)
                    }}
                  >
                    {t('getKey')}
                  </InlineLink>
                </span>
              ) : isConnected ? (
                t('modelsCount', { count: enabledSet.size })
              ) : (
                t('notConnected')
              )
            }
          >
            <div className={styles.formStack}>
              <form
                noValidate
                onSubmit={async (event) => {
                  event.preventDefault()
                  if (!replaceKeyInput.trim() || replacePhase !== 'idle') {
                    return
                  }
                  setReplacePhase('busy')
                  setFeedback(null)
                  try {
                    const res = await port.verifyAndConnectProvider(providerId, replaceKeyInput, {
                      baseUrlOverride: baseUrlInput,
                    })
                    if (res.kind === 'valid') {
                      const count = port.getState().providers[providerId]?.enabledModels.length ?? 0
                      setReplacePhase('done')
                      setFeedback({
                        text: t('quickAddConnected', { provider: providerName, count }),
                        error: false,
                      })
                      window.setTimeout(() => {
                        setReplaceKeyInput('')
                        setReplacePhase('idle')
                      }, 700)
                    } else {
                      setReplacePhase('idle')
                      setFeedback({ text: describeVerifyError(res), error: true })
                    }
                  } catch {
                    setReplacePhase('idle')
                  }
                }}
              >
                <ActionKeyField
                  value={replaceKeyInput}
                  onChange={(next) => {
                    setReplaceKeyInput(next)
                    setFeedback(null)
                  }}
                  phase={replacePhase}
                  error={Boolean(feedback?.error)}
                  locked={replacePhase !== 'idle'}
                  submitDisabled={!replaceKeyInput.trim() || replacePhase !== 'idle'}
                  submitLabel={replacePhase === 'busy' ? t('quickAddConnecting') : t('save')}
                  placeholder={isConnected ? t('replaceKey') : t('quickAddPlaceholder')}
                />
              </form>

              <div ref={feedbackRef} className={styles.feedbackSlot}>
                {feedback ? (
                  <div className={feedback.error ? styles.statusError : styles.statusOk}>
                    {feedback.text}
                  </div>
                ) : null}
              </div>

              <div className={styles.inlineRow}>
                <TextField
                  containerClassName={styles.inlineField}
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
                  <GroupedList className={styles.modelList}>
                    {catalogModels.length === 0 ? (
                      <div className={styles.emptyModels}>{t('noModelsFound')}</div>
                    ) : (
                      catalogModels.slice(0, 80).map((m) => {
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
                  </GroupedList>

                  <div className={styles.actionRow}>
                    <SettingInlineConfirm
                      confirming={confirmRemove}
                      triggerLabel={t('removeProvider')}
                      confirmLabel={t('removeProviderConfirm')}
                      cancelLabel={t('cancel')}
                      triggerVariant="dangerOutlined"
                      align="start"
                      onOpen={() => setConfirmRemove(true)}
                      onCancel={() => setConfirmRemove(false)}
                      onConfirm={async () => {
                        await port.removeProvider(providerId)
                        setView({ kind: 'list' })
                      }}
                    />
                  </div>
                </>
              ) : null}
            </div>
          </DrillInPage>
          <div ref={flightLayerRef} className={styles.flightLayer} aria-hidden="true" />
        </div>
      )
    }

    if (view.kind === 'custom') {
      const existing = view.endpointId
        ? (state.customEndpoints.find((e) => e.id === view.endpointId) ?? null)
        : null
      const existingHasKey = Boolean(existing && connectedSet.has(existing.id))
      const isCustomPreset = Boolean(existing) || customPreset === 'custom'

      return (
        <div ref={rootRef} className={styles.root}>
          <DrillInPage
            variant="inline"
            backLabel={t('back')}
            backDisabled={customProbing}
            onBack={() => setView({ kind: 'list' })}
            title={existing ? existing.name : t('addCustomButton')}
          >
            <div className={styles.formStack}>
              {!existing ? (
                <SegmentedControl<LocalPreset>
                  ariaLabel={t('customHeading')}
                  size="md"
                  value={customPreset}
                  options={[
                    { value: 'ollama', label: 'Ollama', disabled: customProbing },
                    { value: 'lmstudio', label: 'LM Studio', disabled: customProbing },
                    { value: 'custom', label: t('customNameLabel'), disabled: customProbing },
                  ]}
                  onChange={(preset) => {
                    setCustomPreset(preset)
                    if (preset === 'ollama') {
                      setCustomName('Ollama')
                      setCustomUrl(LOCAL_PRESET_URLS.ollama)
                      setCustomWire('openai')
                    } else if (preset === 'lmstudio') {
                      setCustomName('LM Studio')
                      setCustomUrl(LOCAL_PRESET_URLS.lmstudio)
                      setCustomWire('openai')
                    } else {
                      setCustomName('')
                      setCustomUrl('')
                    }
                  }}
                />
              ) : null}

              {isCustomPreset ? (
                <TextField
                  label={t('customNameLabel')}
                  compact
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={t('customNamePlaceholder')}
                />
              ) : null}

              <TextField
                label={t('customUrlLabel')}
                type="url"
                compact
                monospace
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder={t('customUrlPlaceholder')}
              />

              {isCustomPreset ? (
                <>
                  <PasswordField
                    label={t('customKeyLabel')}
                    monospace={customKey.length > 0}
                    value={customKey}
                    onChange={(e) => setCustomKey(e.target.value)}
                    placeholder={
                      existingHasKey ? t('customKeySavedPlaceholder') : t('customKeyPlaceholder')
                    }
                  />
                  <div className={styles.selectField}>
                    <span className={styles.selectLabel}>{t('customWireLabel')}</span>
                    <Select<WireFormat>
                      ariaLabel={t('customWireLabel')}
                      value={customWire}
                      disabled={customProbing}
                      options={[...wireOptions]}
                      onChange={setCustomWire}
                    />
                  </div>
                </>
              ) : null}

              <TextField
                label={t('customModelsManual')}
                compact
                monospace
                value={customManualModels}
                onChange={(e) => setCustomManualModels(e.target.value)}
                placeholder={t('customModelsManualPlaceholder')}
              />

              <div ref={feedbackRef} className={styles.feedbackSlot}>
                {feedback ? (
                  <div className={feedback.error ? styles.statusError : styles.statusOk}>
                    {feedback.text}
                  </div>
                ) : null}
              </div>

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
                      const resolvedName =
                        customName.trim() ||
                        (customPreset === 'ollama'
                          ? 'Ollama'
                          : customPreset === 'lmstudio'
                            ? 'LM Studio'
                            : '')
                      const res = await port.probeAndSaveCustomEndpoint({
                        ...(existing ? { id: existing.id } : {}),
                        name: resolvedName,
                        baseUrl: customUrl,
                        wire: customWire,
                        apiKey: customKey,
                        manualModels: manual,
                      })
                      if (res.kind !== 'saved') {
                        setFeedback({ text: describeVerifyError(res), error: true })
                        return
                      }
                      setView({ kind: 'list' })
                    } finally {
                      setCustomProbing(false)
                    }
                  }}
                >
                  {customProbing ? t('customProbing') : t('customProbeButton')}
                </Button>
                {existing ? (
                  <SettingInlineConfirm
                    confirming={confirmRemove}
                    triggerLabel={t('removeProvider')}
                    confirmLabel={t('removeProviderConfirm')}
                    cancelLabel={t('cancel')}
                    triggerVariant="dangerOutlined"
                    align="start"
                    onOpen={() => setConfirmRemove(true)}
                    onCancel={() => setConfirmRemove(false)}
                    onConfirm={async () => {
                      await port.removeCustomEndpoint(existing.id)
                      setView({ kind: 'list' })
                    }}
                  />
                ) : null}
              </div>
            </div>
          </DrillInPage>
          <div ref={flightLayerRef} className={styles.flightLayer} aria-hidden="true" />
        </div>
      )
    }

    const connectedFeatured = FEATURED_PROVIDER_ORDER.filter((id) => connectedSet.has(id))
    const availableFeatured = FEATURED_PROVIDER_ORDER.filter((id) => !connectedSet.has(id))

    return (
      <div ref={rootRef} className={styles.root}>
        <form
          className={styles.quickAddForm}
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void handleQuickConnect()
          }}
        >
          <ActionKeyField
            value={quickKey}
            onChange={(next) => {
              setQuickKey(next)
              setFeedback(null)
            }}
            phase={quickPhase}
            error={Boolean(feedback?.error)}
            locked={quickPhase !== 'idle'}
            submitDisabled={!quickKey.trim() || !effectiveProviderId || quickPhase !== 'idle'}
            submitLabel={quickPhase === 'busy' ? t('quickAddConnecting') : t('quickAddConnect')}
            placeholder={t('quickAddPlaceholder')}
            leading={
              quickKey.trim() && effectiveProviderId ? (
                <span className={styles.leadingMark} data-quick-mark="">
                  <SettingsProviderMark id={effectiveProviderId} />
                </span>
              ) : undefined
            }
          />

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
                  <span className={styles.chipMark}>
                    <SettingsProviderMark id={id} />
                  </span>
                  <span>{KNOWN_PROVIDERS[id]?.name ?? id}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div ref={feedbackRef} className={styles.feedbackSlot}>
            {feedback ? (
              <div className={feedback.error ? styles.statusError : styles.statusOk}>
                {feedback.text}
              </div>
            ) : null}
          </div>
        </form>

        {connectedFeatured.length > 0 ? (
          <section className={styles.section}>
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
            <GroupedList>
              {connectedFeatured.map((id) => {
                const count = state.providers[id]?.enabledModels.length ?? 0
                return (
                  <button
                    key={id}
                    type="button"
                    className={styles.providerRowButton}
                    onClick={(event) => openProviderDrill(id, event)}
                  >
                    <span className={styles.providerRowMain}>
                      <span className={styles.rowMark} data-connected-mark={id}>
                        <SettingsProviderMark id={id} />
                      </span>
                      <span className={styles.providerMeta}>
                        <span className={styles.providerName}>
                          {KNOWN_PROVIDERS[id]?.name ?? id}
                        </span>
                        <span className={styles.providerSub}>{t('modelsCount', { count })}</span>
                      </span>
                    </span>
                    <span className={styles.providerTrailing}>
                      <IconChevronRightOutline14 />
                    </span>
                  </button>
                )
              })}
            </GroupedList>
          </section>
        ) : null}

        {availableFeatured.length > 0 ? (
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <span>{t('availableHeading')}</span>
            </div>
            <TileGrid className={styles.availableGrid}>
              {availableFeatured.map((id) => (
                <TileButton
                  key={id}
                  icon={<SettingsProviderMark id={id} />}
                  label={KNOWN_PROVIDERS[id]?.name ?? id}
                  onClick={(event) => openProviderDrill(id, event)}
                />
              ))}
            </TileGrid>
          </section>
        ) : null}

        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <span>{t('customHeading')}</span>
          </div>
          {state.customEndpoints.length > 0 ? (
            <GroupedList>
              {state.customEndpoints.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  className={styles.providerRowButton}
                  onClick={() => openCustomDrill(ep)}
                >
                  <span className={styles.providerRowMain}>
                    <span className={styles.rowMark}>
                      <IconServerOutline24 />
                    </span>
                    <span className={styles.providerMeta}>
                      <span className={styles.providerName}>{ep.name}</span>
                      <span className={styles.providerSub}>
                        {t('modelsCount', { count: ep.enabledModels.length })}
                      </span>
                    </span>
                  </span>
                  <span className={styles.providerTrailing}>
                    <IconChevronRightOutline14 />
                  </span>
                </button>
              ))}
            </GroupedList>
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
        </section>

        <div ref={flightLayerRef} className={styles.flightLayer} aria-hidden="true" />
      </div>
    )
  }

  return ProvidersSettings
}
