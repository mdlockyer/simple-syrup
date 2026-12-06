import {
  Banner,
  Button,
  Disclosure,
  DrillInPage,
  EmptyState,
  IconChevronRightOutline14,
  IconPlusOutline14,
  SettingInlineConfirm,
  SettingRow,
  SettingSection,
  SettingsPageHeader,
  Switch,
} from '@simple-syrup/lib-ui'
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  formatCommandForInput,
  mcpMessages,
  type McpApprovalPolicy,
  type McpDiagnostics,
  type McpServerRecord,
  type McpServerRuntimeState,
  type McpSettingsPort,
} from '../../kernel/index.js'
import styles from './McpSettings.module.css'
import { ServerFormView } from './ServerFormView.js'

type SettingsRoute =
  | { readonly kind: 'list' }
  | { readonly kind: 'detail'; readonly serverId: string }
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly serverId: string; readonly openOAuth?: boolean }

type DiagnosticsLoadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly data: McpDiagnostics }
  | { readonly kind: 'error'; readonly message: string }

const INLINE_TOOLS_THRESHOLD = 5

const shortEndpointLabel = (server: McpServerRecord): string => {
  if (server.config.transport === 'http') {
    try {
      return new URL(server.config.url).host
    } catch {
      return server.config.url
    }
  }
  const binary = server.config.command.split(/[\\/]/).at(-1) ?? server.config.command
  return binary || server.config.command
}

const fullEndpointLabel = (server: McpServerRecord): string =>
  server.config.transport === 'http'
    ? server.config.url
    : formatCommandForInput(server.config.command, server.config.args)

const mentionsCimd = (message?: string | null): boolean =>
  Boolean(message && /client id metadata|cimd/i.test(message))

const formatCapabilitiesSummary = (
  runtime: Extract<McpServerRuntimeState, { readonly phase: 'ready' }>,
  t: ReturnType<typeof mcpMessages.useTranslate>,
  includeTools: boolean
): string => {
  const parts: string[] = []
  if (includeTools && runtime.tools.length > 0) {
    parts.push(
      runtime.tools.length === 1
        ? t('mcpToolsCountOne')
        : t('mcpToolsCountMany', { count: runtime.tools.length })
    )
  }
  const resourceTotal = runtime.resources.length + runtime.resourceTemplates.length
  if (resourceTotal > 0) {
    parts.push(
      resourceTotal === 1
        ? t('mcpResourcesCountOne')
        : t('mcpResourcesCountMany', { count: resourceTotal })
    )
  }
  if (runtime.prompts.length > 0) {
    parts.push(
      runtime.prompts.length === 1
        ? t('mcpPromptsCountOne')
        : t('mcpPromptsCountMany', { count: runtime.prompts.length })
    )
  }
  return parts.join(', ')
}

const CONNECTING_DELAY_MS = 350

/** Defers showing connecting chrome so fast local servers don't flash transient text or banners. */
const useDelayedConnecting = (connecting: boolean): boolean => {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!connecting) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => {
      setVisible(true)
    }, CONNECTING_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [connecting])

  return connecting && visible
}

