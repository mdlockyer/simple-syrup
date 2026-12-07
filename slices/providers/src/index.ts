import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import {
  createFirstRunController,
  createFirstRunView,
  type FirstRunProps,
} from '../cells/first-run/index.js'
import { createModelListView } from '../cells/model-picker/index.js'
import {
  createProvidersController,
  type ProvidersController,
  type ProvidersControllerDeps,
} from '../cells/runtime/index.js'
import { createProvidersSettingsView } from '../cells/settings/index.js'
import type { ProvidersState, SetupHost } from '../kernel/index.js'

export type { FirstRunProps }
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
  ProvidersSettingsPort,
  ProvidersState,
  SetupHost,
  WireFormat,
} from '../kernel/index.js'

export type ProvidersSliceDeps = ProvidersControllerDeps & {
  /** Host abilities first run can offer: OpenRouter sign-in, keys from the environment. */
  readonly setupHost?: SetupHost
}

export type ProvidersSlice = ProvidersController & {
  readonly useState: () => ProvidersState
  readonly ProvidersSettings: ComponentType<{ readonly footer?: ReactNode }>
  /** Whether the composer can offer a choice of model (at least two enabled models). */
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
    host: setupHost,
  })
  const FirstRun = createFirstRunView(firstRun, setupHost)
  const ProvidersSettings = createProvidersSettingsView(controller)
  const { hasModelChoice, ModelList } = createModelListView(controller)

  return {
    getState: controller.getState,
    subscribe: controller.subscribe,
    hydrate: controller.hydrate,
    setActiveModel: controller.setActiveModel,
    detectProviderFromKey: controller.detectProviderFromKey,
    verifyAndConnectProvider: controller.verifyAndConnectProvider,
    verifyProvider: controller.verifyProvider,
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
