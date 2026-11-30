import {
  Badge,
  Banner,
  Button,
  EmptyState,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconPlugOutline16,
  IconWarningOutline16,
  SegmentedControl,
  SettingGroup,
  SettingInlineConfirm,
  SettingRow,
  Spinner,
  Switch,
  TextField,
} from '@deepseek-chat/lib-ui'
import { useState, useSyncExternalStore } from 'react'
import {
  mcpMessages,
  type McpApprovalPolicy,
  type McpClientPort,
  type McpDiagnostics,
  type McpServerRecord,
  type McpServerRuntimeState,
} from '../../kernel/index.js'
import styles from './McpSettings.module.css'
import { ServerEditorModal } from './ServerEditorModal.js'

const endpointPreview = (server: McpServerRecord): string =>
  server.config.transport === 'http'
    ? server.config.url
    : [server.config.command, ...server.config.args].join(' ')

const ServerStatusBadge = ({ runtime }: { runtime: McpServerRuntimeState }) => {
  const t = mcpMessages.useTranslate()
  switch (runtime.phase) {
    case 'ready':
      return <Badge tone="success">{t('mcpStatusReady')}</Badge>
    case 'connecting':
      return (
        <Badge tone="accent" icon={<Spinner size="sm" />}>
          {t('mcpStatusConnecting')}
        </Badge>
      )
    case 'auth_required':
      return (
        <Badge tone="warning" icon={<IconWarningOutline16 />}>
          {t('mcpStatusAuthRequired')}
        </Badge>
      )
    case 'error':
      return (
        <Badge tone="danger" icon={<IconWarningOutline16 />}>
          {t('mcpStatusError')}
        </Badge>
      )
    case 'disabled':
      return <Badge tone="neutral">{t('mcpStatusDisabled')}</Badge>
    case 'disconnected':
      return <Badge tone="neutral">{t('mcpStatusDisconnected')}</Badge>
  }
}

