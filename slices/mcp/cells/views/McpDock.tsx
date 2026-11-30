import {
  Banner,
  Button,
  IconOpenExternalOutline14,
  Select,
  Switch,
  TextField,
} from '@deepseek-chat/lib-ui'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  mcpMessages,
  parseElicitationSchema,
  validateElicitationValues,
  type McpClientPort,
  type McpPendingDock,
} from '../../kernel/index.js'
import styles from './McpDock.module.css'

const ApprovalDockCard = ({
  dock,
  onStopReply,
}: {
  dock: Extract<McpPendingDock, { kind: 'approval' }>
  onStopReply: () => void
}) => {
  const t = mcpMessages.useTranslate()
  const hasArgs = Object.keys(dock.arguments).length > 0

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        dock.resolve('deny')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dock])

  return (
    <div className={styles.card} role="region" aria-label={t('mcpDockApprovalBadge')}>
      <div className={styles.header}>
        <span className={styles.badge}>{t('mcpDockApprovalBadge')}</span>
        <button type="button" className={styles.stopLink} onClick={onStopReply}>
          {t('mcpDockStop')}
        </button>
      </div>
      <p className={styles.headline}>
        {t('mcpDockApprovalQuestion', { server: dock.serverName, tool: dock.toolTitle })}
      </p>
      {dock.destructive ? (
        <Banner tone="warning" compact className={styles.banner}>
          {t('mcpDockDestructiveWarning')}
        </Banner>
      ) : null}
      {hasArgs ? (
        <pre className={styles.argsPreview}>{JSON.stringify(dock.arguments, null, 2)}</pre>
      ) : null}
      <div className={styles.actions}>
        <Button
          variant={dock.destructive ? 'danger' : 'primary'}
          size="s"
          onClick={() => dock.resolve('allow-once')}
        >
          {t('mcpDockAllowOnce')}
        </Button>
        {!dock.destructive ? (
          <Button variant="outlined" size="s" onClick={() => dock.resolve('allow-session')}>
            {t('mcpDockAllowChat')}
          </Button>
        ) : null}
        <Button variant="outlined" size="s" onClick={() => dock.resolve('deny')}>
          {t('mcpDockDeny')}
        </Button>
      </div>
    </div>
  )
}

const ElicitationFormCard = ({
  dock,
  onStopReply,
}: {
  dock: Extract<McpPendingDock, { kind: 'elicitation_form' }>
  onStopReply: () => void
}) => {
  const t = mcpMessages.useTranslate()
  const fields = useMemo(() => parseElicitationSchema(dock.requestedSchema), [dock.requestedSchema])
  const hasSuspiciousSecret = fields.some((f) => f.suspiciousSecret)
  const optionalCount = fields.filter((f) => !f.required).length
  const markOptional = optionalCount > 0 && optionalCount <= fields.length / 2

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {}
    for (const f of fields) {
      if (f.defaultValue !== undefined) {
        init[f.name] = f.defaultValue
      } else if (f.type === 'boolean') {
        init[f.name] = false
      } else if (f.type === 'array') {
        init[f.name] = []
      } else {
        init[f.name] = ''
      }
    }
    return init
  })
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})

  const handleSubmit = () => {
    const result = validateElicitationValues(fields, values)
    if (!result.ok) {
      setErrors(result.errors)
      return
    }
    setErrors({})
    dock.resolve({ action: 'accept', content: result.content })
  }

  return (
    <div className={styles.card} role="region" aria-label={t('mcpDockFormBadge')}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.badge}>{t('mcpDockFormBadge')}</span>
          <span className={styles.serverTag}>{dock.serverName}</span>
        </div>
        <button type="button" className={styles.stopLink} onClick={onStopReply}>
          {t('mcpDockStop')}
        </button>
      </div>
      <p className={styles.headline}>{dock.message}</p>
      {hasSuspiciousSecret ? (
        <Banner tone="warning" compact className={styles.banner}>
          {t('mcpDockFormSecretWarning')}
        </Banner>
      ) : null}
      <form
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          handleSubmit()
        }}
      >
        {fields.map((field) => {
          const labelText =
            !field.required && markOptional
              ? `${field.title} ${t('mcpOptionalSuffix')}`
              : field.title
          const fieldError = errors[field.name] ?? null

          if (field.type === 'boolean') {
            return (
              <div key={field.name} className={styles.fieldGroup}>
                <Switch
                  block
                  label={labelText}
                  checked={values[field.name] === true}
                  onChange={(checked) => {
                    setValues((prev) => ({ ...prev, [field.name]: checked }))
                    setErrors((prev) =>
                      Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field.name))
                    )
                  }}
                />
                {field.description ? <div className={styles.hint}>{field.description}</div> : null}
                {fieldError ? (
                  <div className={styles.errorText} role="alert">
                    {fieldError}
                  </div>
                ) : null}
              </div>
            )
          }

          if (field.type === 'array' && field.enumOptions?.length) {
            const selected = Array.isArray(values[field.name])
              ? (values[field.name] as string[])
              : []
            return (
              <fieldset key={field.name} className={styles.fieldset}>
                <legend className={styles.label}>{labelText}</legend>
                {field.description ? <div className={styles.hint}>{field.description}</div> : null}
                <div className={styles.choiceList}>
                  {field.enumOptions.map((opt) => {
                    const checked = selected.includes(opt.value)
                    return (
                      <label key={opt.value} className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const nextList = checked
                              ? selected.filter((v) => v !== opt.value)
                              : [...selected, opt.value]
                            setValues((prev) => ({ ...prev, [field.name]: nextList }))
                          }}
                        />
                        <span>{opt.label}</span>
                      </label>
                    )
                  })}
                </div>
                {fieldError ? (
                  <div className={styles.errorText} role="alert">
                    {fieldError}
                  </div>
                ) : null}
              </fieldset>
            )
          }

          if (field.enumOptions?.length) {
            return (
              <div key={field.name} className={styles.fieldGroup}>
                <label className={styles.label}>{labelText}</label>
                {field.description ? <div className={styles.hint}>{field.description}</div> : null}
                <Select
                  value={
                    typeof values[field.name] === 'string' ? (values[field.name] as string) : ''
                  }
                  options={field.enumOptions.map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                  }))}
                  onChange={(val) => setValues((prev) => ({ ...prev, [field.name]: val }))}
                />
                {fieldError ? (
                  <div className={styles.errorText} role="alert">
                    {fieldError}
                  </div>
                ) : null}
              </div>
            )
          }

          const inputType =
            field.type === 'number' || field.type === 'integer'
              ? 'number'
              : field.format === 'email'
                ? 'email'
                : field.format === 'uri'
                  ? 'url'
                  : field.format === 'date'
                    ? 'date'
                    : 'text'

          return (
            <div key={field.name} className={styles.fieldGroup}>
              <label className={styles.label} htmlFor={`mcp-elicit-${field.name}`}>
                {labelText}
              </label>
              {field.description ? <div className={styles.hint}>{field.description}</div> : null}
              <TextField
                id={`mcp-elicit-${field.name}`}
                type={inputType}
                value={
                  typeof values[field.name] === 'string' || typeof values[field.name] === 'number'
                    ? String(values[field.name])
                    : ''
                }
                error={fieldError}
                onChange={(event) => {
                  const val = event.target.value
                  setValues((prev) => ({ ...prev, [field.name]: val }))
                  if (fieldError) {
                    setErrors((prev) =>
                      Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field.name))
                    )
                  }
                }}
              />
            </div>
          )
        })}
        <div className={styles.actions}>
          <Button variant="primary" size="s" type="submit">
            {t('mcpDockFormSubmit')}
          </Button>
          <Button variant="outlined" size="s" onClick={() => dock.resolve({ action: 'decline' })}>
            {t('mcpDockFormDecline')}
          </Button>
        </div>
      </form>
    </div>
  )
}

