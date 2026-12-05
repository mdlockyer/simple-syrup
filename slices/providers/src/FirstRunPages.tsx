import {
  Button,
  IconCheckOutline16,
  IconOpenExternalOutline14,
  PasswordField,
  SegmentedControl,
  Select,
  TextField,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import { useEffect, useId, useRef } from 'react'
import {
  effectiveProvider,
  setupProviderName,
  type FirstRunController,
  type FirstRunState,
  type LocalError,
  type LocalPreset,
  type SetupHost,
  type SetupProviderId,
} from './firstRunFlow.js'
import { ArrowLeftIcon } from './firstRunIcons.js'
import { firstRunMessages, type FirstRunMessageKey } from './firstRunMessages.js'
import type { WireFormat } from './types.js'
import styles from './FirstRun.module.css'

/** The providers worth starting with, with what sets each apart for a first-timer. */
const GET_KEY_ROWS: readonly {
  readonly id: SetupProviderId
  readonly summary: FirstRunMessageKey
}[] = [
  { id: 'openrouter', summary: 'summaryOpenrouter' },
  { id: 'google', summary: 'summaryGoogle' },
  { id: 'anthropic', summary: 'summaryAnthropic' },
  { id: 'openai', summary: 'summaryOpenai' },
  { id: 'deepseek', summary: 'summaryDeepseek' },
]

const WIRE_OPTIONS: readonly { readonly value: WireFormat; readonly label: FirstRunMessageKey }[] =
  [
    { value: 'openai', label: 'wireOpenAI' },
    { value: 'openai-responses', label: 'wireResponses' },
    { value: 'anthropic', label: 'wireAnthropic' },
    { value: 'gemini-interactions', label: 'wireGemini' },
  ]

type PageProps = {
  readonly state: FirstRunState
  readonly controller: FirstRunController
  readonly host: SetupHost
}

const BackButton = ({
  controller,
  disabled,
}: {
  readonly controller: FirstRunController
  readonly disabled: boolean
}) => {
  const t = firstRunMessages.useTranslate()
  return (
    <div className={styles.backRow}>
      <Button
        variant="ghost"
        size="s"
        className={styles.backButton}
        icon={<ArrowLeftIcon />}
        disabled={disabled}
        onClick={controller.back}
      >
        {t('back')}
      </Button>
    </div>
  )
}

const GetKeyPage = ({ state, controller, host }: PageProps) => {
  const t = firstRunMessages.useTranslate()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const busy = state.phase.kind !== 'idle'

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <div className={styles.pageStage}>
      <div className={clsx(styles.pageColumn, styles.pageEnter)}>
        <BackButton controller={controller} disabled={busy} />
        <header className={styles.pageHeader}>
          <h1 ref={headingRef} className={styles.pageTitle} tabIndex={-1}>
            {t('getKeyTitle')}
          </h1>
          <p className={styles.pageDesc}>{t('getKeyDesc')}</p>
        </header>
        <div className={styles.groupedList}>
          {GET_KEY_ROWS.map(({ id, summary }) => (
            <div key={id} className={styles.groupedRow}>
              <div className={styles.rowText}>
                <span className={styles.rowTitle}>{setupProviderName(id)}</span>
                <span className={styles.rowMeta}>{t(summary)}</span>
              </div>
              {id === 'openrouter' && host.signInWithOpenRouter ? (
                <Button
                  variant="secondary"
                  size="s"
                  disabled={busy}
                  trailingIcon={<IconOpenExternalOutline14 />}
                  onClick={controller.signInWithOpenRouter}
                >
                  {t('signIn')}
                </Button>
              ) : (
                <button
                  type="button"
                  className={styles.rowAction}
                  disabled={busy}
                  onClick={() => controller.openKeyPage(id)}
                >
                  <span>{t('getKeyAction')}</span>
                  <IconOpenExternalOutline14 />
                </button>
              )}
            </div>
          ))}
        </div>
        <p className={styles.pageNote}>{t('moreLater')}</p>
      </div>
    </div>
  )
}

const localErrorText = (
  t: ReturnType<typeof firstRunMessages.useTranslate>,
  error: LocalError,
  name: string
): string => {
  switch (error.kind) {
    case 'no-url':
      return t('localNoUrl')
    case 'unreachable':
      return t('localUnreachable', { name })
    case 'rejected':
      return t('localRejected', { name })
    case 'no-models':
      return t('localNoModels', { name })
    case 'failed':
      return t('localFailed', { name, message: error.message })
  }
}

