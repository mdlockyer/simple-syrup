import type { ActivityStepDetailProps } from '@deepseek-chat/lib-tools'
import { Banner, IconChevronDownOutline14, IconChevronRightOutline14 } from '@deepseek-chat/lib-ui'
import { useState } from 'react'
import { activityInspectorMessages } from './messages.js'
import styles from './ActivityPanel.module.css'

type InputField = { readonly key: string; readonly value: string }

const extractInputFields = (input: unknown, inputJson: string | undefined): InputField[] => {
  let obj: unknown = input
  if ((!obj || typeof obj !== 'object') && inputJson) {
    try {
      obj = JSON.parse(inputJson)
    } catch {
      return []
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return []
  }
  const fields: InputField[] = []
  for (const [key, raw] of Object.entries(obj)) {
    if (key === 'summary' || raw === undefined || raw === null) {
      continue
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed) {
        fields.push({ key, value: trimmed.length > 140 ? `${trimmed.slice(0, 139)}…` : trimmed })
      }
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      fields.push({ key, value: String(raw) })
    }
    if (fields.length >= 6) {
      break
    }
  }
  return fields
}

/**
 * Fallback expanded detail body used whenever a tool step has no registered `ToolStepPresenter`
 * (for example, historical turns loaded when an optional tool slice is unmounted).
 */
export const GenericStepDetail = ({ entry, openVisual }: ActivityStepDetailProps) => {
  const t = activityInspectorMessages.useTranslate()
  const [rawOpen, setRawOpen] = useState(false)
  const { call, result } = entry
  const failed = Boolean(result && result.status !== 'ok' && result.status !== 'running')
  const inputText = call.inputJson ?? (call.input ? JSON.stringify(call.input, null, 2) : '')
  const inputFields = extractInputFields(call.input, call.inputJson)
  const images = result?.previewImages?.length ? result.previewImages : (result?.images ?? [])
  const hasRaw = Boolean(inputText || (!failed && result?.content))

  return (
    <div className={styles.genericBody}>
      {failed && result?.content ? (
        <Banner tone="error" compact role="note">
          <pre className={styles.errorBoxPre}>{result.content}</pre>
        </Banner>
      ) : null}
      {inputFields.length > 0 ? (
        <dl className={styles.genericKvList}>
          {inputFields.map((field) => (
            <div key={field.key} className={styles.genericKvRow}>
              <dt className={styles.genericKvKey}>{field.key}</dt>
              <dd className={styles.genericKvValue}>{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {images.map((src, idx) =>
        openVisual ? (
          <button
            key={idx}
            type="button"
            className={styles.detailImageButton}
            aria-label={t('inspectVisualLabel', { label: call.name })}
            onClick={() => openVisual({ src, alt: call.name, caption: call.name })}
          >
            <img src={src} alt={call.name} className={styles.genericImage} />
          </button>
        ) : (
          <img key={idx} src={src} alt={call.name} className={styles.genericImage} />
        )
      )}
      {hasRaw ? (
        <div className={styles.rawBlock}>
          <button
            type="button"
            className={styles.rawToggle}
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((v) => !v)}
          >
            <span className={styles.rowChevron} aria-hidden="true">
              {rawOpen ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
            </span>
            <span>{t('rawDetails')}</span>
            <span className={styles.genericName}>{call.name}</span>
          </button>
          {rawOpen ? (
            <div className={styles.rawContent}>
              {inputText ? (
                <div className={styles.genericSection}>
                  <div className={styles.genericSectionLabel}>{t('genericInput')}</div>
                  <pre className={styles.genericPre}>{inputText}</pre>
                </div>
              ) : null}
              {!failed && result?.content ? (
                <div className={styles.genericSection}>
                  <div className={styles.genericSectionLabel}>{t('genericOutput')}</div>
                  <pre className={styles.genericPre}>{result.content}</pre>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
