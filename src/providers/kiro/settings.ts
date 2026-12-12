import {
  getProviderConfig,
  getProviderSelectionInputs,
  setProviderConfig,
} from '../../core/providers/providerConfig';
import {
  decodeKiroConfig,
  type KiroProviderSettings,
  updateKiroConfig,
} from './config';
import { KIRO_PROVIDER_ID } from './types';

/**
 * Reads Kiro's configuration from the settings document.
 */
export function getKiroProviderSettings(
  settings: Record<string, unknown>,
): KiroProviderSettings {
  return decodeKiroConfig(
    getProviderConfig(settings, KIRO_PROVIDER_ID),
    getProviderSelectionInputs(settings, KIRO_PROVIDER_ID),
  );
}

/**
 * Writes Kiro's configuration into the settings document.
 */
export function updateKiroProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<KiroProviderSettings>,
): KiroProviderSettings {
  const config = getProviderConfig(settings, KIRO_PROVIDER_ID);
  const next = updateKiroConfig(
    config,
    getProviderSelectionInputs(settings, KIRO_PROVIDER_ID),
    updates,
  );
  setProviderConfig(settings, KIRO_PROVIDER_ID, config);
  return next;
}

/**
 * Project settings for persistence, filtering out runtime-only fields.
 */
export function projectKiroModelSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const current = getKiroProviderSettings(settings);
  const config: Record<string, unknown> = {
    ...getProviderConfig(settings, KIRO_PROVIDER_ID),
    visibleModels: current.visibleModels,
    preferredReasoningByModel: current.preferredReasoningByModel,
  };
  // Remove runtime-only fields
  delete config.currentCatalog;
  return config;
}

export { KIRO_PROVIDER_ID };