const LocalPage = ({ state, controller }: PageProps) => {
  const t = firstRunMessages.useTranslate()
  const local = state.local
  const custom = local.preset === 'custom'
  const nameRef = useRef<HTMLInputElement>(null)
  const urlRef = useRef<HTMLInputElement>(null)
  const formatLabelId = useId()
  const phase = state.phase
  const here =
    phase.kind !== 'idle' && phase.activity.kind === 'server' && phase.activity.from === 'page'
  const busy = phase.kind === 'busy'
  const locked = phase.kind !== 'idle'
  const displayName = custom
    ? local.name.trim() || t('localDefaultName')
    : local.preset === 'ollama'
      ? 'Ollama'
      : 'LM Studio'

  useEffect(() => {
    ;(controller.getState().local.preset === 'custom' ? nameRef : urlRef).current?.focus({
      preventScroll: true,
    })
  }, [controller])

  return (
    <div className={styles.pageStage}>
      <div className={clsx(styles.pageColumn, styles.pageEnter)}>
        <BackButton controller={controller} disabled={locked} />
        <header className={styles.pageHeader}>
          <h1 className={styles.pageTitle}>{t('localTitle')}</h1>
          <p className={styles.pageDesc}>{t('localDesc')}</p>
        </header>
        <form
          className={styles.pageForm}
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            controller.submitLocal(t('localDefaultName'))
          }}
        >
          <SegmentedControl<LocalPreset>
            ariaLabel={t('serverType')}
            size="md"
            value={local.preset}
            options={[
              { value: 'ollama', label: 'Ollama', disabled: locked },
              { value: 'lmstudio', label: 'LM Studio', disabled: locked },
              { value: 'custom', label: t('presetCustom'), disabled: locked },
            ]}
            onChange={(preset) => controller.setLocal({ preset })}
          />
          {custom ? (
            <TextField
              ref={nameRef}
              label={t('serverName')}
              placeholder={t('serverNamePlaceholder')}
              value={local.name}
              readOnly={locked}
              autoComplete="off"
              enterKeyHint="next"
              onChange={(event) => controller.setLocal({ name: event.target.value })}
            />
          ) : null}
          <TextField
            ref={urlRef}
            label={t('baseUrl')}
            type="url"
            monospace
            placeholder="https://gateway.example.com/v1"
            value={local.url}
            readOnly={locked}
            error={local.error ? localErrorText(t, local.error, displayName) : null}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint={custom ? 'next' : 'done'}
            onChange={(event) => controller.setLocal({ url: event.target.value })}
          />
          {custom ? (
            <>
              <PasswordField
                label={t('apiKeyOptional')}
                monospace={local.key.length > 0}
                value={local.key}
                readOnly={locked}
                revealed={local.revealKey}
                onRevealedChange={(revealKey) => controller.setLocal({ revealKey })}
                autoCorrect="off"
                autoCapitalize="none"
                enterKeyHint="done"
                onChange={(event) => controller.setLocal({ key: event.target.value })}
              />
              <div className={styles.selectField}>
                <span id={formatLabelId} className={styles.selectLabel}>
                  {t('apiFormat')}
                </span>
                <Select<WireFormat>
                  ariaLabel={t('apiFormat')}
                  value={local.wire}
                  disabled={locked}
                  options={WIRE_OPTIONS.map((option) => ({
                    value: option.value,
                    label: t(option.label),
                  }))}
                  onChange={(wire) => controller.setLocal({ wire })}
                />
              </div>
            </>
          ) : null}
          <div className={styles.submitStack}>
            <Button
              type="submit"
              size="l"
              block
              loading={here && busy}
              icon={here && !busy ? <IconCheckOutline16 /> : undefined}
              aria-disabled={locked || undefined}
            >
              {here && !busy ? t('connectedTo', { name: displayName }) : t('connect')}
            </Button>
            {here && busy ? (
              <div className={styles.cancelRow} role="status">
                <span>{t('connectingTo', { name: displayName })}</span>
                <button type="button" className={styles.inlineLink} onClick={controller.cancel}>
                  {t('cancel')}
                </button>
              </div>
            ) : null}
          </div>
        </form>
      </div>
    </div>
  )
}

const BaseUrlPage = ({ state, controller }: PageProps) => {
  const t = firstRunMessages.useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const providerId = effectiveProvider(state)
  const provider = providerId ? setupProviderName(providerId) : ''

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <div className={styles.pageStage}>
      <div className={clsx(styles.pageColumn, styles.pageEnter)}>
        <BackButton controller={controller} disabled={state.phase.kind !== 'idle'} />
        <header className={styles.pageHeader}>
          <h1 className={styles.pageTitle}>{t('baseUrlTitle', { provider })}</h1>
          <p className={styles.pageDesc}>{t('baseUrlDesc')}</p>
        </header>
        <form
          className={styles.pageForm}
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            controller.submitBaseUrl()
          }}
        >
          <TextField
            ref={inputRef}
            label={t('baseUrl')}
            hint={t('baseUrlHint', { provider })}
            type="url"
            monospace
            placeholder="https://proxy.example.com/v1"
            value={state.baseUrlDraft}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="done"
            onChange={(event) => controller.setBaseUrlDraft(event.target.value)}
          />
          <div className={styles.submitStack}>
            <Button type="submit" size="l" block>
              {t('saveAndRetry')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}

/** The pages "Other ways to connect" and the key errors lead to. */
export const FirstRunPages = (props: PageProps) => {
  switch (props.state.view) {
    case 'get-key':
      return <GetKeyPage {...props} />
    case 'local':
      return <LocalPage {...props} />
    case 'base-url':
      return <BaseUrlPage {...props} />
    case 'main':
      return null
  }
}
