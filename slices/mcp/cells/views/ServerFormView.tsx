import {
  Banner,
  Button,
  Disclosure,
  DrillInPage,
  GroupedList,
  GroupedRow,
  IconLockOutline12,
  TextAreaField,
  TextField,
} from '@simple-syrup/lib-ui'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  deriveServerNameFromCommand,
  deriveServerNameFromUrl,
  detectSmartServerInput,
  formatCommandForInput,
  formatKeyValueLines,
  mcpMessages,
  parseCommandLine,
  parseKeyValueLinesStrict,
  parseMcpJsonImport,
  validateCimdUrl,
  validateRemoteUrl,
  type McpSecretPatch,
  type McpServerRecord,
  type McpSettingsPort,
} from '../../kernel/index.js'
import styles from './McpSettings.module.css'

export type ServerFormViewProps = {
  readonly client: McpSettingsPort
  readonly editing: McpServerRecord | null
  readonly initialOpenOAuth?: boolean
  readonly onBack: () => void
  readonly onSaved: (serverId?: string) => void
}

const formatJsonError = (
  result: {
    readonly reason: 'empty' | 'invalidJson' | 'noServers' | 'invalidEntry'
    readonly entryName?: string
    readonly entryReason?: 'notObject' | 'unsupportedUrl' | 'missingEndpoint'
  },
  t: ReturnType<typeof mcpMessages.useTranslate>
): string => {
  if (result.reason === 'empty') {
    return t('mcpErrorInputRequired')
  }
  if (result.reason === 'invalidJson') {
    return t('mcpErrorJsonSyntax')
  }
  if (result.reason === 'noServers') {
    return t('mcpErrorJsonNoServers')
  }
  const name = result.entryName ?? 'MCP'
  if (result.entryReason === 'notObject') {
    return t('mcpErrorJsonEntryNotObject', { name })
  }
  if (result.entryReason === 'unsupportedUrl') {
    return t('mcpErrorJsonEntryUrl', { name })
  }
  if (result.entryReason === 'missingEndpoint') {
    return t('mcpErrorJsonEntryMissing', { name })
  }
  return t('mcpErrorJsonSyntax')
}

