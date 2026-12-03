import { useSyncExternalStore, type ComponentType } from 'react'
import { createModelListView } from './ModelList.js'
import { createProvidersSettingsView } from './ProvidersSettings.js'
import {
  createProvidersController,
  type ProvidersController,
  type ProvidersControllerDeps,
} from './providers.js'
import type { ProvidersState } from './types.js'

export { createProvidersSettingsView, type ProvidersSettingsPort } from './ProvidersSettings.js'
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

export type ProvidersSliceDeps = ProvidersControllerDeps

export type ProvidersSlice = ProvidersController & {
  readonly useState: () => ProvidersState
  readonly ProvidersSettings: ComponentType
  /** Whether the composer can offer a choice of model: BYOK on and at least two models. */
  readonly hasModelChoice: () => boolean
  /** The composer run menu's model page list; calls `onPicked` after a pick. */
  readonly ModelList: ComponentType<{ readonly onPicked: () => void }>
}

export const createProvidersSlice = (deps: ProvidersSliceDeps): ProvidersSlice => {
  const controller = createProvidersController(deps)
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
    dispose: controller.dispose,
  }
}
