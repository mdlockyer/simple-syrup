import type { SiderMode } from '@deepseek-chat/slice-conversations'
import type { SessionHistoryReplaced } from '@deepseek-chat/spine/facts/session'
import type { KeyValueStore } from '@deepseek-chat/spine/ports'
import type { EventLog } from '@deepseek-chat/spine/runtime'
import { create } from 'zustand'

export const DEFAULT_SIDER_WIDTH = 261
export const MIN_SIDER_WIDTH = 200
export const MAX_SIDER_WIDTH = 420
const MIN_CHAT_MAIN_WIDTH = 360

/** App-shell layout key for the desktop sidebar width (px). */
const SIDER_WIDTH_KEY = 'chat-demo:sider-width'

export const clampStoredSiderWidth = (value: number): number =>
  Number.isFinite(value)
    ? Math.min(Math.max(Math.round(value), MIN_SIDER_WIDTH), MAX_SIDER_WIDTH)
    : DEFAULT_SIDER_WIDTH

export const clampSiderResizeWidth = (
  proposedWidth: number,
  windowWidth: number,
  rightPanelWidth = 0
): number => {
  const reserved = Math.max(0, Math.round(rightPanelWidth)) + MIN_CHAT_MAIN_WIDTH
  const maxWidth = Math.max(
    MIN_SIDER_WIDTH,
    Math.min(MAX_SIDER_WIDTH, Math.floor(windowWidth * 0.45), windowWidth - reserved)
  )
  return Number.isFinite(proposedWidth)
    ? Math.round(Math.min(maxWidth, Math.max(MIN_SIDER_WIDTH, proposedWidth)))
    : DEFAULT_SIDER_WIDTH
}

export type SiderLayoutState = { readonly mode: SiderMode }

/**
 * Single-owner discriminated state for the desktop sidebar lifecycle.
 * Holds hydration phase, visible mode, last observed session count, and pending history-replace
 * marker with zero external closure flags.
 */
export type SiderLayoutMachineState =
  | {
      readonly phase: 'unhydrated'
      readonly mode: 'absent'
      readonly pendingHistoryReplace: boolean
    }
  | {
      readonly phase: 'ready'
      readonly mode: SiderMode
      readonly sessionCount: number
      readonly pendingHistoryReplace: boolean
    }

export type SiderLayoutEvent =
  | { readonly type: 'historyReplaced' }
  | { readonly type: 'sessionsSynced'; readonly ready: boolean; readonly sessionCount: number }
  | { readonly type: 'setCollapsed'; readonly collapsed: boolean }

export type SessionCountSource = {
  readonly getState: () => {
    readonly ready: boolean
    readonly sessions: readonly { readonly archived?: boolean }[]
  }
  readonly subscribe: (listener: () => void) => () => void
}

export const INITIAL_SIDER_LAYOUT: SiderLayoutMachineState = {
  phase: 'unhydrated',
  mode: 'absent',
  pendingHistoryReplace: false,
}

/** Pure state transition covering the entire desktop sidebar lifecycle (`absent` / `collapsed` / `expanded`). */
export const stepSiderLayout = (
  state: SiderLayoutMachineState,
  event: SiderLayoutEvent
): SiderLayoutMachineState => {
  switch (event.type) {
    case 'historyReplaced':
      return state.pendingHistoryReplace ? state : { ...state, pendingHistoryReplace: true }
    case 'sessionsSynced': {
      if (!event.ready) {
        return state
      }
      if (state.phase === 'unhydrated') {
        return {
          phase: 'ready',
          mode: event.sessionCount > 0 ? 'expanded' : 'absent',
          sessionCount: event.sessionCount,
          pendingHistoryReplace: false,
        }
      }
      if (event.sessionCount === state.sessionCount && !state.pendingHistoryReplace) {
        return state
      }
      const nextMode: SiderMode =
        event.sessionCount === 0
          ? 'absent'
          : state.mode === 'absent'
            ? state.pendingHistoryReplace
              ? 'expanded'
              : 'collapsed'
            : state.mode
      return {
        phase: 'ready',
        mode: nextMode,
        sessionCount: event.sessionCount,
        pendingHistoryReplace: false,
      }
    }
    case 'setCollapsed': {
      if (state.mode === 'absent') {
        return state
      }
      const nextMode: SiderMode = event.collapsed ? 'collapsed' : 'expanded'
      return state.mode === nextMode ? state : { ...state, mode: nextMode }
    }
  }
}

export type SiderLayoutStoreState = SiderLayoutMachineState & {
  readonly width: number
  readonly resizing: boolean
}

export const siderModeOf = (state: Pick<SiderLayoutMachineState, 'mode'>): SiderMode => state.mode

/** Factory-scoped desktop sidebar layout controller wired eagerly to `store`, `log`, and `sessions`. */
export const createSiderLayoutController = (
  store: KeyValueStore,
  log: EventLog,
  sessions: SessionCountSource
) => {
  const parsed = Number(store.get(SIDER_WIDTH_KEY))
  const initialWidth = parsed > 0 ? clampStoredSiderWidth(parsed) : DEFAULT_SIDER_WIDTH

  const syncEvent = (): SiderLayoutEvent => {
    const { ready, sessions: list } = sessions.getState()
    return {
      type: 'sessionsSynced',
      ready,
      sessionCount: list.filter((session) => !session.archived).length,
    }
  }

  const useStore = create<SiderLayoutStoreState>(() => ({
    ...stepSiderLayout(INITIAL_SIDER_LAYOUT, syncEvent()),
    width: initialWidth,
    resizing: false,
  }))

  const dispatch = (event: SiderLayoutEvent) => {
    const prev = useStore.getState()
    const next = stepSiderLayout(prev, event)
    if (next !== prev) {
      useStore.setState({ ...next, width: prev.width, resizing: prev.resizing }, true)
    }
  }

  const unsubHistory = log.subscribe<SessionHistoryReplaced>('SessionHistoryReplaced', () => {
    dispatch({ type: 'historyReplaced' })
  })
  const unsubSessions = sessions.subscribe(() => {
    dispatch(syncEvent())
  })

  const setSiderCollapsed = (collapsed: boolean) => {
    dispatch({ type: 'setCollapsed', collapsed })
  }

  const getSiderWidth = (): number => useStore.getState().width

  const setSiderWidth = (width: number) => {
    const clamped = clampStoredSiderWidth(width)
    store.set(SIDER_WIDTH_KEY, String(clamped))
    if (useStore.getState().width !== clamped) {
      useStore.setState({ width: clamped })
    }
  }

  const setSiderResizing = (resizing: boolean) => {
    if (useStore.getState().resizing !== resizing) {
      useStore.setState({ resizing })
    }
  }

  const dispose = () => {
    unsubSessions()
    unsubHistory()
  }

  return {
    useStore,
    getState: (): SiderLayoutState => ({ mode: useStore.getState().mode }),
    getSiderWidth,
    setSiderCollapsed,
    setSiderWidth,
    setSiderResizing,
    dispose,
  }
}

export type SiderLayoutController = ReturnType<typeof createSiderLayoutController>
