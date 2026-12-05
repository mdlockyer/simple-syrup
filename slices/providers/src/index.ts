import { useSyncExternalStore, type ComponentType } from 'react'
import { createFirstRunView, type FirstRunProps } from './FirstRun.js'
import { createFirstRunController, type DeepSeekKeyPort, type SetupHost } from './firstRunFlow.js'
import { createModelListView } from './ModelList.js'
import { createProvidersSettingsView } from './ProvidersSettings.js'
import {
  createProvidersController,
  type ProvidersController,
  type ProvidersControllerDeps,
} from './providers.js'
import type { ProvidersState } from './types.js'

export { createProvidersSettingsView, type ProvidersSettingsPort } from './ProvidersSettings.js'
export type { DeepSeekKeyPort, SetupHost } from './firstRunFlow.js'
export type { FirstRunProps } from './FirstRun.js'
export type {
  CatalogModel,
  CatalogModelCost,
  CatalogProvider,
  CatalogSnapshot,
  ConfiguredProvider,
  CustomEndpointConfig,
  EnabledModelOption,
  KeyDetectionResult,
  ProbeAndSaveCustomEndpointParams,
  ProbeAndSaveCustomEndpointResult,
  ProviderSecretStore,
  ProviderVerifyResult,
  ProvidersState,
  WireFormat,
} from './types.js'

export type ProvidersSliceDeps = ProvidersControllerDeps & {
  /** DeepSeek's key check and save (the account slice), so first run can connect it too. */
  readonly deepSeek?: DeepSeekKeyPort | null
  /** Host abilities first run can offer: OpenRouter sign-in, keys from the environment. */
  readonly setupHost?: SetupHost
}

export type ProvidersSlice = ProvidersController & {
  readonly useState: () => ProvidersState
  readonly ProvidersSettings: ComponentType
  /** Whether the composer can offer a choice of model: BYOK on and at least two models. */
  readonly hasModelChoice: () => boolean
  /** The composer run menu's model page list; calls `onPicked` after a pick. */
  readonly ModelList: ComponentType<{ readonly onPicked: () => void }>
  /**
   * First run: shows the setup screen in place of a new chat until a model is set up, and the
   * children (the chat) otherwise.
   */
  readonly FirstRun: ComponentType<FirstRunProps>
}

export const createProvidersSlice = (deps: ProvidersSliceDeps): ProvidersSlice => {
  const controller = createProvidersController(deps)
  const setupHost: SetupHost = deps.setupHost ?? {}
  const firstRun = createFirstRunController({
    providers: controller,
    deepSeek: deps.deepSeek ?? null,
    host: setupHost,
  })
  const FirstRun = createFirstRunView(firstRun, setupHost)
  const ProvidersSettings = createProvidersSettingsView(controller)
  const { hasModelChoice, ModelList } = createModelListView(
    controller,
    deps.isDeepSeekConfigured ?? (() => true)
  )

  return {
    getState: controller.getState,
    subscribe: controller.subscribe,
    hydrate: controller.hydrate,
    setEnabled: controller.setEnabled,
    setActiveModel: controller.setActiveModel,
    detectProviderFromKey: controller.detectProviderFromKey,
    verifyAndConnectProvider: controller.verifyAndConnectProvider,
    removeProvider: controller.removeProvider,
    toggleModel: controller.toggleModel,
    setProviderBaseUrl: controller.setProviderBaseUrl,
    probeCustomEndpoint: controller.probeCustomEndpoint,
    saveCustomEndpoint: controller.saveCustomEndpoint,
    probeAndSaveCustomEndpoint: controller.probeAndSaveCustomEndpoint,
    removeCustomEndpoint: controller.removeCustomEndpoint,
    refreshCatalog: controller.refreshCatalog,
    listEnabledModelOptions: controller.listEnabledModelOptions,
    createRouter: controller.createRouter,
    openExternal: controller.openExternal,
    useState: () =>
      useSyncExternalStore(controller.subscribe, controller.getState, controller.getState),
    ProvidersSettings,
    hasModelChoice,
    ModelList,
    FirstRun,
    dispose: () => {
      firstRun.dispose()
      controller.dispose()
    },
  }
}