const ServerCard = ({
  server,
  runtime,
  client,
  onEdit,
}: {
  server: McpServerRecord
  runtime: McpServerRuntimeState
  client: McpClientPort
  onEdit: (server: McpServerRecord) => void
}) => {
  const t = mcpMessages.useTranslate()
  const [expanded, setExpanded] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [oauthBusy, setOauthBusy] = useState(false)
  const [refreshBusy, setRefreshBusy] = useState(false)
  const [diagnostics, setDiagnostics] = useState<McpDiagnostics | null>(null)

  const loadDiagnostics = () => {
    void client
      .getDiagnostics(server.id)
      .then((diag) => setDiagnostics(diag))
      .catch(() => undefined)
  }

  const handleSignIn = async () => {
    setOauthBusy(true)
    try {
      await client.startOAuth(server.id)
    } finally {
      setOauthBusy(false)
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

  const disabledToolSet = new Set(server.disabledTools)
  const totalTools = runtime.phase === 'ready' ? runtime.tools.length : 0
  const enabledTools =
    runtime.phase === 'ready'
      ? runtime.tools.filter((tool) => !disabledToolSet.has(tool.name)).length
      : 0
  const secretCount = diagnostics
    ? diagnostics.secrets.envKeys.length + diagnostics.secrets.headerKeys.length
    : 0

  return (
    <div className={styles.serverCard}>
      <div className={styles.serverTop}>
        <button
          type="button"
          className={styles.expandButton}
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <span className={styles.chevron} aria-hidden="true">
            {expanded ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
          </span>
          <span className={styles.serverIdentity}>
            <span className={styles.serverNameRow}>
              <span className={styles.serverName}>{server.name}</span>
              <ServerStatusBadge runtime={runtime} />
            </span>
            <span className={styles.serverEndpoint}>{endpointPreview(server)}</span>
          </span>
        </button>
        <Switch
          checked={server.enabled}
          aria-label={server.name}
          onChange={(checked) => {
            void client.toggleServer(server.id, checked)
          }}
        />
      </div>

      {runtime.phase === 'ready' ? (
        <div className={styles.serverSummaryBar}>
          <span>{t('mcpProtocolVersion', { version: runtime.era })}</span>
          <span>{t('mcpToolsCount', { count: runtime.tools.length })}</span>
          {runtime.resources.length + runtime.resourceTemplates.length > 0 ? (
            <span>
              {t('mcpResourcesCount', {
                count: runtime.resources.length + runtime.resourceTemplates.length,
              })}
            </span>
          ) : null}
          {runtime.prompts.length > 0 ? (
            <span>{t('mcpPromptsCount', { count: runtime.prompts.length })}</span>
          ) : null}
        </div>
      ) : null}

      {runtime.phase === 'auth_required' ? (
        <div className={styles.serverBannerWrap}>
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
            {runtime.message || t('mcpStatusAuthRequired')}
          </Banner>
        </div>
      ) : null}

      {runtime.phase === 'error' ? (
        <div className={styles.serverBannerWrap}>
          <Banner
            tone="error"
            compact
            action={
              <Button
                variant="outlined"
                size="s"
                loading={refreshBusy}
                onClick={() => void handleRefresh()}
              >
                {t('mcpReconnectServer')}
              </Button>
            }
          >
            {runtime.message}
          </Banner>
        </div>
      ) : null}

      {expanded ? (
        <div className={styles.inlay}>
          <div className={styles.policyBlock}>
            <div className={styles.fieldHeading}>{t('mcpApprovalPolicyLabel')}</div>
            <SegmentedControl<McpApprovalPolicy>
              ariaLabel={t('mcpApprovalPolicyLabel')}
              value={server.approvalPolicy}
              options={[
                { value: 'ask-changes', label: t('mcpPolicyAskChanges') },
                { value: 'ask-always', label: t('mcpPolicyAskAlways') },
                { value: 'allow-all', label: t('mcpPolicyAllowAll') },
              ]}
              onChange={(policy) => {
                void client.updateServer(server.id, { approvalPolicy: policy })
              }}
            />
          </div>

          {runtime.phase === 'ready' && runtime.tools.length > 0 ? (
            <details className={styles.disclosure}>
              <summary className={styles.disclosureSummary}>
                {t('mcpToolsDisclosure', { enabled: enabledTools, total: totalTools })}
              </summary>
              <div className={styles.disclosureBody}>
                {runtime.tools.map((tool) => {
                  const isOn = !disabledToolSet.has(tool.name)
                  return (
                    <div key={tool.name} className={styles.toolRow}>
                      <div className={styles.toolMeta}>
                        <span className={styles.toolName}>{tool.title || tool.name}</span>
                        {tool.description ? (
                          <span className={styles.toolDesc}>{tool.description}</span>
                        ) : null}
                      </div>
                      <Switch
                        checked={isOn}
                        aria-label={tool.title || tool.name}
                        onChange={(checked) =>
                          client.toggleServerTool(server.id, tool.name, checked)
                        }
                      />
                    </div>
                  )
                })}
              </div>
            </details>
          ) : null}

          <details
            className={styles.disclosure}
            onToggle={(event) => {
              if ((event.currentTarget as HTMLDetailsElement).open) {
                loadDiagnostics()
              }
            }}
          >
            <summary className={styles.disclosureSummary}>{t('mcpDiagnosticsDisclosure')}</summary>
            <div className={styles.disclosureBody}>
              {diagnostics ? (
                <>
                  <div className={styles.diagMeta}>
                    {secretCount > 0 ? (
                      <span>{t('mcpSecretsSummary', { count: secretCount })}</span>
                    ) : null}
                    {diagnostics.secrets.hasOauthToken ? (
                      <span>{t('mcpOAuthConnected')}</span>
                    ) : null}
                  </div>
                  {diagnostics.stderr.trim() ? (
                    <pre className={styles.diagLog}>{diagnostics.stderr}</pre>
                  ) : (
                    <p className={styles.diagEmpty}>{t('mcpDiagnosticsEmpty')}</p>
                  )}
                </>
              ) : (
                <p className={styles.diagEmpty}>{t('mcpPickerLoading')}</p>
              )}
            </div>
          </details>

          <div className={styles.cardActions}>
            <div className={styles.cardActionGroup}>
              <Button
                variant="outlined"
                size="s"
                loading={refreshBusy}
                onClick={() => void handleRefresh()}
              >
                {runtime.phase === 'ready' ? t('mcpRefreshServer') : t('mcpReconnectServer')}
              </Button>
              <Button variant="outlined" size="s" onClick={() => onEdit(server)}>
                {t('mcpEditServer')}
              </Button>
              {server.config.transport === 'http' ? (
                diagnostics?.secrets.hasOauthToken ? (
                  <Button
                    variant="outlined"
                    size="s"
                    onClick={() => {
                      void client.signOutOAuth(server.id).then(loadDiagnostics)
                    }}
                  >
                    {t('mcpSignOut')}
                  </Button>
                ) : (
                  <Button
                    variant="outlined"
                    size="s"
                    loading={oauthBusy}
                    onClick={() => void handleSignIn()}
                  >
                    {t('mcpSignIn')}
                  </Button>
                )
              ) : null}
            </div>
            <SettingInlineConfirm
              confirming={confirmRemove}
              triggerLabel={t('mcpRemoveServer')}
              confirmLabel={t('mcpRemoveServerConfirm')}
              cancelLabel={t('mcpCancel')}
              onOpen={() => setConfirmRemove(true)}
              onCancel={() => setConfirmRemove(false)}
              onConfirm={() => {
                setConfirmRemove(false)
                void client.removeServer(server.id)
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  )
}

export const createMcpSettings = (client: McpClientPort) => {
  const McpSettings = () => {
    const t = mcpMessages.useTranslate()
    const servers = useSyncExternalStore(client.subscribe, client.getServers, client.getServers)
    const runtimes = useSyncExternalStore(client.subscribe, client.getRuntimes, client.getRuntimes)
    const savedCimdUrl = useSyncExternalStore(
      client.subscribe,
      client.getCimdUrl,
      client.getCimdUrl
    )

    const [editorState, setEditorState] = useState<{
      readonly open: boolean
      readonly editing: McpServerRecord | null
      readonly nonce: number
    }>({ open: false, editing: null, nonce: 0 })

    const [cimdDraft, setCimdDraft] = useState(savedCimdUrl)
    const [cimdStatus, setCimdStatus] = useState<string | null>(null)

    const openAdd = () =>
      setEditorState((prev) => ({ open: true, editing: null, nonce: prev.nonce + 1 }))
    const openEdit = (server: McpServerRecord) =>
      setEditorState((prev) => ({ open: true, editing: server, nonce: prev.nonce + 1 }))
    const closeEditor = () => setEditorState((prev) => ({ ...prev, open: false }))

    return (
      <div className={styles.root}>
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 className={styles.title}>{t('mcpSettingsTitle')}</h2>
            <p className={styles.subtitle}>{t('mcpSettingsSubtitle')}</p>
          </div>
          {servers.length > 0 ? (
            <Button variant="primary" size="m" className={styles.headerAction} onClick={openAdd}>
              {t('mcpAddServer')}
            </Button>
          ) : null}
        </div>

        {servers.length === 0 ? (
          <EmptyState
            icon={<IconPlugOutline16 />}
            title={t('mcpEmptyTitle')}
            description={t('mcpEmptyDescription')}
            action={
              <Button variant="primary" size="m" onClick={openAdd}>
                {t('mcpAddServer')}
              </Button>
            }
          />
        ) : (
          <div className={styles.serverList}>
            {servers.map((server) => (
              <ServerCard
                key={server.id}
                server={server}
                runtime={runtimes[server.id] ?? { phase: 'disconnected' }}
                client={client}
                onEdit={openEdit}
              />
            ))}
          </div>
        )}

        <SettingGroup>
          <SettingRow
            stack
            label={t('mcpCimdLabel')}
            description={t('mcpCimdDescription')}
            status={cimdStatus ? { text: cimdStatus } : null}
          >
            <div className={styles.cimdRow}>
              <TextField
                containerClassName={styles.cimdField}
                type="url"
                placeholder="https://example.com/oauth-client.json"
                value={cimdDraft}
                onChange={(event) => {
                  setCimdDraft(event.target.value)
                  setCimdStatus(null)
                }}
              />
              <Button
                variant="outlined"
                size="m"
                onClick={() => {
                  client.setCimdUrl(cimdDraft)
                  setCimdStatus(t('mcpCimdSaved'))
                }}
              >
                {t('mcpCimdSave')}
              </Button>
            </div>
          </SettingRow>
        </SettingGroup>

        <ServerEditorModal
          key={editorState.nonce}
          open={editorState.open}
          editing={editorState.editing}
          client={client}
          onClose={closeEditor}
        />
      </div>
    )
  }

  return McpSettings
}