const ServerListItem = ({
  server,
  runtime,
  client,
  onSelect,
  onOpenOAuthEdit,
}: {
  readonly server: McpServerRecord
  readonly runtime: McpServerRuntimeState
  readonly client: McpSettingsPort
  readonly onSelect: (serverId: string) => void
  readonly onOpenOAuthEdit: (serverId: string) => void
}) => {
  const t = mcpMessages.useTranslate()
  const [oauthBusy, setOauthBusy] = useState(false)
  const [refreshBusy, setRefreshBusy] = useState(false)
  const showConnecting = useDelayedConnecting(runtime.phase === 'connecting')

  const handleSignIn = async () => {
    setOauthBusy(true)
    try {
      await client.startOAuth(server.id)
    } catch {
      // client.startOAuth surfaces the error toast; runtime keeps auth_required state.
    } finally {
      setOauthBusy(false)
    }
  }

  const handleReconnect = async () => {
    setRefreshBusy(true)
    try {
      await client.connectServer(server.id)
    } finally {
      setRefreshBusy(false)
    }
  }

  const secondaryLine = (() => {
    switch (runtime.phase) {
      case 'ready':
        return formatCapabilitiesSummary(runtime, t, true) || t('mcpNoToolsExposed')
      case 'connecting':
        return showConnecting ? t('mcpStatusConnecting') : '\u00a0'
      case 'auth_required':
        return t('mcpStatusAuthRequired')
      case 'error':
        return t('mcpStatusError')
      case 'disabled':
        return t('mcpStatusDisabled')
      case 'disconnected':
        return t('mcpStatusDisconnected')
    }
  })()

  const secondaryClassName =
    runtime.phase === 'error'
      ? styles.serverSecondaryError
      : runtime.phase === 'auth_required'
        ? styles.serverSecondaryAttention
        : styles.serverSecondary

  return (
    <div className={styles.serverRow}>
      <div className={styles.serverRowMain}>
        <button
          type="button"
          className={styles.serverRowTrigger}
          onClick={() => onSelect(server.id)}
        >
          <span className={styles.serverRowText}>
            <span
              className={runtime.phase === 'disabled' ? styles.serverNameMuted : styles.serverName}
            >
              {server.name}
            </span>
            <span className={secondaryClassName}>{secondaryLine}</span>
          </span>
          <span className={styles.rowChevron} aria-hidden="true">
            <IconChevronRightOutline14 />
          </span>
        </button>
        <div className={styles.serverRowSwitch}>
          <Switch
            checked={server.enabled}
            aria-label={server.name}
            onChange={(checked) => {
              void client.toggleServer(server.id, checked)
            }}
          />
        </div>
      </div>

      {showConnecting ? (
        <div className={styles.rowBanner}>
          <Banner
            tone="info"
            compact
            action={
              <Button
                variant="outlined"
                size="s"
                onClick={() => {
                  void client.cancelConnect(server.id)
                }}
              >
                {t('mcpCancelConnect')}
              </Button>
            }
          >
            {t('mcpConnectingHint')}
          </Banner>
        </div>
      ) : null}

      {runtime.phase === 'auth_required' ? (
        <div className={styles.rowBanner}>
          <Banner
            tone="warning"
            compact
            action={
              oauthBusy ? (
                <Button
                  variant="outlined"
                  size="s"
                  onClick={() => {
                    void client.cancelOAuth(server.id)
                  }}
                >
                  {t('mcpCancelSignIn')}
                </Button>
              ) : (
                <Button variant="outlined" size="s" onClick={() => void handleSignIn()}>
                  {t('mcpSignIn')}
                </Button>
              )
            }
          >
            {runtime.message || t('mcpAuthRequiredHint')}
          </Banner>
        </div>
      ) : null}

      {runtime.phase === 'error' ? (
        <div className={styles.rowBanner}>
          <Banner
            tone="error"
            compact
            action={
              <div className={styles.inlineActionRow}>
                {server.config.transport === 'http' && mentionsCimd(runtime.message) ? (
                  <Button variant="outlined" size="s" onClick={() => onOpenOAuthEdit(server.id)}>
                    {t('mcpOAuthSettingsAction')}
                  </Button>
                ) : null}
                <Button
                  variant="outlined"
                  size="s"
                  loading={refreshBusy}
                  onClick={() => void handleReconnect()}
                >
                  {t('mcpReconnectServer')}
                </Button>
              </div>
            }
          >
            {runtime.message}
          </Banner>
        </div>
      ) : null}
    </div>
  )
}