export const ServerFormView = ({
  client,
  editing,
  initialOpenOAuth = false,
  onBack,
  onSaved,
}: ServerFormViewProps) => {
  const t = mcpMessages.useTranslate()
  const savedCimdUrl = useSyncExternalStore(client.subscribe, client.getCimdUrl, client.getCimdUrl)
  const secretSummaries = useSyncExternalStore(
    client.subscribe,
    client.getSecretSummaries,
    client.getSecretSummaries
  )
  const secretSummary = editing ? secretSummaries[editing.id] : undefined

  const initialHeaders =
    editing?.config.transport === 'http' ? formatKeyValueLines(editing.config.headers, ':') : ''
  const initialEnv =
    editing?.config.transport === 'stdio' ? formatKeyValueLines(editing.config.env, '=') : ''
  const initialCommand =
    editing?.config.transport === 'stdio'
      ? formatCommandForInput(editing.config.command, editing.config.args)
      : ''
  const initialUrl = editing?.config.transport === 'http' ? editing.config.url : ''
  const initialCwd = editing?.config.transport === 'stdio' ? (editing.config.cwd ?? '') : ''
  const initialClientId = editing?.oauthClientId ?? ''
  const initialScopes = editing?.oauthScopes ?? ''

  const [smartInput, setSmartInput] = useState('')
  const [name, setName] = useState(editing?.name ?? '')
  const [url, setUrl] = useState(initialUrl)
  const [commandText, setCommandText] = useState(initialCommand)
  const [cwd, setCwd] = useState(initialCwd)
  const [headersText, setHeadersText] = useState(initialHeaders)
  const [envText, setEnvText] = useState(initialEnv)
  const [clientId, setClientId] = useState(initialClientId)
  const [scopes, setScopes] = useState(initialScopes)
  const [cimdDraft, setCimdDraft] = useState(savedCimdUrl)
  const [removedSecretKeys, setRemovedSecretKeys] = useState<readonly string[]>([])

  const hasInitialOAuthValues = Boolean(initialClientId || initialScopes || savedCimdUrl)
  const [moreOpen, setMoreOpen] = useState(initialOpenOAuth)
  const [oauthOpen, setOauthOpen] = useState(initialOpenOAuth || hasInitialOAuthValues)

  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  useEffect(() => {
    if (!editing) {
      return
    }
    let active = true
    void client.refreshSecretSummary(editing.id).catch(() => {
      if (!active) {
        return
      }
    })
    return () => {
      active = false
    }
  }, [client, editing])

  const detectedKind = useMemo(
    () =>
      editing
        ? editing.config.transport === 'http'
          ? 'remote'
          : 'local'
        : detectSmartServerInput(smartInput),
    [editing, smartInput]
  )

  const parsedJsonPreview = useMemo(() => {
    if (editing || detectedKind !== 'json') {
      return null
    }
    return parseMcpJsonImport(smartInput)
  }, [detectedKind, editing, smartInput])

  const isDirty = editing
    ? name !== editing.name ||
      url !== initialUrl ||
      commandText !== initialCommand ||
      cwd !== initialCwd ||
      headersText !== initialHeaders ||
      envText !== initialEnv ||
      clientId !== initialClientId ||
      scopes !== initialScopes ||
      cimdDraft !== savedCimdUrl ||
      removedSecretKeys.length > 0
    : Boolean(
        smartInput.trim() ||
        name.trim() ||
        cwd.trim() ||
        headersText.trim() ||
        envText.trim() ||
        clientId.trim() ||
        scopes.trim() ||
        cimdDraft !== savedCimdUrl
      )

  const clearFieldError = (field: string) => {
    setErrors((prev) => {
      if (!(field in prev)) {
        return prev
      }
      return Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field))
    })
  }

  const toggleSecretRemoval = (key: string) => {
    setRemovedSecretKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    )
  }

  const handleRequestBack = () => {
    if (saving) {
      return
    }
    if (isDirty) {
      setConfirmDiscard(true)
      return
    }
    onBack()
  }

  const saveRemote = async (rawUrl: string) => {
    const nextErrors: Record<string, string> = {}
    const checkedUrl = validateRemoteUrl(rawUrl)
    if (!checkedUrl.ok) {
      const targetKey = editing ? 'url' : 'smartInput'
      nextErrors[targetKey] =
        checkedUrl.reason === 'empty' ? t('mcpErrorUrlRequired') : t('mcpErrorUrlFormat')
    }

    const parsedHeaders = parseKeyValueLinesStrict(headersText, ':')
    if (!parsedHeaders.ok) {
      nextErrors.headers = t('mcpErrorHeadersLine', {
        lines: parsedHeaders.invalidLines.join(', '),
      })
      setMoreOpen(true)
    }

    const checkedCimd = validateCimdUrl(cimdDraft)
    if (!checkedCimd.ok) {
      nextErrors.cimd = t('mcpErrorCimdHttps')
      setMoreOpen(true)
      setOauthOpen(true)
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }
    if (!checkedUrl.ok || !parsedHeaders.ok || !checkedCimd.ok) {
      return
    }

    const resolvedName = name.trim() || deriveServerNameFromUrl(checkedUrl.url)
    const secretPatch: McpSecretPatch = {
      ...(Object.keys(parsedHeaders.secret).length > 0 ? { setHeaders: parsedHeaders.secret } : {}),
      ...(removedSecretKeys.length > 0 ? { removeHeaders: removedSecretKeys } : {}),
    }
    const secrets = secretPatch.setHeaders || secretPatch.removeHeaders ? secretPatch : undefined

    const config = {
      transport: 'http' as const,
      url: checkedUrl.url,
      headers: parsedHeaders.plain,
    }
    const oauthPatch = {
      ...(clientId.trim() ? { oauthClientId: clientId.trim() } : { oauthClientId: undefined }),
      ...(scopes.trim() ? { oauthScopes: scopes.trim() } : { oauthScopes: undefined }),
    }

    setSaving(true)
    setSubmitError(null)
    try {
      if (cimdDraft.trim() !== savedCimdUrl) {
        client.setCimdUrl(checkedCimd.url)
      }
      if (editing) {
        await client.updateServer(
          editing.id,
          { name: resolvedName, config, ...oauthPatch },
          secrets,
          { waitForConnect: false }
        )
        onSaved(editing.id)
      } else {
        const added = await client.addServer(
          {
            name: resolvedName,
            enabled: true,
            approvalPolicy: 'ask-changes',
            config,
            disabledTools: [],
            ...(clientId.trim() ? { oauthClientId: clientId.trim() } : {}),
            ...(scopes.trim() ? { oauthScopes: scopes.trim() } : {}),
          },
          secrets,
          { waitForConnect: false }
        )
        onSaved(added.id)
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const saveLocal = async (rawCommand: string) => {
    const nextErrors: Record<string, string> = {}
    const parsedCmd = parseCommandLine(rawCommand)
    if (!parsedCmd.ok) {
      const targetKey = editing ? 'command' : 'smartInput'
      nextErrors[targetKey] =
        parsedCmd.reason === 'unterminatedQuote'
          ? t('mcpErrorCommandQuotes')
          : t('mcpErrorCommandRequired')
    }

    const parsedEnv = parseKeyValueLinesStrict(envText, '=')
    if (!parsedEnv.ok) {
      nextErrors.env = t('mcpErrorEnvLine', { lines: parsedEnv.invalidLines.join(', ') })
      setMoreOpen(true)
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }
    if (!parsedCmd.ok || !parsedEnv.ok) {
      return
    }

    const resolvedName =
      name.trim() || deriveServerNameFromCommand(parsedCmd.command, parsedCmd.args)
    const secretPatch: McpSecretPatch = {
      ...(Object.keys(parsedEnv.secret).length > 0 ? { setEnv: parsedEnv.secret } : {}),
      ...(removedSecretKeys.length > 0 ? { removeEnv: removedSecretKeys } : {}),
    }
    const secrets = secretPatch.setEnv || secretPatch.removeEnv ? secretPatch : undefined
    const config = {
      transport: 'stdio' as const,
      command: parsedCmd.command,
      args: parsedCmd.args,
      env: parsedEnv.plain,
      ...(cwd.trim() ? { cwd: cwd.trim() } : { cwd: null }),
    }

    setSaving(true)
    setSubmitError(null)
    try {
      if (editing) {
        await client.updateServer(editing.id, { name: resolvedName, config }, secrets, {
          waitForConnect: false,
        })
        onSaved(editing.id)
      } else {
        const added = await client.addServer(
          {
            name: resolvedName,
            enabled: true,
            approvalPolicy: 'ask-changes',
            config,
            disabledTools: [],
          },
          secrets,
          { waitForConnect: false }
        )
        onSaved(added.id)
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const saveJson = async () => {
    const parsed = parseMcpJsonImport(smartInput)
    if (!parsed.ok) {
      setErrors({ smartInput: formatJsonError(parsed, t) })
      return
    }
    setSaving(true)
    setSubmitError(null)
    try {
      const result = await client.importServersFromJson(smartInput, { waitForConnect: false })
      if (!result.ok) {
        setErrors({ smartInput: formatJsonError(result, t) })
        return
      }
      onSaved(result.added.length === 1 ? result.added[0]?.id : undefined)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = () => {
    setConfirmDiscard(false)
    if (editing) {
      if (editing.config.transport === 'http') {
        void saveRemote(url)
      } else {
        void saveLocal(commandText)
      }
      return
    }
    if (detectedKind === 'empty') {
      setErrors({ smartInput: t('mcpErrorInputRequired') })
      return
    }
    if (detectedKind === 'json') {
      void saveJson()
    } else if (detectedKind === 'remote') {
      void saveRemote(smartInput)
    } else {
      void saveLocal(smartInput)
    }
  }

  const detectedBadgeText = (() => {
    if (editing || detectedKind === 'empty') {
      return null
    }
    if (detectedKind === 'remote') {
      return t('mcpDetectedRemote')
    }
    if (detectedKind === 'local') {
      return t('mcpDetectedLocal')
    }
    if (parsedJsonPreview?.ok) {
      return parsedJsonPreview.items.length === 1
        ? t('mcpDetectedJsonOne')
        : t('mcpDetectedJsonMany', { count: parsedJsonPreview.items.length })
    }
    return null
  })()

  const primarySubmitLabel = (() => {
    if (editing) {
      return t('mcpSaveChanges')
    }
    if (detectedKind === 'json' && parsedJsonPreview?.ok && parsedJsonPreview.items.length > 1) {
      return t('mcpAddServersMany', { count: parsedJsonPreview.items.length })
    }
    return t('mcpAddServer')
  })()

  const storedKeys = editing
    ? editing.config.transport === 'http'
      ? (secretSummary?.headerKeys ?? [])
      : (secretSummary?.envKeys ?? [])
    : []

  const renderRemoteOptions = () => (
    <div className={styles.optionsBody}>
      <TextAreaField
        label={t('mcpFieldHeaders')}
        hint={t('mcpFieldHeadersHint')}
        monospace
        rows={3}
        placeholder="Authorization: Bearer ..."
        value={headersText}
        error={errors.headers ?? null}
        onChange={(event) => {
          setHeadersText(event.target.value)
          clearFieldError('headers')
        }}
      />
      <Disclosure
        className={styles.oauthSection}
        label={t('mcpOAuthOptions')}
        open={oauthOpen}
        onOpenChange={setOauthOpen}
      >
        <div className={styles.oauthFields}>
          <TextField
            label={t('mcpFieldClientId')}
            hint={t('mcpFieldClientIdHint')}
            monospace
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
          />
          <TextField
            label={t('mcpFieldScopes')}
            hint={t('mcpFieldScopesHint')}
            placeholder="read write"
            value={scopes}
            onChange={(event) => setScopes(event.target.value)}
          />
          <TextField
            label={t('mcpCimdLabel')}
            hint={t('mcpCimdHint')}
            type="url"
            monospace
            placeholder="https://example.com/oauth-client.json"
            value={cimdDraft}
            error={errors.cimd ?? null}
            onChange={(event) => {
              setCimdDraft(event.target.value)
              clearFieldError('cimd')
            }}
          />
        </div>
      </Disclosure>
    </div>
  )

  const renderLocalOptions = () => (
    <div className={styles.optionsBody}>
      <TextField
        label={t('mcpFieldCwd')}
        hint={t('mcpFieldCwdHint')}
        monospace
        value={cwd}
        onChange={(event) => setCwd(event.target.value)}
      />
      <TextAreaField
        label={t('mcpFieldEnv')}
        hint={t('mcpFieldEnvHint')}
        monospace
        rows={3}
        placeholder="API_TOKEN=..."
        value={envText}
        error={errors.env ?? null}
        onChange={(event) => {
          setEnvText(event.target.value)
          clearFieldError('env')
        }}
      />
    </div>
  )

  const canReadClipboard =
    typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function'

  const handlePasteClipboard = async () => {
    if (!canReadClipboard) {
      return
    }
    try {
      const text = await navigator.clipboard.readText()
      if (text.trim()) {
        setSmartInput(text)
        clearFieldError('smartInput')
        setSubmitError(null)
      }
    } catch {
      // Clipboard permission denied or unavailable; ignore quietly.
    }
  }

  const smartRows = Math.min(10, Math.max(1, smartInput ? smartInput.split('\n').length : 1))

  const smartLabelAction = detectedBadgeText ? (
    <span className={styles.detectedLabel} role="status" aria-live="polite">
      {detectedBadgeText}
    </span>
  ) : canReadClipboard ? (
    <button
      type="button"
      className={styles.labelTextAction}
      onClick={() => void handlePasteClipboard()}
    >
      {t('mcpPasteAction')}
    </button>
  ) : null

  return (
    <div className={styles.root}>
      <DrillInPage
        variant="inline"
        backLabel={editing ? editing.name : t('mcpBackToServers')}
        backDisabled={saving}
        onBack={handleRequestBack}
        title={editing ? t('mcpEditServerTitle', { name: editing.name }) : t('mcpAddServerTitle')}
      >
        <form
          className={styles.form}
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          {!editing ? (
            <>
              <TextAreaField
                label={t('mcpSmartInputLabel')}
                labelAction={smartLabelAction}
                hint={t('mcpSmartInputHint')}
                monospace
                rows={smartRows}
                boxClassName={styles.smartTextareaBox}
                className={styles.smartTextarea}
                autoFocus
                placeholder="https://mcp.example.com/mcp"
                value={smartInput}
                error={errors.smartInput ?? null}
                onChange={(event) => {
                  setSmartInput(event.target.value)
                  clearFieldError('smartInput')
                  setSubmitError(null)
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    handleSubmit()
                    return
                  }
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !smartInput.includes('\n') &&
                    detectedKind !== 'json'
                  ) {
                    event.preventDefault()
                    handleSubmit()
                  }
                }}
              />

              {detectedKind === 'json' && parsedJsonPreview?.ok ? (
                <div className={styles.jsonPreview} aria-label={t('mcpJsonPreviewHeading')}>
                  <div className={styles.sectionCaption}>{t('mcpJsonPreviewHeading')}</div>
                  <GroupedList>
                    {parsedJsonPreview.items.map((item, idx) => {
                      const endpoint =
                        item.server.config.transport === 'http'
                          ? item.server.config.url
                          : [item.server.config.command, ...item.server.config.args].join(' ')
                      const secretKeys = [
                        ...Object.keys(item.secrets.setHeaders ?? {}),
                        ...Object.keys(item.secrets.setEnv ?? {}),
                      ]
                      return (
                        <div key={`${item.server.name}-${idx}`} className={styles.jsonPreviewItem}>
                          <div className={styles.jsonPreviewHead}>
                            <span className={styles.jsonPreviewName}>{item.server.name}</span>
                            <span className={styles.jsonPreviewTransport}>
                              {item.server.config.transport === 'http'
                                ? t('mcpJsonTransportRemote')
                                : t('mcpJsonTransportLocal')}
                            </span>
                          </div>
                          <div className={styles.jsonPreviewEndpoint}>{endpoint}</div>
                          {secretKeys.length > 0 ? (
                            <div className={styles.jsonPreviewMeta}>
                              <IconLockOutline12 />
                              <span>
                                {t('mcpJsonSecretsDetected', { keys: secretKeys.join(', ') })}
                              </span>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </GroupedList>
                  {parsedJsonPreview.items.some((item) => item.strippedAllowAll) ? (
                    <p className={styles.safePolicyNote}>{t('mcpJsonSafePolicyNote')}</p>
                  ) : null}
                </div>
              ) : (
                <TextField
                  label={t('mcpFieldName')}
                  hint={t('mcpFieldNameHint')}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              )}

              {detectedKind !== 'json' ? (
                <Disclosure
                  className={styles.disclosureBlock}
                  label={t('mcpMoreOptions')}
                  open={moreOpen}
                  onOpenChange={setMoreOpen}
                >
                  {detectedKind === 'remote' ? (
                    renderRemoteOptions()
                  ) : detectedKind === 'local' ? (
                    renderLocalOptions()
                  ) : (
                    <p className={styles.mutedNote}>{t('mcpMoreOptionsEmptyHint')}</p>
                  )}
                </Disclosure>
              ) : null}
            </>
          ) : (
            <>
              <TextField
                label={t('mcpFieldNameEdit')}
                hint={t('mcpFieldNameHint')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {editing.config.transport === 'http' ? (
                <>
                  <TextField
                    label={t('mcpFieldUrl')}
                    hint={t('mcpFieldUrlHint')}
                    type="url"
                    monospace
                    value={url}
                    error={errors.url ?? null}
                    onChange={(event) => {
                      setUrl(event.target.value)
                      clearFieldError('url')
                    }}
                  />
                  {renderRemoteOptions()}
                </>
              ) : (
                <>
                  <TextField
                    label={t('mcpFieldCommand')}
                    hint={t('mcpFieldCommandHint')}
                    monospace
                    value={commandText}
                    error={errors.command ?? null}
                    onChange={(event) => {
                      setCommandText(event.target.value)
                      clearFieldError('command')
                    }}
                  />
                  {renderLocalOptions()}
                </>
              )}

              {storedKeys.length > 0 ? (
                <div className={styles.storedSecrets}>
                  <div className={styles.sectionCaption}>{t('mcpStoredSecretsLabel')}</div>
                  <p className={styles.sectionHint}>{t('mcpStoredSecretsHint')}</p>
                  <GroupedList>
                    {storedKeys.map((key) => {
                      const marked = removedSecretKeys.includes(key)
                      return (
                        <GroupedRow
                          key={key}
                          className={styles.secretKeyRow}
                          title={
                            <span className={styles.secretKeyIdentity}>
                              <IconLockOutline12 />
                              <code
                                className={marked ? styles.secretKeyRemoved : styles.secretKeyName}
                              >
                                {key}
                              </code>
                            </span>
                          }
                          meta={
                            marked ? (
                              <span className={styles.secretKeyTag}>
                                {t('mcpSecretMarkedRemove')}
                              </span>
                            ) : undefined
                          }
                          action={
                            <Button
                              variant="ghost"
                              size="s"
                              onClick={() => toggleSecretRemoval(key)}
                            >
                              {marked ? t('mcpSecretUndoAction') : t('mcpSecretRemoveAction')}
                            </Button>
                          }
                        />
                      )
                    })}
                  </GroupedList>
                </div>
              ) : null}
            </>
          )}

          {submitError ? (
            <Banner tone="error" compact>
              {submitError}
            </Banner>
          ) : null}

          {confirmDiscard ? (
            <Banner
              tone="warning"
              compact
              action={
                <div className={styles.inlineActionRow}>
                  <Button variant="outlined" size="s" onClick={() => setConfirmDiscard(false)}>
                    {t('mcpKeepEditing')}
                  </Button>
                  <Button variant="danger" size="s" onClick={onBack}>
                    {t('mcpDiscardChanges')}
                  </Button>
                </div>
              }
            >
              {t('mcpUnsavedChangesPrompt')}
            </Banner>
          ) : null}

          <div className={styles.formActions}>
            <Button variant="primary" size="s" shape="rounded" type="submit" loading={saving}>
              {primarySubmitLabel}
            </Button>
          </div>
        </form>
      </DrillInPage>
    </div>
  )
}
