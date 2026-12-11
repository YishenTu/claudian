import { selectModelMetadata } from '../../core/providers/models/selectedModelMetadata';
import { getProviderConfig, getProviderSelectionInputs, setProviderConfig } from '../../core/providers/providerConfig';
import {
  decodeRovoConfig,
  getRovoMigratedVisibleModelIds,
  type RovoProviderSettings,
  updateRovoConfig,
} from './config';

export const ROVO_PROVIDER_ID = 'rovo' as const;

/** Reads Rovo's configuration from the settings document. */
export function getRovoProviderSettings(settings: Record<string, unknown>): RovoProviderSettings {
  return decodeRovoConfig(
    getProviderConfig(settings, ROVO_PROVIDER_ID),
    getProviderSelectionInputs(settings, ROVO_PROVIDER_ID),
  );
}

/** Writes Rovo's configuration into the settings document. */
export function updateRovoProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<RovoProviderSettings>,
): RovoProviderSettings {
  const config = getProviderConfig(settings, ROVO_PROVIDER_ID);
  const next = updateRovoConfig(config, getProviderSelectionInputs(settings, ROVO_PROVIDER_ID), updates);
  setProviderConfig(settings, ROVO_PROVIDER_ID, config);
  return next;
}

/** Durable projection: only selected models persist; full discovery catalogs stay runtime-only. */
export function projectRovoModelSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const current = getRovoProviderSettings(settings);
  const visibleModels = getRovoMigratedVisibleModelIds(current);
  const selected = new Set(visibleModels);
  const selectedModelsByHost = Object.fromEntries(Object.entries(current.catalogsByHost).map(([host, catalog]) => [host, {
    ...catalog,
    defaultModelId: catalog.defaultModelId && selected.has(catalog.defaultModelId) ? catalog.defaultModelId : null,
    models: catalog.models.filter(model => selected.has(model.rawId)),
  }]));
  const config: Record<string, unknown> = {
    ...getProviderConfig(settings, ROVO_PROVIDER_ID),
    modelAliases: selectModelMetadata(current.modelAliases, selected),
    selectedModelsByHost,
    visibleModels,
  };
  delete config.catalogsByHost;
  delete config.currentCatalog;
  return config;
}