const ServerDetailView = ({
  server,
  runtime,
  client,
  onBack,
  onEdit,
}: {
  readonly server: McpServerRecord
  readonly runtime: McpServerRuntimeState
  readonly client: McpSettingsPort
  readonly onBack: () => void
  readonly onEdit: (openOAuth?: boolean) => void
}) => {
  const t = mcpMessages.useTranslate()
  const policyGroupName = useId()
  const secretSummaries = useSyncExternalStore(
    client.subscribe,
    client.getSecretSummaries,
    client.getSecretSummaries
  )
  const secretSummary = secretSummaries[server.id]

  const [toolsOpen, setToolsOpen] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)
  const [diagState, setDiagState] = useState<DiagnosticsLoadState>({ kind: 'idle' })
  const [confirmAllowAll, setConfirmAllowAll] = useState(false)
  const showConnecting = useDelayedConnecting(runtime.phase === 'connecting')
  const [confirmSignOut, setConfirmSignOut] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [oauthBusy, setOauthBusy] = useState(false)
  const [refreshBusy, setRefreshBusy] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [removing, setRemoving] = useState(false)

  useEffect(() => {
    let active = true
    void client.refreshSecretSummary(server.id).catch(() => {
      if (!active) {
        return
      }
    })
    return () => {
      active = false
    }
  }, [client, server.id])

  const loadDiagnostics = async () => {
    setDiagState({ kind: 'loading' })
    try {
      const data = await client.getDiagnostics(server.id)
      setDiagState({ kind: 'ready', data })
    } catch (err) {
      setDiagState({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleDiagnosticsOpenChange = (next: boolean) => {
    setDiagOpen(next)
    if (next) {
      void loadDiagnostics()
    }
  }

  const handleSignIn = async () => {
    setOauthBusy(true)
    try {
      await client.startOAuth(server.id)
    } catch {
      // client.startOAuth reports the failure toast.
    } finally {
      setOauthBusy(false)
    }
  }

  const handleSignOut = async () => {
    setSigningOut(true)
    try {
      await client.signOutOAuth(server.id)
      setConfirmSignOut(false)
    } finally {
      setSigningOut(false)
    }
  }

  const handleRefresh = async () => {
    setRefreshBusy(true)
    try {
      if (runtime.phase === 'ready') {
        await client.refreshServer(server.id)
      } else {
        await client.connectServer(server.id)
      }
    } finally {
      setRefreshBusy(false)
    }
  }

  const handleRemove = async () => {
    setRemoving(true)
    try {
      await client.removeServer(server.id)
      onBack()
    } finally {
      setRemoving(false)
    }
  }

  const handlePolicySelect = (nextPolicy: McpApprovalPolicy) => {
    if (nextPolicy === server.approvalPolicy) {
      return
    }
    if (nextPolicy === 'allow-all') {
      setConfirmAllowAll(true)
      return
    }
    setConfirmAllowAll(false)
    void client.updateServer(server.id, { approvalPolicy: nextPolicy })
  }

  const disabledToolSet = new Set(server.disabledTools)
  const totalTools = runtime.phase === 'ready' ? runtime.tools.length : 0
  const enabledTools =
    runtime.phase === 'ready'
      ? runtime.tools.filter((tool) => !disabledToolSet.has(tool.name)).length
      : 0
  const extraCapabilities =
    runtime.phase === 'ready' ? formatCapabilitiesSummary(runtime, t, false) : ''

  const policyOptions: readonly {
    readonly value: McpApprovalPolicy
    readonly label: string
    readonly description: string
  }[] = [
    {
      value: 'ask-changes',
      label: t('mcpPolicyAskChanges'),
      description: t('mcpPolicyAskChangesDesc'),
    },
    {
      value: 'ask-always',
      label: t('mcpPolicyAskAlways'),
      description: t('mcpPolicyAskAlwaysDesc'),
    },
    {
      value: 'allow-all',
      label: t('mcpPolicyAllowAll'),
      description: t('mcpPolicyAllowAllDesc'),
    },
  ]

  const secretCount = secretSummary
    ? secretSummary.envKeys.length + secretSummary.headerKeys.length
    : 0

  const showRefreshAction =
    server.enabled &&
    runtime.phase !== 'connecting' &&
    runtime.phase !== 'error' &&
    runtime.phase !== 'auth_required'

  const allToolsEnabled = totalTools > 0 && enabledTools === totalTools

  const handleToggleAllTools = () => {
    if (runtime.phase !== 'ready' || totalTools === 0) {
      return
    }
    void client.updateServer(server.id, {
      disabledTools: allToolsEnabled ? runtime.tools.map((tool) => tool.name) : [],
    })
  }

  const endpointSummary = shortEndpointLabel(server)
  const detailDescription =
    endpointSummary.toLowerCase() !== server.name.toLowerCase() ? endpointSummary : undefined

  const renderToolsList = () =>
    runtime.phase === 'ready' ? (
      <div className={styles.toolList}>
        {runtime.tools.map((tool) => {
          const isOn = !disabledToolSet.has(tool.name)
          const toolLabel = tool.title || tool.name
          return (
            <div key={tool.name} className={styles.toolRow}>
              <div className={styles.toolText}>
                <span className={styles.toolName}>{toolLabel}</span>
                {tool.description ? (
                  <span className={styles.toolDesc}>{tool.description}</span>
                ) : null}
              </div>
              <Switch
                checked={isOn}
                aria-label={`${toolLabel} (${server.name})`}
                onChange={(checked) => client.toggleServerTool(server.id, tool.name, checked)}
              />
            </div>
          )
        })}
      </div>
    ) : null

  return (
    <div className={styles.root}>
      <DrillInPage
        variant="inline"
        backLabel={t('mcpBackToServers')}
        onBack={onBack}
        title={server.name}
        description={
          detailDescription ? (
            <span className={styles.detailEndpoint}>{detailDescription}</span>
          ) : undefined
        }
        action={
          <Switch
            checked={server.enabled}
            aria-label={server.name}
            onChange={(checked) => {
              void client.toggleServer(server.id, checked)
            }}
          />
        }
      >
        <div className={styles.detailStack}>
          {showConnecting ? (
            <Banner
              tone="info"
              compact
              action={
                <Button
                  variant="outlined"
                  size="s"
                  onClick={() => {
                    void client.cancelConnect(server.id)
                  }}
                >
                  {t('mcpCancelConnect')}
                </Button>
              }
            >
              {t('mcpConnectingHint')}
            </Banner>
          ) : null}

          {runtime.phase === 'auth_required' ? (
            <Banner
              tone="warning"
              compact
              action={
                oauthBusy ? (
                  <Button
                    variant="outlined"
                    size="s"
                    onClick={() => {
                      void client.cancelOAuth(server.id)
                    }}
                  >
                    {t('mcpCancelSignIn')}
                  </Button>
                ) : (
                  <Button variant="primary" size="s" onClick={() => void handleSignIn()}>
                    {t('mcpSignIn')}
                  </Button>
                )
              }
            >
              {runtime.message || t('mcpAuthRequiredHint')}
            </Banner>
          ) : null}

          {runtime.phase === 'error' ? (
            <Banner
              tone="error"
              compact
              action={
                <div className={styles.inlineActionRow}>
                  {server.config.transport === 'http' && mentionsCimd(runtime.message) ? (
                    <Button variant="outlined" size="s" onClick={() => onEdit(true)}>
                      {t('mcpOAuthSettingsAction')}
                    </Button>
                  ) : null}
                  <Button
                    variant="outlined"
                    size="s"
                    loading={refreshBusy}
                    onClick={() => void handleRefresh()}
                  >
                    {t('mcpReconnectServer')}
                  </Button>
                </div>
              }
            >
              {runtime.message}
            </Banner>
          ) : null}

          <div className={styles.detailSections}>
            <SettingSection title={t('mcpApprovalPolicyLabel')}>
              <SettingRow stack>
                <fieldset className={styles.policyFieldset}>
                  <legend className={styles.srOnly}>{t('mcpApprovalPolicyLabel')}</legend>
                  {policyOptions.map((option) => {
                    const checked = server.approvalPolicy === option.value
                    return (
                      <label key={option.value} className={styles.policyOption}>
                        <input
                          type="radio"
                          name={policyGroupName}
                          value={option.value}
                          checked={checked}
                          className={styles.policyRadio}
                          onChange={() => handlePolicySelect(option.value)}
                        />
                        <span className={styles.policyText}>
                          <span className={styles.policyLabel}>{option.label}</span>
                          <span className={styles.policyDesc}>{option.description}</span>
                        </span>
                      </label>
                    )
                  })}
                </fieldset>
                {confirmAllowAll ? (
                  <Banner
                    tone="warning"
                    compact
                    action={
                      <div className={styles.inlineActionRow}>
                        <Button
                          variant="secondary"
                          size="s"
                          shape="rounded"
                          onClick={() => setConfirmAllowAll(false)}
                        >
                          {t('mcpCancel')}
                        </Button>
                        <Button
                          variant="primary"
                          size="s"
                          shape="rounded"
                          onClick={() => {
                            setConfirmAllowAll(false)
                            void client.updateServer(server.id, { approvalPolicy: 'allow-all' })
                          }}
                        >
                          {t('mcpPolicyAllowAllConfirmAction')}
                        </Button>
                      </div>
                    }
                  >
                    {t('mcpPolicyAllowAllConfirm', { name: server.name })}
                  </Banner>
                ) : null}
              </SettingRow>
            </SettingSection>

            {runtime.phase === 'ready' ? (
              <SettingSection title={t('mcpToolsLabel')}>
                <SettingRow stack>
                  {totalTools > INLINE_TOOLS_THRESHOLD ? (
                    <>
                      <div className={styles.toolsHeaderRow}>
                        <button
                          type="button"
                          className={styles.toolsDisclosureButton}
                          aria-expanded={toolsOpen}
                          onClick={() => setToolsOpen((prev) => !prev)}
                        >
                          <span
                            className={toolsOpen ? styles.toolsChevronOpen : styles.toolsChevron}
                            aria-hidden="true"
                          >
                            <IconChevronRightOutline14 />
                          </span>
                          <span className={styles.toolsSummaryText}>
                            {t('mcpToolsEnabledSummary', {
                              enabled: enabledTools,
                              total: totalTools,
                            })}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.labelTextAction}
                          onClick={handleToggleAllTools}
                        >
                          {allToolsEnabled ? t('mcpToolsTurnAllOff') : t('mcpToolsTurnAllOn')}
                        </button>
                      </div>
                      {toolsOpen ? renderToolsList() : null}
                    </>
                  ) : (
                    <>
                      {totalTools > 0 ? (
                        <div className={styles.toolsHeaderRow}>
                          <span className={styles.sectionCount}>
                            {t('mcpToolsEnabledSummary', {
                              enabled: enabledTools,
                              total: totalTools,
                            })}
                          </span>
                          {totalTools > 1 ? (
                            <button
                              type="button"
                              className={styles.labelTextAction}
                              onClick={handleToggleAllTools}
                            >
                              {allToolsEnabled ? t('mcpToolsTurnAllOff') : t('mcpToolsTurnAllOn')}
                            </button>
                          ) : null}
                        </div>
                      ) : null}

                      {totalTools === 0 ? (
                        <p className={styles.mutedNote}>{t('mcpNoToolsExposed')}</p>
                      ) : (
                        renderToolsList()
                      )}
                    </>
                  )}

                  {extraCapabilities ? (
                    <p className={styles.mutedNote}>
                      {t('mcpAlsoProvides', { summary: extraCapabilities })}
                    </p>
                  ) : null}
                </SettingRow>
              </SettingSection>
            ) : null}

            <SettingSection title={t('mcpConnectionLabel')}>
              <SettingRow stack>
                <div className={styles.connectionMeta}>
                  <span className={styles.connectionCode}>{fullEndpointLabel(server)}</span>
                  {server.config.transport === 'stdio' && server.config.cwd ? (
                    <span className={styles.mutedNote}>
                      {t('mcpWorkingDirValue', { cwd: server.config.cwd })}
                    </span>
                  ) : null}
                </div>
                <div className={styles.actionRow}>
                  <Button
                    variant="secondary"
                    size="s"
                    shape="rounded"
                    aria-label={`${t('mcpEditServer')} ${server.name}`}
                    onClick={() => onEdit(false)}
                  >
                    {t('mcpEditServer')}
                  </Button>
                  {showRefreshAction ? (
                    <Button
                      variant="secondary"
                      size="s"
                      shape="rounded"
                      loading={refreshBusy}
                      aria-label={`${
                        runtime.phase === 'ready' ? t('mcpRefreshServer') : t('mcpReconnectServer')
                      } ${server.name}`}
                      onClick={() => void handleRefresh()}
                    >
                      {runtime.phase === 'ready' ? t('mcpRefreshServer') : t('mcpReconnectServer')}
                    </Button>
                  ) : null}
                  {server.config.transport === 'http' && runtime.phase !== 'auth_required' ? (
                    secretSummary?.hasOauthToken ? (
                      <SettingInlineConfirm
                        confirming={confirmSignOut || signingOut}
                        align="start"
                        triggerVariant="secondary"
                        triggerLabel={t('mcpSignOut')}
                        confirmLabel={t('mcpSignOutConfirm')}
                        cancelLabel={t('mcpCancel')}
                        busy={signingOut}
                        onOpen={() => setConfirmSignOut(true)}
                        onCancel={() => setConfirmSignOut(false)}
                        onConfirm={() => void handleSignOut()}
                      />
                    ) : oauthBusy ? (
                      <Button
                        variant="secondary"
                        size="s"
                        shape="rounded"
                        onClick={() => {
                          void client.cancelOAuth(server.id)
                        }}
                      >
                        {t('mcpCancelSignIn')}
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="s"
                        shape="rounded"
                        onClick={() => void handleSignIn()}
                      >
                        {t('mcpSignIn')}
                      </Button>
                    )
                  ) : null}
                </div>
              </SettingRow>

              <SettingRow stack>
                <Disclosure
                  className={styles.disclosureSection}
                  label={<span className={styles.sectionTitle}>{t('mcpDiagnosticsLabel')}</span>}
                  open={diagOpen}
                  onOpenChange={handleDiagnosticsOpenChange}
                >
                  <div className={styles.diagBody}>
                    <div className={styles.diagMeta}>
                      {runtime.phase === 'ready' ? (
                        <span>{t('mcpProtocolVersion', { version: runtime.era })}</span>
                      ) : diagState.kind === 'ready' && diagState.data.era ? (
                        <span>{t('mcpProtocolVersion', { version: diagState.data.era })}</span>
                      ) : null}
                      {secretCount > 0 ? (
                        <span>
                          {secretCount === 1
                            ? t('mcpSecretsSummaryOne')
                            : t('mcpSecretsSummaryMany', { count: secretCount })}
                        </span>
                      ) : null}
                      {secretSummary?.hasOauthToken ? <span>{t('mcpOAuthConnected')}</span> : null}
                    </div>

                    {diagState.kind === 'loading' ? (
                      <p className={styles.mutedNote} role="status" aria-live="polite">
                        {t('mcpPickerLoading')}
                      </p>
                    ) : diagState.kind === 'error' ? (
                      <Banner
                        tone="error"
                        compact
                        action={
                          <Button
                            variant="secondary"
                            size="s"
                            shape="rounded"
                            onClick={() => void loadDiagnostics()}
                          >
                            {t('mcpDiagnosticsRetry')}
                          </Button>
                        }
                      >
                        {t('mcpDiagnosticsLoadError', { message: diagState.message })}
                      </Banner>
                    ) : diagState.kind === 'ready' ? (
                      diagState.data.stderr.trim() ? (
                        <pre className={styles.diagLog} tabIndex={0}>
                          {diagState.data.stderr}
                        </pre>
                      ) : (
                        <p className={styles.mutedNote}>{t('mcpDiagnosticsEmpty')}</p>
                      )
                    ) : null}
                  </div>
                </Disclosure>
              </SettingRow>
            </SettingSection>

            <SettingSection>
              <SettingRow
                label={t('mcpRemoveServerLabel')}
                description={t('mcpRemoveServerDescription', { name: server.name })}
                action={
                  <SettingInlineConfirm
                    confirming={confirmRemove || removing}
                    align="end"
                    triggerVariant="secondary"
                    triggerLabel={t('mcpRemoveServer')}
                    confirmLabel={t('mcpRemoveServerConfirm', { name: server.name })}
                    cancelLabel={t('mcpCancel')}
                    busy={removing}
                    onOpen={() => setConfirmRemove(true)}
                    onCancel={() => setConfirmRemove(false)}
                    onConfirm={() => void handleRemove()}
                  />
                }
              />
            </SettingSection>
          </div>
        </div>
      </DrillInPage>
    </div>
  )
}

export type McpSettingsProps = {
  readonly pageTitle?: string
  readonly pageDescription?: string
  readonly beforeServers?: ReactNode
}

export const createMcpSettings = (client: McpSettingsPort) => {
  // Factory-scoped drilldown route so switching Settings tabs preserves the open MCP view
  // while keeping multiple runtime instances completely isolated.
  let currentRoute: SettingsRoute = { kind: 'list' }
  const routeListeners = new Set<() => void>()
  const setRoute = (next: SettingsRoute) => {
    currentRoute = next
    for (const listener of [...routeListeners]) {
      listener()
    }
  }
  const subscribeRoute = (listener: () => void) => {
    routeListeners.add(listener)
    return () => {
      routeListeners.delete(listener)
    }
  }
  const getRoute = () => currentRoute

  const McpSettings = ({ pageTitle, pageDescription, beforeServers }: McpSettingsProps = {}) => {
    const t = mcpMessages.useTranslate()
    const servers = useSyncExternalStore(client.subscribe, client.getServers, client.getServers)
    const runtimes = useSyncExternalStore(client.subscribe, client.getRuntimes, client.getRuntimes)
    const route = useSyncExternalStore(subscribeRoute, getRoute, getRoute)

    if (route.kind === 'add') {
      return (
        <ServerFormView
          client={client}
          editing={null}
          onBack={() => setRoute({ kind: 'list' })}
          onSaved={() => setRoute({ kind: 'list' })}
        />
      )
    }

    if (route.kind === 'edit') {
      const target = servers.find((srv) => srv.id === route.serverId)
      if (!target) {
        return (
          <ServerListView
            servers={servers}
            runtimes={runtimes}
            client={client}
            pageTitle={pageTitle}
            pageDescription={pageDescription}
            beforeServers={beforeServers}
            onAdd={() => setRoute({ kind: 'add' })}
            onSelect={(serverId) => setRoute({ kind: 'detail', serverId })}
            onOpenOAuthEdit={(serverId) => setRoute({ kind: 'edit', serverId, openOAuth: true })}
          />
        )
      }
      return (
        <ServerFormView
          key={`${target.id}-${route.openOAuth ? 'oauth' : 'std'}`}
          client={client}
          editing={target}
          initialOpenOAuth={route.openOAuth}
          onBack={() => setRoute({ kind: 'detail', serverId: target.id })}
          onSaved={(savedId) =>
            setRoute(savedId ? { kind: 'detail', serverId: savedId } : { kind: 'list' })
          }
        />
      )
    }

    if (route.kind === 'detail') {
      const target = servers.find((srv) => srv.id === route.serverId)
      if (target) {
        return (
          <ServerDetailView
            key={target.id}
            server={target}
            runtime={runtimes[target.id] ?? { phase: 'disconnected' }}
            client={client}
            onBack={() => setRoute({ kind: 'list' })}
            onEdit={(openOAuth) => setRoute({ kind: 'edit', serverId: target.id, openOAuth })}
          />
        )
      }
    }

    if (servers.length === 0 && !beforeServers) {
      return (
        <div className={styles.root}>
          <SettingsPageHeader
            title={pageTitle ?? t('mcpPageTitle')}
            description={pageDescription ?? t('mcpPageDescription')}
          />
          <div className={styles.emptyStage}>
            <EmptyState
              title={t('mcpEmptyTitle')}
              action={
                <Button
                  variant="primary"
                  size="s"
                  shape="rounded"
                  icon={<IconPlusOutline14 />}
                  onClick={() => setRoute({ kind: 'add' })}
                >
                  {t('mcpAddServer')}
                </Button>
              }
            />
          </div>
        </div>
      )
    }

    return (
      <ServerListView
        servers={servers}
        runtimes={runtimes}
        client={client}
        pageTitle={pageTitle}
        pageDescription={pageDescription}
        beforeServers={beforeServers}
        onAdd={() => setRoute({ kind: 'add' })}
        onSelect={(serverId) => setRoute({ kind: 'detail', serverId })}
        onOpenOAuthEdit={(serverId) => setRoute({ kind: 'edit', serverId, openOAuth: true })}
      />
    )
  }

  return McpSettings
}

const ServerListView = ({
  servers,
  runtimes,
  client,
  pageTitle,
  pageDescription,
  beforeServers,
  onAdd,
  onSelect,
  onOpenOAuthEdit,
}: {
  readonly servers: readonly McpServerRecord[]
  readonly runtimes: Readonly<Record<string, McpServerRuntimeState>>
  readonly client: McpSettingsPort
  readonly pageTitle?: string
  readonly pageDescription?: string
  readonly beforeServers?: ReactNode
  readonly onAdd: () => void
  readonly onSelect: (serverId: string) => void
  readonly onOpenOAuthEdit: (serverId: string) => void
}) => {
  const t = mcpMessages.useTranslate()
  const addButton = (
    <Button
      variant={beforeServers ? 'outlined' : 'primary'}
      size="s"
      shape="rounded"
      icon={<IconPlusOutline14 />}
      onClick={onAdd}
    >
      {t('mcpAddServer')}
    </Button>
  )

  return (
    <div className={styles.root}>
      <SettingsPageHeader
        title={pageTitle ?? t('mcpPageTitle')}
        description={pageDescription ?? t('mcpPageDescription')}
        action={beforeServers ? undefined : addButton}
      />

      <div className={styles.sectionsStack}>
        {beforeServers}

        <SettingSection
          title={
            beforeServers
              ? t('mcpPageTitle')
              : servers.length === 1
                ? t('mcpServerCountOne')
                : t('mcpServerCountMany', { count: servers.length })
          }
          action={beforeServers ? addButton : undefined}
        >
          {servers.length === 0 ? (
            <SettingRow label={t('mcpEmptyTitle')} description={t('mcpPageDescription')} />
          ) : (
            servers.map((server) => (
              <ServerListItem
                key={server.id}
                server={server}
                runtime={runtimes[server.id] ?? { phase: 'disconnected' }}
                client={client}
                onSelect={onSelect}
                onOpenOAuthEdit={onOpenOAuthEdit}
              />
            ))
          )}
        </SettingSection>
      </div>
    </div>
  )
}
