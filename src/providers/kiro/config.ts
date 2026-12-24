import { getInstallationKey } from '@/core/device/InstallationKey';
import {
  decodeInstallationSettings,
  type InstallationSettings,
  selectInstallationSettings,
  type StoredInstallationSettings,
  updateInstallationSettings,
} from '@/core/providers/settings/InstallationSettings';

import { replaceProviderConfig } from '../../core/providers/providerConfig';
import type { ProviderSelectionInputs } from '../../core/providers/ProviderRuntimeHost';
import { normalizeHostnameStringMap } from '../../core/providers/settings/HostnameStringMap';
import type { HostnameCLIPaths } from '../../core/types/settings';
import { KIRO_PROVIDER_ID,type KiroCatalogSnapshot, type KiroDiscoveredModel } from './types';

export { KIRO_PROVIDER_ID };

/**
 * Persisted Kiro provider settings stored to disk.
 */
export interface PersistedKiroProviderSettings extends StoredInstallationSettings {
  enabled: boolean;
  cliPath: string;
  cliPathsByHost: HostnameCLIPaths;
  agentEngine: 'v2' | 'v3';
  environmentVariables: string;
  environmentHash: string;
  visibleModels: string[] | null;
  modelAliases: Record<string, string>;
  preferredReasoningByModel: Record<string, string>;
  catalogsByHost: Record<string, KiroCatalogSnapshot>;
}

/**
 * Runtime Kiro provider settings including current host state.
 */
export interface KiroProviderSettings extends PersistedKiroProviderSettings, InstallationSettings {
  currentCatalog: KiroCatalogSnapshot | null;
}

/**
 * Default settings for Kiro provider.
 */
export const DEFAULT_KIRO_PROVIDER_SETTINGS: Readonly<PersistedKiroProviderSettings> = Object.freeze({
  installationMethodsByHost: {},
  wslDistroOverridesByHost: {},
  catalogsByHost: {},
  cliPath: '',
  cliPathsByHost: {},
  agentEngine: 'v3',
  enabled: false,
  environmentHash: '',
  environmentVariables: '',
  modelAliases: {},
  preferredReasoningByModel: {},
  visibleModels: null,
});

/**
 * Decode stored config into KiroProviderSettings.
 */
export function decodeKiroConfig(
  config: Readonly<Record<string, unknown>>,
  _selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
): KiroProviderSettings {
  const currentHostKey = getInstallationKey();
  const cliPathsByHost = normalizeHostnameStringMap(config.cliPathsByHost);
  const catalogsByHost = normalizeKiroCatalogsByHost(config.catalogsByHost);
  const currentCatalog = catalogsByHost[currentHostKey] ?? null;
  const installation = decodeInstallationSettings(config);

  return {
    ...installation,
    ...selectInstallationSettings(installation, currentHostKey),
    catalogsByHost,
    cliPath: readTrimmedString(config.cliPath) || DEFAULT_KIRO_PROVIDER_SETTINGS.cliPath,
    cliPathsByHost,
    currentCatalog,
    agentEngine: normalizeAgentEngine(config.agentEngine),
    enabled: typeof config.enabled === 'boolean' ? config.enabled : DEFAULT_KIRO_PROVIDER_SETTINGS.enabled,
    environmentHash: readTrimmedString(config.environmentHash),
    environmentVariables: typeof config.environmentVariables === 'string'
      ? config.environmentVariables
      : DEFAULT_KIRO_PROVIDER_SETTINGS.environmentVariables,
    modelAliases: normalizeModelAliases(config.modelAliases),
    preferredReasoningByModel: normalizePreferredReasoningByModel(config.preferredReasoningByModel),
    visibleModels: normalizeVisibleModels(config.visibleModels),
  };
}

/**
 * Update stored Kiro config with partial updates.
 */