const ElicitationUrlCard = ({
  dock,
  client,
  onStopReply,
}: {
  dock: Extract<McpPendingDock, { kind: 'elicitation_url' }>
  client: McpClientPort
  onStopReply: () => void
}) => {
  const t = mcpMessages.useTranslate()
  const [opened, setOpened] = useState(false)
  const hostLabel = useMemo(() => {
    try {
      return new URL(dock.url).host
    } catch {
      return dock.url
    }
  }, [dock.url])

  return (
    <div className={styles.card} role="region" aria-label={t('mcpDockUrlBadge')}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.badge}>{t('mcpDockUrlBadge')}</span>
          <span className={styles.serverTag}>{dock.serverName}</span>
        </div>
        <button type="button" className={styles.stopLink} onClick={onStopReply}>
          {t('mcpDockStop')}
        </button>
      </div>
      <p className={styles.headline}>{dock.message}</p>
      <div className={styles.urlBox}>
        <span className={styles.urlHostLabel}>{t('mcpDockUrlHostLabel')}</span>
        <code className={styles.urlHost}>{hostLabel}</code>
      </div>
      <div className={styles.actions}>
        <Button
          variant={opened ? 'outlined' : 'primary'}
          size="s"
          icon={<IconOpenExternalOutline14 />}
          onClick={() => {
            setOpened(true)
            void client.openExternal(dock.url)
          }}
        >
          {t('mcpDockUrlOpen')}
        </Button>
        <Button
          variant={opened ? 'primary' : 'outlined'}
          size="s"
          onClick={() => dock.resolve({ action: 'accept' })}
        >
          {t('mcpDockUrlDone')}
        </Button>
        <Button variant="outlined" size="s" onClick={() => dock.resolve({ action: 'decline' })}>
          {t('mcpDockFormDecline')}
        </Button>
      </div>
    </div>
  )
}

export const createMcpDock = (client: McpClientPort) => {
  const useHasPendingDock = (sessionId: string) =>
    useSyncExternalStore(
      client.subscribe,
      () => Boolean(client.getPendingDock(sessionId)),
      () => Boolean(client.getPendingDock(sessionId))
    )

  const ComposerDock = ({
    sessionId,
    onStopReply,
  }: {
    readonly sessionId: string
    readonly onStopReply: () => void
  }) => {
    const dock = useSyncExternalStore(
      client.subscribe,
      () => client.getPendingDock(sessionId),
      () => client.getPendingDock(sessionId)
    )
    if (!dock) {
      return null
    }
    if (dock.kind === 'approval') {
      return <ApprovalDockCard key={dock.id} dock={dock} onStopReply={onStopReply} />
    }
    if (dock.kind === 'elicitation_form') {
      return <ElicitationFormCard key={dock.id} dock={dock} onStopReply={onStopReply} />
    }
    return (
      <ElicitationUrlCard key={dock.id} dock={dock} client={client} onStopReply={onStopReply} />
    )
  }

  return { ComposerDock, useHasPendingDock }
}
