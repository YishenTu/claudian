import { getInstallationKey } from '@/core/device/InstallationKey';
import { decodeInstallationSettings, type InstallationSettings, selectInstallationSettings, type StoredInstallationSettings, updateInstallationSettings } from '@/core/providers/settings/InstallationSettings';

import { normalizeHostnameStringMap } from '../../core/providers/settings/HostnameStringMap';
import {
  readStoredBoolean,
  readStoredString,
} from '../../core/providers/settings/storedSettings';
import type { HostnameCLIPaths } from '../../core/types/settings';
import {
  getOpencodeDiscoveryState,
  updateOpencodeDiscoveryState,
} from './discoveryState';
import {
  type OpencodeDiscoveredModel,
  type OpencodeThinkingOptionsByModel,
} from './models';

interface PersistedOpencodeProviderSettings extends StoredInstallationSettings {
  cliPathsByHost: HostnameCLIPaths;
  enabled: boolean;
  environmentHash: string;
  environmentVariables: string;
  modelAliases: Record<string, string>;
  preferredThinkingByModel: Record<string, string>;
  thinkingOptionsByModel: OpencodeThinkingOptionsByModel;
  visibleModels: string[];
}

export interface OpencodeProviderSettings extends PersistedOpencodeProviderSettings, InstallationSettings {
  discoveredModels: OpencodeDiscoveredModel[];
}

export const DEFAULT_OPENCODE_PROVIDER_SETTINGS: Readonly<PersistedOpencodeProviderSettings> = Object.freeze({
  installationMethodsByHost: {},
  wslDistroOverridesByHost: {},
  cliPathsByHost: {},
  enabled: false,
  environmentHash: '',
  environmentVariables: '',
  modelAliases: {},
  preferredThinkingByModel: {},
  thinkingOptionsByModel: {},
  visibleModels: [],
});

function normalizeOpencodeVisibleModels(
  value: unknown,
): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue;
    }

    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    normalized.push(trimmed);
  }

  return normalized;
}

export function normalizeOpencodeModelAliases(
  value: unknown,
): Record<string, string> {
  return normalizeHostnameStringMap(value);
}

export function normalizeOpencodePreferredThinkingByModel(
  value: unknown,
): Record<string, string> {
  return normalizeHostnameStringMap(value);
}

/** Decodes a stored OpenCode configuration. */
export function decodeOpencodeConfig(
  config: Readonly<Record<string, unknown>>,
): OpencodeProviderSettings {
  const cliPathsByHost = normalizeHostnameStringMap(config.cliPathsByHost);
  const { discoveredModels, thinkingOptionsByModel } = getOpencodeDiscoveryState(config);

  const installation = decodeInstallationSettings(config);
  return {
    ...installation,
    ...selectInstallationSettings(installation, getInstallationKey()),
    cliPathsByHost,
    discoveredModels,
    enabled: readStoredBoolean(config.enabled, DEFAULT_OPENCODE_PROVIDER_SETTINGS.enabled),
    environmentHash: readStoredString(
      config.environmentHash,
      DEFAULT_OPENCODE_PROVIDER_SETTINGS.environmentHash,
    ),
    environmentVariables: readStoredString(
      config.environmentVariables,
      DEFAULT_OPENCODE_PROVIDER_SETTINGS.environmentVariables,
    ),
    modelAliases: normalizeOpencodeModelAliases(config.modelAliases),
    preferredThinkingByModel: normalizeOpencodePreferredThinkingByModel(
      config.preferredThinkingByModel
    ),
    thinkingOptionsByModel,
    visibleModels: normalizeOpencodeVisibleModels(config.visibleModels),
  };
}

/**
 * Applies updates to a stored OpenCode configuration in place. Keys the writer does
 * not own are retained.
 */
export function updateOpencodeConfig(
  config: Record<string, unknown>,
  updates: Partial<OpencodeProviderSettings>,
): OpencodeProviderSettings {
  const current = decodeOpencodeConfig(config);
  const hostnameKey = getInstallationKey();
  if ('discoveredModels' in updates || 'thinkingOptionsByModel' in updates) {
    updateOpencodeDiscoveryState(config, {
      ...(updates.discoveredModels !== undefined ? { discoveredModels: updates.discoveredModels } : {}),
      ...(updates.thinkingOptionsByModel !== undefined
        ? { thinkingOptionsByModel: updates.thinkingOptionsByModel }
        : {}),
    });
  }
  const discoveryState = getOpencodeDiscoveryState(config);
  const nextDiscoveredModels = discoveryState.discoveredModels;
  const nextThinkingOptionsByModel = discoveryState.thinkingOptionsByModel;
  const nextVisibleModels = normalizeOpencodeVisibleModels(
    updates.visibleModels ?? current.visibleModels
  );
  const nextModelAliases = pruneModelAliasesToVisible(
    normalizeOpencodeModelAliases(
      updates.modelAliases ?? current.modelAliases
    ),
    nextVisibleModels,
  );
  const nextCliPathsByHost = 'cliPathsByHost' in updates
    ? normalizeHostnameStringMap(updates.cliPathsByHost)
    : { ...current.cliPathsByHost };

  const next: OpencodeProviderSettings = {
    ...current,
    ...updates,
    ...updateInstallationSettings(current, updates, hostnameKey),
    cliPathsByHost: nextCliPathsByHost,
    discoveredModels: nextDiscoveredModels,
    modelAliases: nextModelAliases,
    preferredThinkingByModel: normalizeOpencodePreferredThinkingByModel(
      updates.preferredThinkingByModel ?? current.preferredThinkingByModel
    ),
    thinkingOptionsByModel: nextThinkingOptionsByModel,
    visibleModels: nextVisibleModels,
  };

  Object.assign(config, {
    installationMethodsByHost: next.installationMethodsByHost,
    wslDistroOverridesByHost: next.wslDistroOverridesByHost,
    discoveredModels: nextDiscoveredModels,
    cliPathsByHost: next.cliPathsByHost,
    enabled: next.enabled,
    environmentHash: next.environmentHash,
    environmentVariables: next.environmentVariables,
    modelAliases: next.modelAliases,
    preferredThinkingByModel: next.preferredThinkingByModel,
    thinkingOptionsByModel: nextThinkingOptionsByModel,
    visibleModels: next.visibleModels,
  });

  return next;
}

function pruneModelAliasesToVisible(
  aliases: Record<string, string>,
  visibleModels: string[],
): Record<string, string> {
  if (visibleModels.length === 0 || Object.keys(aliases).length === 0) {
    return {};
  }

  const visibleSet = new Set(visibleModels);
  const pruned: Record<string, string> = {};
  for (const [rawId, alias] of Object.entries(aliases)) {
    if (visibleSet.has(rawId)) {
      Object.defineProperty(pruned, rawId, { value: alias, enumerable: true, writable: true, configurable: true });
    }
  }
  return pruned;
}