export function updateKiroConfig(
  config: Record<string, unknown>,
  selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
  updates: Partial<KiroProviderSettings>,
): KiroProviderSettings {
  const current = decodeKiroConfig(config, selection);
  const currentHostKey = getInstallationKey();
  const cliPathsByHost = updates.cliPathsByHost !== undefined
    ? normalizeHostnameStringMap(updates.cliPathsByHost)
    : { ...current.cliPathsByHost };
  let cliPath = updates.cliPathsByHost !== undefined
    ? readTrimmedString(updates.cliPath)
    : current.cliPath;

  if ('cliPath' in updates && updates.cliPathsByHost === undefined) {
    const hostCliPath = readTrimmedString(updates.cliPath);
    if (hostCliPath) {
      cliPathsByHost[currentHostKey] = hostCliPath;
    } else {
      delete cliPathsByHost[currentHostKey];
    }
    cliPath = DEFAULT_KIRO_PROVIDER_SETTINGS.cliPath;
  }

  const catalogsByHost = updates.catalogsByHost !== undefined
    ? normalizeKiroCatalogsByHost(updates.catalogsByHost)
    : { ...current.catalogsByHost };
  const currentCatalog = catalogsByHost[currentHostKey] ?? null;

  const installation = updateInstallationSettings(current, updates, currentHostKey);
  const next: PersistedKiroProviderSettings = {
    installationMethodsByHost: installation.installationMethodsByHost,
    wslDistroOverridesByHost: installation.wslDistroOverridesByHost,
    catalogsByHost,
    cliPath,
    cliPathsByHost,
    agentEngine: updates.agentEngine ?? current.agentEngine,
    enabled: updates.enabled ?? current.enabled,
    environmentHash: updates.environmentHash !== undefined
      ? readTrimmedString(updates.environmentHash)
      : current.environmentHash,
    environmentVariables: updates.environmentVariables ?? current.environmentVariables,
    modelAliases: updates.modelAliases ?? current.modelAliases,
    preferredReasoningByModel: updates.preferredReasoningByModel ?? current.preferredReasoningByModel,
    visibleModels: updates.visibleModels !== undefined ? updates.visibleModels : current.visibleModels,
  };

  replaceProviderConfig(config, next as unknown as Record<string, unknown>);
  return { ...next, ...selectInstallationSettings(next, currentHostKey), currentCatalog };
}

/**
 * Persists a freshly discovered model catalog for the current host.
 */
export function updateCurrentKiroCatalogConfig(
  config: Record<string, unknown>,
  selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
  snapshot: KiroCatalogSnapshot,
): KiroProviderSettings {
  const current = decodeKiroConfig(config, selection);
  return updateKiroConfig(config, selection, {
    catalogsByHost: { ...current.catalogsByHost, [getInstallationKey()]: snapshot },
  });
}

/**
 * Get ordered list of visible model IDs.
 */
export function getOrderedKiroVisibleModelIds(settings: KiroProviderSettings): string[] {
  if (settings.visibleModels !== null) {
    return [...settings.visibleModels];
  }
  const models = settings.currentCatalog?.models ?? [];
  return models.map(model => model.id);
}

// --- Helper functions ---

function normalizeAgentEngine(value: unknown): 'v2' | 'v3' {
  if (value === 'v2' || value === 'v3') return value;
  return 'v3'; // Default to v3
}

function normalizeVisibleModels(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function normalizePreferredReasoningByModel(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val === 'string' && val.trim()) {
      result[key] = val.trim();
    }
  }
  return result;
}

function normalizeModelAliases(value: unknown): Record<string, string> {
  return normalizePreferredReasoningByModel(value);
}

function normalizeKiroCatalogsByHost(value: unknown): Record<string, KiroCatalogSnapshot> {
  if (!isRecord(value)) return {};
  const result: Record<string, KiroCatalogSnapshot> = {};
  for (const [hostKey, snapshot] of Object.entries(value)) {
    const normalized = normalizeKiroCatalogSnapshot(snapshot);
    if (normalized) {
      result[hostKey.trim()] = normalized;
    }
  }
  return result;
}

function normalizeKiroCatalogSnapshot(value: unknown): KiroCatalogSnapshot | null {
  if (!isRecord(value)) return null;
  return {
    models: normalizeKiroDiscoveredModels(value.models),
    defaultModelId: typeof value.defaultModelId === 'string' ? value.defaultModelId : null,
    fingerprint: readTrimmedString(value.fingerprint),
    refreshedAt: typeof value.refreshedAt === 'number' ? value.refreshedAt : 0,
  };
}

function normalizeKiroDiscoveredModels(value: unknown): KiroDiscoveredModel[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).flatMap((entry): KiroDiscoveredModel[] => {
    const id = readTrimmedString(entry.id);
    if (!id) return [];
    const reasoningEfforts = Array.isArray(entry.reasoningEfforts)
      ? entry.reasoningEfforts.filter((effort): effort is string => typeof effort === 'string')
      : [];
    return [{
      id,
      description: readTrimmedString(entry.description) || undefined,
      name: readTrimmedString(entry.name) || id,
      reasoningEfforts,
      supportsReasoning: entry.supportsReasoning === true,
    }];
  });
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
