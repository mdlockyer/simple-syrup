import {
  Banner,
  Button,
  Dialog,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextAreaField,
  TextField,
} from '@deepseek-chat/lib-ui'
import { useState } from 'react'
import {
  deriveServerNameFromCommand,
  deriveServerNameFromUrl,
  isLikelySecretKey,
  mcpMessages,
  parseCommandLine,
  validateRemoteUrl,
  type McpClientPort,
  type McpSecretPatch,
  type McpServerRecord,
} from '../../kernel/index.js'
import styles from './McpSettings.module.css'

type EditorTab = 'remote' | 'local' | 'json'

const formatKeyValueLines = (record: Readonly<Record<string, string>>, sep: ':' | '='): string =>
  Object.entries(record)
    .map(([key, value]) => (sep === ':' ? `${key}: ${value}` : `${key}=${value}`))
    .join('\n')

const parseKeyValueLines = (
  raw: string,
  sep: ':' | '='
): { readonly plain: Record<string, string>; readonly secret: Record<string, string> } => {
  const plain: Record<string, string> = {}
  const secret: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const idx = line.indexOf(sep)
    if (idx <= 0) {
      continue
    }
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (!key) {
      continue
    }
    if (isLikelySecretKey(key)) {
      secret[key] = value
    } else {
      plain[key] = value
    }
  }
  return { plain, secret }
}

