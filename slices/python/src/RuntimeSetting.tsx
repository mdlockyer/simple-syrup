import { Button, SettingRow, Switch } from '@simple-syrup/lib-ui'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { NativeRuntimeStatus } from './kernel.js'
import { pythonMessages } from './messages.js'
import styles from './RuntimeSetting.module.css'

type MessageKey = Parameters<typeof pythonMessages.translate>[1]

/** Kept as a key so the status re-translates when the language changes. */
type Status = { key: MessageKey; params?: Record<string, string>; error?: boolean } | null

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type ManagedRuntime = {
  status(): Promise<NativeRuntimeStatus>
  reset(): Promise<void>
}

/** 桌面端托管 Python 运行环境状态查看与重置 */
export const createRuntimeSetting = (managed: ManagedRuntime) => {
  const RuntimeSetting = () => {
    const t = pythonMessages.useTranslate()
    const [runtime, setRuntime] = useState<NativeRuntimeStatus | null>(null)
    const [loading, setLoading] = useState(true)
    const [resetting, setResetting] = useState(false)
    const [status, setStatus] = useState<Status>(null)

    useEffect(() => {
      let active = true
      void managed
        .status()
        .then((info) => {
          if (active) {
            setRuntime(info)
          }
        })
        .catch((error: unknown) => {
          if (active) {
            setStatus({
              key: 'settingsPythonRuntimeLoadFailed',
              params: { message: messageOf(error) },
              error: true,
            })
          }
        })
        .finally(() => {
          if (active) {
            setLoading(false)
          }
        })
      return () => {
        active = false
      }
    }, [])

    const onReset = async () => {
      setResetting(true)
      setStatus(null)
      try {
        await managed.reset()
        setRuntime(await managed.status())
        setStatus({ key: 'settingsPythonRuntimeResetDone' })
      } catch (error) {
        setStatus({
          key: 'settingsPythonRuntimeResetFailed',
          params: { message: messageOf(error) },
          error: true,
        })
      } finally {
        setResetting(false)
      }
    }

    const displayVersion = runtime?.version.split('+')[0] ?? ''
    const description = loading
      ? t('settingsPythonRuntimeChecking')
      : runtime?.ready
        ? t('settingsPythonRuntimeReady', {
            version: displayVersion,
            packages: runtime.packages.join(', '),
          })
        : runtime
          ? t('settingsPythonRuntimeNotInstalled', { version: displayVersion })
          : undefined

    return (
      <SettingRow
        label={t('settingsPythonRuntime')}
        description={description}
        status={
          status ? { text: t(status.key, status.params), error: status.error ?? false } : null
        }
        action={
          <Button
            variant="outlined"
            size="s"
            shape="rounded"
            loading={resetting}
            disabled={loading || resetting || !runtime?.ready}
            onClick={() => void onReset()}
          >
            {t(resetting ? 'settingsPythonRuntimeResetting' : 'settingsPythonRuntimeReset')}
          </Button>
        }
      />
    )
  }
  return RuntimeSetting
}

export type PythonToolSettingPort = {
  readonly isEnabled: () => boolean
  readonly setEnabled: (next: boolean) => void
  readonly subscribe: (listener: () => void) => () => void
  readonly getHostWorkingDir: () => string
  readonly setHostWorkingDir: (dir: string) => void
  readonly getRememberLastDir: () => boolean
  readonly setRememberLastDir: (next: boolean) => void
  readonly pickHostWorkingDir?: () => Promise<string | null>
  readonly managed: ManagedRuntime
}

/** Combined Tools-tab row for Python: master switch + progressive disclosure of host folder & runtime. */
export const createToolSetting = (port: PythonToolSettingPort) => {
  const RuntimeSetting = createRuntimeSetting(port.managed)

  const ToolSetting = () => {
    const t = pythonMessages.useTranslate()
    const enabled = useSyncExternalStore(port.subscribe, port.isEnabled, port.isEnabled)
    const hostDir = useSyncExternalStore(
      port.subscribe,
      port.getHostWorkingDir,
      port.getHostWorkingDir
    )
    const rememberLastDir = useSyncExternalStore(
      port.subscribe,
      port.getRememberLastDir,
      port.getRememberLastDir
    )
    const [picking, setPicking] = useState(false)

    const onPickFolder = async () => {
      if (!port.pickHostWorkingDir) {
        return
      }
      setPicking(true)
      try {
        const picked = await port.pickHostWorkingDir()
        if (picked) {
          port.setHostWorkingDir(picked)
        }
      } finally {
        setPicking(false)
      }
    }

    return (
      <>
        <SettingRow
          label={t('settingsPythonToolLabel')}
          description={t('settingsPythonToolDescription')}
          action={
            <Switch
              checked={enabled}
              aria-label={t('settingsPythonToolLabel')}
              onChange={port.setEnabled}
            />
          }
        />
        {enabled ? (
          <>
            {port.pickHostWorkingDir ? (
              <>
                <SettingRow
                  label={t('settingsPythonHostDirLabel')}
                  description={hostDir || t('settingsPythonHostDirDefault')}
                  action={
                    <div className={styles.hostDirActions}>
                      {hostDir ? (
                        <Button
                          variant="outlined"
                          size="s"
                          shape="rounded"
                          disabled={picking}
                          onClick={() => port.setHostWorkingDir('')}
                        >
                          {t('settingsPythonHostDirReset')}
                        </Button>
                      ) : null}
                      <Button
                        variant="outlined"
                        size="s"
                        shape="rounded"
                        loading={picking}
                        disabled={picking}
                        onClick={() => void onPickFolder()}
                      >
                        {t('settingsPythonHostDirChoose')}
                      </Button>
                    </div>
                  }
                />
                <SettingRow
                  label={t('settingsPythonRememberLastDirLabel')}
                  description={t('settingsPythonRememberLastDirDescription')}
                  action={
                    <Switch
                      checked={rememberLastDir}
                      aria-label={t('settingsPythonRememberLastDirLabel')}
                      onChange={port.setRememberLastDir}
                    />
                  }
                />
              </>
            ) : null}
            <RuntimeSetting />
          </>
        ) : null}
      </>
    )
  }

  return ToolSetting
}
