import {
  DEFAULT_REASONING_EFFORT,
  resolveReasoningLevel,
  type ModelSpec,
} from '@deepseek-chat/lib-agent'
import { DetentSlider, SettingRow } from '@deepseek-chat/lib-ui'
import type { KeyValueStore } from '@deepseek-chat/spine/ports'
import { useEffect, useState } from 'react'
import { useTranslate } from '../../../../kernel/index.js'

export const REASONING_EFFORT_KEY = 'chat-demo:reasoning-effort'
const LEGACY_THINKING_KEY = 'chat-demo:thinking'

export const readReasoningEffort = (store: KeyValueStore): number => {
  const raw = store.get(REASONING_EFFORT_KEY)
  if (raw !== null) {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed
    }
  }
  const legacy = store.get(LEGACY_THINKING_KEY)
  if (legacy === 'false') {
    return 0
  }
  return DEFAULT_REASONING_EFFORT
}

export type ReasoningEffortSettingPort = {
  readonly getEffort: () => number
  readonly setEffort: (effort: number) => void
  readonly subscribe: (listener: () => void) => () => void
  readonly getModelSpec: () => ModelSpec
  readonly subscribeModelChange?: (listener: () => void) => () => void
}

/**
 * Settings → General row rendering a numeric detented slider (`0..N` or `1..N`) matched to the
 * active model's discrete reasoning levels. Renders nothing for non-reasoning models.
 */
export const createReasoningEffortSetting = (port: ReasoningEffortSettingPort) => {
  const ReasoningEffortSetting = () => {
    const t = useTranslate()
    const [, setVersion] = useState(0)

    useEffect(() => {
      const bump = () => setVersion((v) => v + 1)
      const unsubEffort = port.subscribe(bump)
      const unsubModel = port.subscribeModelChange?.(bump)
      return () => {
        unsubEffort()
        unsubModel?.()
      }
    }, [])

    const resolved = resolveReasoningLevel(port.getModelSpec(), port.getEffort())
    if (!resolved) {
      return null
    }

    return (
      <SettingRow
        label={t('reasoningEffortLabel')}
        description={t('reasoningEffortDescription')}
        action={
          <DetentSlider
            min={resolved.min}
            max={resolved.max}
            value={resolved.value}
            onChange={(next) => port.setEffort(next)}
            ariaLabel={t('reasoningEffortLabel')}
          />
        }
      />
    )
  }

  return ReasoningEffortSetting
}
