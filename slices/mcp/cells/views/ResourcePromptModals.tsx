import {
  Banner,
  Button,
  Dialog,
  EmptyState,
  IconDataOutline16,
  IconEditOutline16,
  TextField,
} from '@deepseek-chat/lib-ui'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  expandUriTemplate,
  extractUriTemplateParams,
  formatPromptResultForDraft,
  mcpMessages,
  type McpClientPort,
  type McpDraftBridge,
  type McpPromptSpec,
  type McpResourceSpec,
  type McpResourceTemplateSpec,
} from '../../kernel/index.js'
import styles from './ResourcePromptModals.module.css'

const base64ToFile = (dataBase64: string, name: string, mimeType: string): File => {
  const binary = atob(dataBase64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new File([bytes], name, { type: mimeType })
}

type ResourceListEntry =
  | {
      readonly kind: 'resource'
      readonly serverId: string
      readonly serverName: string
      readonly resource: McpResourceSpec
    }
  | {
      readonly kind: 'template'
      readonly serverId: string
      readonly serverName: string
      readonly template: McpResourceTemplateSpec
    }

type PromptListEntry = {
  readonly serverId: string
  readonly serverName: string
  readonly prompt: McpPromptSpec
}

const ResourcePickerBody = ({
  client,
  draft,
}: {
  client: McpClientPort
  draft: McpDraftBridge
}) => {
  const t = mcpMessages.useTranslate()
  const servers = useSyncExternalStore(client.subscribe, client.getServers, client.getServers)
  const runtimes = useSyncExternalStore(client.subscribe, client.getRuntimes, client.getRuntimes)

  const items = useMemo<ResourceListEntry[]>(() => {
    const out: ResourceListEntry[] = []
    for (const srv of servers) {
      if (!srv.enabled) {
        continue
      }
      const rt = runtimes[srv.id]
      if (rt?.phase !== 'ready') {
        continue
      }
      for (const resource of rt.resources) {
        out.push({ kind: 'resource', serverId: srv.id, serverName: srv.name, resource })
      }
      for (const template of rt.resourceTemplates) {
        out.push({ kind: 'template', serverId: srv.id, serverName: srv.name, template })
      }
    }
    return out
  }, [runtimes, servers])

  const [selectedTemplate, setSelectedTemplate] = useState<Extract<
    ResourceListEntry,
    { kind: 'template' }
  > | null>(null)
  const [templateValues, setTemplateValues] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const attachUri = async (serverId: string, uri: string, fallbackName: string, key: string) => {
    setBusyKey(key)
    setError(null)
    try {
      const res = await client.readResource(serverId, uri)
      const files: File[] = []
      for (const item of res.contents) {
        const itemUri = typeof item.uri === 'string' ? item.uri : uri
        const name = itemUri.split('/').at(-1) || fallbackName || 'resource.txt'
        const mime =
          typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'text/plain'
        if (typeof item.text === 'string') {
          files.push(new File([item.text], name, { type: mime }))
        } else if (typeof item.blob === 'string') {
          files.push(base64ToFile(item.blob, name, mime))
        }
      }
      if (files.length === 0) {
        setError('This resource returned empty content.')
        return
      }
      draft.attachFiles(files)
      client.closePicker()
    } catch (err) {
      setError(
        t('mcpResourceAttachFailed', {
          message: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setBusyKey(null)
    }
  }

  if (selectedTemplate) {
    const paramNames = extractUriTemplateParams(selectedTemplate.template.uriTemplate)
    return (
      <div className={styles.body}>
        <p className={styles.hint}>{t('mcpPickerTemplateHint')}</p>
        {error ? (
          <Banner tone="error" compact>
            {error}
          </Banner>
        ) : null}
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            const resolved = expandUriTemplate(
              selectedTemplate.template.uriTemplate,
              templateValues
            )
            void attachUri(
              selectedTemplate.serverId,
              resolved,
              selectedTemplate.template.name,
              selectedTemplate.template.uriTemplate
            )
          }}
        >
          {paramNames.map((param) => (
            <div key={param} className={styles.field}>
              <label className={styles.label} htmlFor={`mcp-tpl-${param}`}>
                {param}
              </label>
              <TextField
                id={`mcp-tpl-${param}`}
                value={templateValues[param] ?? ''}
                onChange={(event) =>
                  setTemplateValues((prev) => ({ ...prev, [param]: event.target.value }))
                }
              />
            </div>
          ))}
          <div className={styles.actions}>
            <Button variant="outlined" size="m" onClick={() => setSelectedTemplate(null)}>
              {t('mcpCancel')}
            </Button>
            <Button variant="primary" size="m" type="submit" loading={busyKey !== null}>
              {t('mcpPickerAttach')}
            </Button>
          </div>
        </form>
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <EmptyState
        icon={<IconDataOutline16 />}
        title={t('mcpPickerResourceTitle')}
        description={t('mcpPickerResourceEmpty')}
      />
    )
  }

  return (
    <div className={styles.body}>
      {error ? (
        <Banner tone="error" compact>
          {error}
        </Banner>
      ) : null}
      <div className={styles.list}>
        {items.map((item) => {
          const key =
            item.kind === 'resource'
              ? `${item.serverId}:${item.resource.uri}`
              : `${item.serverId}:${item.template.uriTemplate}`
          const title =
            item.kind === 'resource'
              ? item.resource.title || item.resource.name
              : item.template.title || item.template.name
          const desc =
            item.kind === 'resource'
              ? item.resource.description || item.resource.uri
              : item.template.description || item.template.uriTemplate
          return (
            <button
              key={key}
              type="button"
              className={styles.itemRow}
              disabled={busyKey !== null}
              onClick={() => {
                if (item.kind === 'resource') {
                  void attachUri(item.serverId, item.resource.uri, item.resource.name, key)
                } else {
                  setTemplateValues({})
                  setSelectedTemplate(item)
                }
              }}
            >
              <span className={styles.itemTop}>
                <span className={styles.itemTitle}>{title}</span>
                <span className={styles.itemServer}>{item.serverName}</span>
              </span>
              <span className={styles.itemDesc}>{desc}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

const PromptPickerBody = ({
  client,
  draft,
  preselected,
}: {
  client: McpClientPort
  draft: McpDraftBridge
  preselected?: { readonly serverId: string; readonly promptName: string }
}) => {
  const t = mcpMessages.useTranslate()
  const servers = useSyncExternalStore(client.subscribe, client.getServers, client.getServers)
  const runtimes = useSyncExternalStore(client.subscribe, client.getRuntimes, client.getRuntimes)

  const items = useMemo<PromptListEntry[]>(() => {
    const out: PromptListEntry[] = []
    for (const srv of servers) {
      if (!srv.enabled) {
        continue
      }
      const rt = runtimes[srv.id]
      if (rt?.phase !== 'ready') {
        continue
      }
      for (const prompt of rt.prompts) {
        out.push({ serverId: srv.id, serverName: srv.name, prompt })
      }
    }
    return out
  }, [runtimes, servers])

  const initialEntry = useMemo(
    () =>
      preselected
        ? (items.find(
            (item) =>
              item.serverId === preselected.serverId && item.prompt.name === preselected.promptName
          ) ?? null)
        : null,
    [items, preselected]
  )

  const [selected, setSelected] = useState<PromptListEntry | null>(initialEntry)
  const [args, setArgs] = useState<Record<string, string>>({})
  const [suggestions, setSuggestions] = useState<Record<string, readonly string[]>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const applyPrompt = async (entry: PromptListEntry, argValues: Record<string, string>) => {
    setBusy(true)
    setError(null)
    try {
      const res = await client.getPrompt(entry.serverId, entry.prompt.name, argValues)
      const formatted = formatPromptResultForDraft(res.messages)
      if (formatted.text) {
        draft.insertText(formatted.text)
      }
      if (formatted.attachments.length > 0) {
        const files = formatted.attachments.map((att) =>
          att.blobBase64
            ? base64ToFile(att.blobBase64, att.name, att.mimeType)
            : new File([att.text ?? ''], att.name, { type: att.mimeType })
        )
        draft.attachFiles(files)
      }
      client.closePicker()
    } catch (err) {
      setError(
        t('mcpPromptLoadFailed', {
          message: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (initialEntry && initialEntry.prompt.arguments.length === 0) {
      void applyPrompt(initialEntry, {})
    }
    // Run only when opened with a preselected zero-arg prompt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEntry])

  const fetchCompletions = (entry: PromptListEntry, argName: string, value: string) => {
    const rt = client.getRuntime(entry.serverId)
    if (rt.phase !== 'ready' || !rt.capabilities.completions) {
      return
    }
    void client
      .complete(entry.serverId, { type: 'ref/prompt', name: entry.prompt.name }, argName, value)
      .then((res) => {
        setSuggestions((prev) => ({ ...prev, [argName]: res.values.slice(0, 6) }))
      })
      .catch(() => undefined)
  }

  if (selected) {
    return (
      <div className={styles.body}>
        <div className={styles.selectedTitle}>{selected.prompt.title || selected.prompt.name}</div>
        {selected.prompt.description ? (
          <p className={styles.hint}>{selected.prompt.description}</p>
        ) : null}
        {error ? (
          <Banner tone="error" compact>
            {error}
          </Banner>
        ) : null}
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            for (const arg of selected.prompt.arguments) {
              if (arg.required && !(args[arg.name] ?? '').trim()) {
                setError(`Enter a value for ${arg.name}`)
                return
              }
            }
            void applyPrompt(selected, args)
          }}
        >
          {selected.prompt.arguments.map((arg) => {
            const list = suggestions[arg.name] ?? []
            return (
              <div key={arg.name} className={styles.field}>
                <label className={styles.label} htmlFor={`mcp-arg-${arg.name}`}>
                  {arg.required ? arg.name : `${arg.name} ${t('mcpOptionalSuffix')}`}
                </label>
                {arg.description ? <div className={styles.hint}>{arg.description}</div> : null}
                <TextField
                  id={`mcp-arg-${arg.name}`}
                  value={args[arg.name] ?? ''}
                  onFocus={() => fetchCompletions(selected, arg.name, args[arg.name] ?? '')}
                  onChange={(event) => {
                    const next = event.target.value
                    setArgs((prev) => ({ ...prev, [arg.name]: next }))
                    fetchCompletions(selected, arg.name, next)
                  }}
                />
                {list.length > 0 ? (
                  <div className={styles.suggestions}>
                    {list.map((val) => (
                      <button
                        key={val}
                        type="button"
                        className={styles.suggestionChip}
                        onClick={() => setArgs((prev) => ({ ...prev, [arg.name]: val }))}
                      >
                        {val}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          })}
          <div className={styles.actions}>
            {!preselected ? (
              <Button variant="outlined" size="m" onClick={() => setSelected(null)}>
                {t('mcpCancel')}
              </Button>
            ) : null}
            <Button variant="primary" size="m" type="submit" loading={busy}>
              {t('mcpPickerInsert')}
            </Button>
          </div>
        </form>
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <EmptyState
        icon={<IconEditOutline16 />}
        title={t('mcpPickerPromptTitle')}
        description={t('mcpPickerPromptEmpty')}
      />
    )
  }

  return (
    <div className={styles.body}>
      {error ? (
        <Banner tone="error" compact>
          {error}
        </Banner>
      ) : null}
      <div className={styles.list}>
        {items.map((item) => (
          <button
            key={`${item.serverId}:${item.prompt.name}`}
            type="button"
            className={styles.itemRow}
            disabled={busy}
            onClick={() => {
              if (item.prompt.arguments.length === 0) {
                void applyPrompt(item, {})
              } else {
                setArgs({})
                setSuggestions({})
                setSelected(item)
              }
            }}
          >
            <span className={styles.itemTop}>
              <span className={styles.itemTitle}>/{item.prompt.name}</span>
              <span className={styles.itemServer}>{item.serverName}</span>
            </span>
            {item.prompt.description ? (
              <span className={styles.itemDesc}>{item.prompt.description}</span>
            ) : null}
          </button>
        ))}
      </div>
    </div>
  )
}

export const createPickerOverlay = (client: McpClientPort) => {
  const PickerOverlay = ({ draft }: { readonly draft: McpDraftBridge }) => {
    const t = mcpMessages.useTranslate()
    const picker = useSyncExternalStore(client.subscribe, client.getPicker, client.getPicker)
    if (!picker) {
      return null
    }
    return (
      <Dialog
        open
        size="md"
        closable
        dismissible
        title={t(picker.kind === 'resource' ? 'mcpPickerResourceTitle' : 'mcpPickerPromptTitle')}
        onClose={client.closePicker}
      >
        {picker.kind === 'resource' ? (
          <ResourcePickerBody client={client} draft={draft} />
        ) : (
          <PromptPickerBody client={client} draft={draft} preselected={picker.preselected} />
        )}
      </Dialog>
    )
  }
  return PickerOverlay
}
