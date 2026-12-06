import {
  DetentSlider,
  IconButton,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  MenuRow,
  MorphMenu,
  Switch,
  handleMenuRowKey,
} from '@simple-syrup/lib-ui'
import clsx from 'clsx'
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { describeReasoning, formatTokenCount, useTranslate } from '../../../../kernel/index.js'
import { useConversations } from '../../context.js'
import type { ComposerToolSwitch } from './ComposerMenu.js'
import styles from './RunMenu.module.css'

type Page = 'main' | 'model'

const PAGE_DEPTH: Record<Page, number> = { main: 0, model: 1 }

const noSubscribe = () => () => {}

/** Re-renders when the model chooser reports a change to the active model or the choice. */
const useModelSnapshot = () => {
  const { provider, deps } = useConversations()
  const chooser = deps.ui.composerModelChooser
  const snapshot = () => {
    const spec = provider.modelSpec(provider.defaultModel)
    return `${chooser?.isAvailable() ? 1 : 0}\n${provider.label}\n${spec.id}\n${spec.label}`
  }
  useSyncExternalStore(chooser?.subscribe ?? noSubscribe, snapshot, snapshot)
  return {
    spec: provider.modelSpec(provider.defaultModel),
    providerLabel: provider.label,
    chooser: chooser && chooser.isAvailable() ? chooser : null,
  }
}

/**
 * Pill under the composer's right edge and the menu it grows into: what will run the next turn.
 *
 * The pill shows only the model's name; everything else lives in the menu, which holds the model
 * (a row that opens the model page when the model can be changed), the numeric reasoning effort
 * slider with its value in the section header, and the tool switches.
 */
export const RunMenu = ({
  tools,
  disabled = false,
}: {
  tools: ComposerToolSwitch[]
  disabled?: boolean
}) => {
  const t = useTranslate()
  const { deps, useReasoningEffort, setReasoningEffort } = useConversations()
  const { spec, providerLabel, chooser } = useModelSnapshot()
  const effort = useReasoningEffort((state) => state.effort)
  const reasoning = describeReasoning(spec, effort)
  const pillBadge = tools.find((tool) => tool.pillBadge)?.pillBadge ?? null

  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>('main')
  const anchorRef = useRef<HTMLButtonElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const modelRowRef = useRef<HTMLButtonElement>(null)

  // A page change moves focus to where the new page starts: the filter or the current model
  // going in, the model row coming back.
  const pageRef = useRef(page)
  useEffect(() => {
    if (pageRef.current === page) {
      return
    }
    pageRef.current = page
    if (page === 'main') {
      modelRowRef.current?.focus({ preventScroll: true })
      return
    }
    const content = contentRef.current
    const target =
      content?.querySelector<HTMLElement>('input') ??
      content?.querySelector<HTMLElement>('button[data-menu-row][aria-current="true"]') ??
      content?.querySelector<HTMLElement>('button[data-menu-row]')
    target?.focus({ preventScroll: true })
  }, [page])

  const modelDetail = t('modelRowDetail', {
    provider: providerLabel,
    context: formatTokenCount(spec.contextWindow),
  })

  const mainPage = (
    <>
      <div className={styles.sectionLabel}>{t('modelSectionLabel')}</div>
      {chooser ? (
        <MenuRow
          ref={modelRowRef}
          label={spec.label}
          description={modelDetail}
          trailing={<IconChevronRightOutline14 />}
          aria-label={t('modelRowChange', { model: spec.label })}
          onClick={() => setPage('model')}
        />
      ) : (
        <div className={styles.modelStatic}>
          <span className={styles.modelName}>{spec.label}</span>
          <span className={styles.modelDetail}>{modelDetail}</span>
        </div>
      )}
      {reasoning ? (
        <>
          <div className={styles.separator} role="separator" />
          <div className={styles.reasoning}>
            <span className={styles.reasoningTitle}>{t('reasoningEffortLabel')}</span>
            <DetentSlider
              fill
              trackMin={0}
              min={reasoning.min}
              max={reasoning.max}
              value={reasoning.value}
              readout={false}
              ariaLabel={t('reasoningEffortLabel')}
              onChange={setReasoningEffort}
            />
          </div>
        </>
      ) : null}
      {tools.length > 0 ? (
        <>
          <div className={styles.separator} role="separator" />
          {tools.map((tool) => (
            <Fragment key={tool.key}>
              <Switch
                block
                data-menu-row=""
                icon={tool.icon}
                label={tool.label}
                checked={tool.checked}
                onChange={tool.onToggle}
              />
              {tool.description ? <p className={styles.switchNote}>{tool.description}</p> : null}
            </Fragment>
          ))}
        </>
      ) : null}
      <div className={styles.separator} role="separator" />
      <MenuRow
        label={t('runMenuManageTools')}
        trailing={<IconChevronRightOutline14 />}
        onClick={() => {
          setOpen(false)
          deps.ui.openSettings('tools')
        }}
      />
    </>
  )

  const modelPage = chooser ? (
    <>
      <div className={styles.pageHeader}>
        <IconButton
          size="sm"
          icon={<IconChevronLeftOutline14 />}
          aria-label={t('modelPageBack')}
          onClick={() => setPage('main')}
        />
        <span className={styles.pageTitle}>{t('modelPageTitle')}</span>
      </div>
      <chooser.List onPicked={() => setPage('main')} />
    </>
  ) : null

  const shownPage: Page = page === 'model' && modelPage ? 'model' : 'main'

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx(styles.pill, open && styles.pillOpen)}
        aria-label={
          pillBadge
            ? t('runMenuTriggerWithBadge', { model: spec.label, badge: pillBadge })
            : t('runMenuTrigger', { model: spec.label })
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (!open) {
            setPage('main')
          }
          setOpen(!open)
        }}
      >
        <span className={styles.model}>{spec.label}</span>
        {pillBadge ? <span className={styles.pillBadge}>{pillBadge}</span> : null}
      </button>
      <MorphMenu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        side="top"
        align="end"
        measureKey={`${tools.length}:${tools.map((tool) => (tool.description ? '1' : '0')).join('')}:${reasoning ? 1 : 0}`}
        page={{ key: shownPage, depth: PAGE_DEPTH[shownPage] }}
        autoFocusSurface
        role="dialog"
        ariaLabel={t('runMenuLabel')}
        className={styles.menu}
        contentRef={contentRef}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && shownPage === 'model') {
            // Back out of the model page first; the next Escape closes the menu.
            event.preventDefault()
            event.stopPropagation()
            setPage('main')
            return
          }
          if (handleMenuRowKey(contentRef.current, event)) {
            event.preventDefault()
          }
        }}
      >
        {shownPage === 'model' ? modelPage : mainPage}
      </MorphMenu>
    </>
  )
}