const formatCommandForInput = (command: string, args: readonly string[]): string =>
  [command, ...args].map((part) => (/[\s"'\\]/.test(part) ? JSON.stringify(part) : part)).join(' ')

export type ServerEditorModalProps = {
  readonly open: boolean
  readonly editing: McpServerRecord | null
  readonly client: McpClientPort
  readonly onClose: () => void
}

export const ServerEditorModal = ({ open, editing, client, onClose }: ServerEditorModalProps) => {
  const t = mcpMessages.useTranslate()
  const initialTab: EditorTab = editing?.config.transport === 'stdio' ? 'local' : 'remote'
  const [tab, setTab] = useState<EditorTab>(initialTab)
  const [name, setName] = useState(editing?.name ?? '')
  const [url, setUrl] = useState(editing?.config.transport === 'http' ? editing.config.url : '')
  const [headersText, setHeadersText] = useState(
    editing?.config.transport === 'http' ? formatKeyValueLines(editing.config.headers, ':') : ''
  )
  const [clientId, setClientId] = useState(editing?.oauthClientId ?? '')
  const [scopes, setScopes] = useState(editing?.oauthScopes ?? '')
  const [commandText, setCommandText] = useState(
    editing?.config.transport === 'stdio'
      ? formatCommandForInput(editing.config.command, editing.config.args)
      : ''
  )
  const [cwd, setCwd] = useState(
    editing?.config.transport === 'stdio' ? (editing.config.cwd ?? '') : ''
  )
  const [envText, setEnvText] = useState(
    editing?.config.transport === 'stdio' ? formatKeyValueLines(editing.config.env, '=') : ''
  )
  const [jsonText, setJsonText] = useState('')
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const clearFieldError = (field: string) => {
    setErrors((prev) => {
      if (!(field in prev)) {
        return prev
      }
      return Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field))
    })
  }

  const handleSaveRemote = async () => {
    const checkedUrl = validateRemoteUrl(url)
    const nextErrors: Record<string, string> = {}
    if (!checkedUrl.ok) {
      nextErrors.url =
        checkedUrl.reason === 'empty' ? t('mcpErrorUrlRequired') : t('mcpErrorUrlFormat')
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }
    if (!checkedUrl.ok) {
      return
    }
    const resolvedName = name.trim() || deriveServerNameFromUrl(checkedUrl.url)
    const { plain, secret } = parseKeyValueLines(headersText, ':')
    const secrets: McpSecretPatch | undefined =
      Object.keys(secret).length > 0 ? { setHeaders: secret } : undefined
    const config = {
      transport: 'http' as const,
      url: checkedUrl.url,
      headers: plain,
    }
    const oauthPatch = {
      ...(clientId.trim() ? { oauthClientId: clientId.trim() } : { oauthClientId: undefined }),
      ...(scopes.trim() ? { oauthScopes: scopes.trim() } : { oauthScopes: undefined }),
    }
    setSaving(true)
    setSubmitError(null)
    try {
      if (editing) {
        await client.updateServer(
          editing.id,
          { name: resolvedName, config, ...oauthPatch },
          secrets
        )
      } else {
        await client.addServer(
          {
            name: resolvedName,
            enabled: true,
            approvalPolicy: 'ask-changes',
            config,
            disabledTools: [],
            ...(clientId.trim() ? { oauthClientId: clientId.trim() } : {}),
            ...(scopes.trim() ? { oauthScopes: scopes.trim() } : {}),
          },
          secrets
        )
      }
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveLocal = async () => {
    if (!client.supportsStdio) {
      setSubmitError(t('mcpWebStdioNotice'))
      return
    }
    const parsedCmd = parseCommandLine(commandText)
    const nextErrors: Record<string, string> = {}
    if (!parsedCmd.ok) {
      nextErrors.command =
        parsedCmd.reason === 'unterminatedQuote'
          ? t('mcpErrorCommandQuotes')
          : t('mcpErrorCommandRequired')
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }
    if (!parsedCmd.ok) {
      return
    }
    const resolvedName =
      name.trim() || deriveServerNameFromCommand(parsedCmd.command, parsedCmd.args)
    const { plain, secret } = parseKeyValueLines(envText, '=')
    const secrets: McpSecretPatch | undefined =
      Object.keys(secret).length > 0 ? { setEnv: secret } : undefined
    const config = {
      transport: 'stdio' as const,
      command: parsedCmd.command,
      args: parsedCmd.args,
      env: plain,
      ...(cwd.trim() ? { cwd: cwd.trim() } : { cwd: null }),
    }
    setSaving(true)
    setSubmitError(null)
    try {
      if (editing) {
        await client.updateServer(editing.id, { name: resolvedName, config }, secrets)
      } else {
        await client.addServer(
          {
            name: resolvedName,
            enabled: true,
            approvalPolicy: 'ask-changes',
            config,
            disabledTools: [],
          },
          secrets
        )
      }
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveJson = async () => {
    setSaving(true)
    setSubmitError(null)
    try {
      const result = await client.importServersFromJson(jsonText)
      if (!result.ok) {
        if (result.reason === 'stdioUnsupported') {
          setSubmitError(t('mcpWebStdioNotice'))
          return
        }
        const msg =
          result.reason === 'empty'
            ? t('mcpErrorJsonRequired')
            : result.reason === 'invalidJson'
              ? t('mcpErrorJsonSyntax')
              : result.reason === 'noServers'
                ? t('mcpErrorJsonNoServers')
                : result.detail || t('mcpErrorJsonSyntax')
        setErrors({ json: msg })
        return
      }
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = () => {
    if (tab === 'remote') {
      void handleSaveRemote()
    } else if (tab === 'local') {
      void handleSaveLocal()
    } else {
      void handleSaveJson()
    }
  }

  const showSubmit = tab !== 'local' || client.supportsStdio

  return (
    <Dialog
      open={open}
      size="md"
      closable
      dismissible={!saving}
      title={editing ? t('mcpEditServer') : t('mcpAddServer')}
      onClose={() => {
        if (!saving) {
          onClose()
        }
      }}
    >
      <form
        className={styles.editorForm}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          handleSubmit()
        }}
      >
        {!editing ? (
          <Tabs
            value={tab}
            onChange={(next) => {
              setTab(next)
              setErrors({})
              setSubmitError(null)
            }}
          >
            <TabList variant="underline" className={styles.editorTabs}>
              <Tab value="remote">{t('mcpTabRemote')}</Tab>
              <Tab value="local">{t('mcpTabLocal')}</Tab>
              <Tab value="json">{t('mcpTabJson')}</Tab>
            </TabList>

            <TabPanel value="remote" className={styles.editorPanel}>
              <TextField
                label={t('mcpFieldUrl')}
                hint={t('mcpFieldUrlHint')}
                type="url"
                placeholder="https://mcp.example.com/mcp"
                value={url}
                error={errors.url ?? null}
                onChange={(event) => {
                  setUrl(event.target.value)
                  clearFieldError('url')
                }}
              />
              <TextField
                label={`${t('mcpFieldName')} ${t('mcpOptionalSuffix')}`}
                hint={t('mcpFieldNameHint')}
                value={name}
                error={errors.name ?? null}
                onChange={(event) => {
                  setName(event.target.value)
                  clearFieldError('name')
                }}
              />
              <TextAreaField
                label={t('mcpFieldHeaders')}
                hint={t('mcpFieldHeadersHint')}
                monospace
                rows={3}
                placeholder="Authorization: Bearer ..."
                value={headersText}
                onChange={(event) => setHeadersText(event.target.value)}
              />
              <details className={styles.disclosure}>
                <summary className={styles.disclosureSummary}>{t('mcpFieldClientId')}</summary>
                <div className={styles.disclosureBody}>
                  <TextField
                    label={t('mcpFieldClientId')}
                    hint={t('mcpFieldClientIdHint')}
                    monospace
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                  />
                  <TextField
                    label={t('mcpFieldScopes')}
                    placeholder="mcp:tools mcp:resources"
                    value={scopes}
                    onChange={(event) => setScopes(event.target.value)}
                  />
                </div>
              </details>
            </TabPanel>

            <TabPanel value="local" className={styles.editorPanel}>
              {!client.supportsStdio ? (
                <Banner tone="info">{t('mcpWebStdioNotice')}</Banner>
              ) : (
                <>
                  <TextField
                    label={t('mcpFieldCommand')}
                    hint={t('mcpFieldCommandHint')}
                    monospace
                    placeholder="npx -y @modelcontextprotocol/server-filesystem /path"
                    value={commandText}
                    error={errors.command ?? null}
                    onChange={(event) => {
                      setCommandText(event.target.value)
                      clearFieldError('command')
                    }}
                  />
                  <TextField
                    label={`${t('mcpFieldName')} ${t('mcpOptionalSuffix')}`}
                    hint={t('mcpFieldNameHint')}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <TextField
                    label={t('mcpFieldCwd')}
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
                    onChange={(event) => setEnvText(event.target.value)}
                  />
                </>
              )}
            </TabPanel>

            <TabPanel value="json" className={styles.editorPanel}>
              <TextAreaField
                label={t('mcpFieldJson')}
                hint={t('mcpFieldJsonHint')}
                monospace
                rows={8}
                placeholder={
                  '{\n  "mcpServers": {\n    "demo": { "url": "https://example.com/mcp" }\n  }\n}'
                }
                value={jsonText}
                error={errors.json ?? null}
                onChange={(event) => {
                  setJsonText(event.target.value)
                  clearFieldError('json')
                }}
              />
            </TabPanel>
          </Tabs>
        ) : editing.config.transport === 'http' ? (
          <div className={styles.editorPanel}>
            <TextField
              label={t('mcpFieldName')}
              hint={t('mcpFieldNameHint')}
              value={name}
              error={errors.name ?? null}
              onChange={(event) => {
                setName(event.target.value)
                clearFieldError('name')
              }}
            />
            <TextField
              label={t('mcpFieldUrl')}
              hint={t('mcpFieldUrlHint')}
              type="url"
              value={url}
              error={errors.url ?? null}
              onChange={(event) => {
                setUrl(event.target.value)
                clearFieldError('url')
              }}
            />
            <TextAreaField
              label={t('mcpFieldHeaders')}
              hint={t('mcpFieldHeadersHint')}
              monospace
              rows={3}
              value={headersText}
              onChange={(event) => setHeadersText(event.target.value)}
            />
            <TextField
              label={t('mcpFieldClientId')}
              hint={t('mcpFieldClientIdHint')}
              monospace
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
            />
            <TextField
              label={t('mcpFieldScopes')}
              value={scopes}
              onChange={(event) => setScopes(event.target.value)}
            />
          </div>
        ) : (
          <div className={styles.editorPanel}>
            <TextField
              label={t('mcpFieldName')}
              hint={t('mcpFieldNameHint')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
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
            <TextField
              label={t('mcpFieldCwd')}
              monospace
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
            />
            <TextAreaField
              label={t('mcpFieldEnv')}
              hint={t('mcpFieldEnvHint')}
              monospace
              rows={3}
              value={envText}
              onChange={(event) => setEnvText(event.target.value)}
            />
          </div>
        )}

        {submitError ? (
          <Banner tone="error" compact>
            {submitError}
          </Banner>
        ) : null}

        <div className={styles.editorActions}>
          <Button variant="outlined" size="m" disabled={saving} onClick={onClose}>
            {t('mcpCancel')}
          </Button>
          {showSubmit ? (
            <Button variant="primary" size="m" type="submit" loading={saving}>
              {t('mcpSaveServer')}
            </Button>
          ) : null}
        </div>
      </form>
    </Dialog>
  )
}
