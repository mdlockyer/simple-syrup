import { useSyncExternalStore, type ComponentType } from 'react'
import { createModelPickerView } from './ModelPicker.js'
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
  ProviderSecretStore,
  ProviderVerifyResult,
  ProvidersState,
  WireFormat,
} from './types.js'

export type ProvidersSliceDeps = ProvidersControllerDeps

export type ProvidersSlice = ProvidersController & {
  readonly useState: () => ProvidersState
  readonly ProvidersSettings: ComponentType
  readonly ModelPicker: ComponentType
}

export const createProvidersSlice = (deps: ProvidersSliceDeps): ProvidersSlice => {
  const controller = createProvidersController(deps)
  const ProvidersSettings = createProvidersSettingsView(controller)
  const ModelPicker = createModelPickerView(controller, deps.isDeepSeekConfigured ?? (() => true))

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
    removeCustomEndpoint: controller.removeCustomEndpoint,
    refreshCatalog: controller.refreshCatalog,
    listEnabledModelOptions: controller.listEnabledModelOptions,
    createRouter: controller.createRouter,
    openExternal: controller.openExternal,
    useState: () =>
      useSyncExternalStore(controller.subscribe, controller.getState, controller.getState),
    ProvidersSettings,
    ModelPicker,
    dispose: controller.dispose,
  }
}
