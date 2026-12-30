import { recordOrEmpty, trimmedString } from '@/utils/plainData';

import {
  CLAUDIAN_SETTINGS_PATH,
} from '../../core/bootstrap/storagePaths';
import { normalizeLinkedContentPath } from '../../core/path/LinkedContentPath';
import {
  migrateHiddenCommands,
} from '../../core/providers/commands/hiddenCommands';
import { decodeModelAliases } from '../../core/providers/models/modelAliases';
import { toProviderRuntimeModelId } from '../../core/providers/modelSelection';
import {
  getSharedEnvironmentVariables
} from '../../core/providers/providerEnvironment';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import type { VaultFileAdapter } from '../../core/storage/VaultFileAdapter';
import {
  type AutoScrollMode,
  CHAT_VIEW_PLACEMENTS,
  type ChatViewPlacement,
  type ClaudianSettings,
  DUAL_PANE_SIDES,
  type DualPaneSide,
  type EnvironmentScope,
  type EnvSnippet,
  type HiddenAccountUsage,
  NARROW_CHAT_CONTEXT_PLACEMENTS,
  type NarrowChatContextPlacement,
  type ProviderConfigMap,
  type SessionManagerOrganization,
  type StoredChatModelSelection,
  type StoredInlineEditModelSelection,
  type ZenModePosition,
} from '../../core/types/settings';
import { DEFAULT_CLAUDIAN_SETTINGS } from './defaultSettings';

export {
  CLAUDIAN_SETTINGS_PATH
};

export type StoredClaudianSettings = ClaudianSettings;

const RETIRED_SHARED_SETTING_FIELDS = [
  'pinnedLinkedNotePaths',
  'enableFilePane',
  'enableAutoScroll',
  'persistentExternalContextPaths',
  'hiddenProviderCommands',
  'maxWarmAgentProcesses',
  'projectSort',
  'showMessageTimestamps',
  'pendingProviderSessionInvalidations',
  'customContextLimits',
] as const;

function getProviderSettingsAdapters() {
  return ProviderRegistry.getRegisteredProviderIds().map(providerId => ({
    adapter: ProviderRegistry.getSettingsStorageAdapter(providerId),
    providerId,
  }));
}

function stripRetiredSharedFields(settings: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...settings };
  for (const key of RETIRED_SHARED_SETTING_FIELDS) {
    delete cleaned[key];
  }
  return cleaned;
}

function isChatViewPlacement(value: unknown): value is ChatViewPlacement {
  return typeof value === 'string'
    && (CHAT_VIEW_PLACEMENTS as readonly string[]).includes(value);
}

function normalizeAutoScrollMode(stored: Record<string, unknown>): AutoScrollMode {
  const mode = stored.autoScrollMode;
  if (mode === 'off' || mode === 'prompt' || mode === 'always') return mode;
  return stored.enableAutoScroll === false ? 'off' : DEFAULT_CLAUDIAN_SETTINGS.autoScrollMode;
}

function normalizeEnableDualPane(value: unknown): boolean {
  return typeof value === 'boolean'
    ? value
    : DEFAULT_CLAUDIAN_SETTINGS.enableDualPane;
}

function normalizeEnableFlavorTexts(value: unknown): boolean {
  return typeof value === 'boolean'
    ? value
    : DEFAULT_CLAUDIAN_SETTINGS.enableFlavorTexts;
}

function normalizeEnableZenMode(value: unknown): boolean {
  return typeof value === 'boolean'
    ? value
    : DEFAULT_CLAUDIAN_SETTINGS.enableZenMode;
}

function normalizeZenModePosition(value: unknown): ZenModePosition | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Record<string, unknown>;
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
    ? { x, y }
    : null;
}

function normalizeZenModeHistoryHeight(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function normalizeDualPaneSide(value: unknown): DualPaneSide {
  return typeof value === 'string'
    && (DUAL_PANE_SIDES as readonly string[]).includes(value)
    ? value as DualPaneSide
    : DEFAULT_CLAUDIAN_SETTINGS.dualPaneSide;
}

function normalizeNarrowChatContextPlacement(value: unknown): NarrowChatContextPlacement {
  return typeof value === 'string'
    && (NARROW_CHAT_CONTEXT_PLACEMENTS as readonly string[]).includes(value)
    ? value as NarrowChatContextPlacement
    : DEFAULT_CLAUDIAN_SETTINGS.narrowChatContextPlacement;
}

function normalizeRestoreTabsOnStartup(value: unknown): boolean {
  return typeof value === 'boolean'
    ? value
    : DEFAULT_CLAUDIAN_SETTINGS.restoreTabsOnStartup;
}

function normalizeSessionManagerOrganization(
  value: unknown,
): SessionManagerOrganization {
  return value === 'linked-content' || value === 'list'
    ? value
    : DEFAULT_CLAUDIAN_SETTINGS.sessionManagerOrganization ?? 'list';
}

function normalizePinnedLinkedContentPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const normalizedPaths: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const path = normalizeLinkedContentPath(candidate);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    normalizedPaths.push(path);
  }
  return normalizedPaths;
}

function normalizeHiddenAccountUsage(value: unknown): HiddenAccountUsage {
  const result: Record<string, 'all' | string[]> = {};
  for (const [providerId, hidden] of Object.entries(recordOrEmpty(value))) {
    if (hidden === 'all') result[providerId] = hidden;
    else if (Array.isArray(hidden)) result[providerId] = hidden.filter(id => typeof id === 'string');
  }
  return result;
}

function shouldPersistChatViewNormalization(
  stored: Record<string, unknown>,
  enableZenMode: boolean,
  enableDualPane: boolean,
  dualPaneSide: DualPaneSide,
  restoreTabsOnStartup: boolean,
): boolean {
  return 'enableFilePane' in stored || (
    'enableZenMode' in stored
    && stored.enableZenMode !== enableZenMode
  ) || (
    'enableDualPane' in stored
    && stored.enableDualPane !== enableDualPane
  ) || (
    'dualPaneSide' in stored
    && stored.dualPaneSide !== dualPaneSide
  ) || (
    'restoreTabsOnStartup' in stored
    && stored.restoreTabsOnStartup !== restoreTabsOnStartup
  );
}

function normalizeProviderConfigs(value: unknown): ProviderConfigMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const result: ProviderConfigMap = {};
  for (const [providerId, config] of Object.entries(value as Record<string, unknown>)) {
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      result[providerId] = { ...(config as Record<string, unknown>) };
    }
  }
  return result;
}

function normalizeLoadedProviderConfigs(settings: Record<string, unknown>): {
  changed: boolean;
  providerConfigs: ProviderConfigMap;
} {
  const providerConfigs = normalizeProviderConfigs(settings.providerConfigs);
  let changed = false;

  for (const { adapter, providerId } of getProviderSettingsAdapters()) {
    const config = providerConfigs[providerId];
    if (!config) {
      continue;
    }

    const projected = adapter.projectPersistedConfig?.(settings);
    if (projected) {
      changed = JSON.stringify(projected) !== JSON.stringify(config) || changed;
    }
  }

  return { changed, providerConfigs };
}

function projectPersistableProviderConfigs(settings: Record<string, unknown>): ProviderConfigMap {
  const providerConfigs = normalizeProviderConfigs(settings.providerConfigs);
  for (const { adapter, providerId } of getProviderSettingsAdapters()) {
    const config = providerConfigs[providerId];
    if (!config) continue;
    providerConfigs[providerId] = adapter.projectPersistedConfig?.(settings) ?? config;
  }
  return providerConfigs;
}

/** Drop saved model-dependent projections when their model was explicitly deselected. */
function pruneDeselectedProviderProjections(settings: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...settings };
  const configs = normalizeProviderConfigs(settings.providerConfigs);
  for (const providerId of ProviderRegistry.getRegisteredProviderIds()) {
    const selected = configs[providerId]?.visibleModels;
    if (!Array.isArray(selected)) continue;
    const ui = ProviderRegistry.getModelPolicy(providerId);
    const normalize = (id: string) => toProviderRuntimeModelId(providerId, ui.normalizeModelVariant(
      ui.normalizeAvailableModelSelection?.(id, settings) ?? id,
      settings,
    ));
    const savedModels = settings.savedProviderModel as Record<string, unknown> | undefined;
    const model = savedModels?.[providerId];
    if (typeof model !== 'string') continue;
    if (selected.some(id => typeof id === 'string' && normalize(id) === normalize(model))) continue;
    for (const key of ['savedProviderModel', 'savedProviderEffort', 'savedProviderServiceTier']) {
      const values = cleaned[key];
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const remaining = { ...values } as Record<string, unknown>;
      delete remaining[providerId];
      cleaned[key] = remaining;
    }
  }
  return cleaned;
}

function hasHostScopedProviderConfigNormalization(
  original: ProviderConfigMap,
  normalized: unknown,
): boolean {
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    return false;
  }

  const normalizedConfigs = normalized as ProviderConfigMap;
  for (const { adapter, providerId } of getProviderSettingsAdapters()) {
    const fields = adapter.hostScopedFields ?? [];
    const originalConfig = original[providerId];
    const normalizedConfig = normalizedConfigs[providerId];
    if (!originalConfig || !normalizedConfig) {
      continue;
    }

    for (const field of fields) {
      if (
        field in originalConfig
        && JSON.stringify(originalConfig[field]) !== JSON.stringify(normalizedConfig[field])
      ) {
        return true;
      }
    }
  }

  return false;
}

function isEnvironmentScope(value: unknown): value is EnvironmentScope {
  return value === 'shared' || (typeof value === 'string' && value.startsWith('provider:'));
}

function normalizeEnvSnippets(value: unknown): EnvSnippet[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const snippets: EnvSnippet[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }

    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id !== 'string'
      || typeof candidate.name !== 'string'
      || typeof candidate.description !== 'string'
      || typeof candidate.envVars !== 'string'
    ) {
      continue;
    }

    const modelAliases = 'modelAliases' in candidate
      ? decodeModelAliases(candidate.modelAliases)
      : undefined;

    snippets.push({
      id: candidate.id,
      name: candidate.name,
      description: candidate.description,
      envVars: candidate.envVars,
      scope: isEnvironmentScope(candidate.scope) ? candidate.scope : undefined,
      modelAliases,
    });
  }

  return snippets;
}

function normalizeStoredChatModelSelection(
  value: unknown,
): StoredChatModelSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const candidate = value as Record<string, unknown>;
  const providerId = trimmedString(candidate.providerId);
  const model = trimmedString(candidate.model);
  if (
    !providerId
    || !model
    || !ProviderRegistry.getRegisteredProviderIds().includes(providerId)
  ) {
    return null;
  }

  return { providerId, model };
}

function normalizeStoredInlineEditModelSelection(
  value: unknown,
): StoredInlineEditModelSelection | null {
  const selection = normalizeStoredChatModelSelection(value);
  if (!selection) return null;
  const reasoning = trimmedString((value as Record<string, unknown>).reasoning);
  return reasoning ? { ...selection, reasoning } : selection;
}

export class ClaudianSettingsStorage {
  constructor(
    private readonly adapter: VaultFileAdapter,
    private readonly defaults: Readonly<ClaudianSettings>,
  ) {}

  async load(): Promise<StoredClaudianSettings> {
    if (!await this.adapter.exists(CLAUDIAN_SETTINGS_PATH)) {
      return this.#getDefaults();
    }

    const content = await this.adapter.read(CLAUDIAN_SETTINGS_PATH);
    const stored = JSON.parse(content) as Record<string, unknown>;
    const lastSelectedChatModel = normalizeStoredChatModelSelection(stored.lastSelectedChatModel);
    const didNormalizeChatModelSelection = JSON.stringify(lastSelectedChatModel) !== JSON.stringify(stored.lastSelectedChatModel);
    const hiddenCommands = migrateHiddenCommands(stored);
    const envSnippets = normalizeEnvSnippets(stored.envSnippets);
    const {
      changed: didStripRuntimeProviderConfig,
      providerConfigs,
    } = normalizeLoadedProviderConfigs(stored);
    const chatViewPlacement = isChatViewPlacement(stored.chatViewPlacement)
      ? stored.chatViewPlacement
      : DEFAULT_CLAUDIAN_SETTINGS.chatViewPlacement;
    const autoScrollMode = normalizeAutoScrollMode(stored);
    const enableFlavorTexts = normalizeEnableFlavorTexts(stored.enableFlavorTexts);
    const enableZenMode = normalizeEnableZenMode(stored.enableZenMode);
    const zenModePosition = normalizeZenModePosition(stored.zenModePosition);
    const zenModeHistoryHeight = normalizeZenModeHistoryHeight(stored.zenModeHistoryHeight);
    const enableDualPane = normalizeEnableDualPane(stored.enableDualPane);
    const dualPaneSide = normalizeDualPaneSide(stored.dualPaneSide);
    const narrowChatContextPlacement = normalizeNarrowChatContextPlacement(stored.narrowChatContextPlacement);
    const skillsSynced = stored.skillsSynced === true;
    const restoreTabsOnStartup = normalizeRestoreTabsOnStartup(
      stored.restoreTabsOnStartup,
    );
    const pinnedLinkedContentPaths = normalizePinnedLinkedContentPaths(
      stored.pinnedLinkedContentPaths,
    );
    const sessionManagerOrganization = normalizeSessionManagerOrganization(
      stored.sessionManagerOrganization,
    );
    const normalizedProviderSettings = {
      ...stored,
      hiddenCommands,
      providerConfigs,
    };
    // Keep the on-disk setting stable for vaults that already opted in.
    const { enableCollaborationMode, ...storedSharedSettings } = stripRetiredSharedFields(normalizedProviderSettings);

    const normalizedSettings = {
      ...storedSharedSettings,
      colorBlindFriendlyColors: stored.colorBlindFriendlyColors === true,
      enableExperimentalChat: enableCollaborationMode === true,
      sharedEnvironmentVariables: getSharedEnvironmentVariables(normalizedProviderSettings),
      envSnippets,
      hiddenCommands,
      providerConfigs,
      chatViewPlacement,
      autoScrollMode,
      enableFlavorTexts,
      enableZenMode,
      zenModePosition,
      zenModeHistoryHeight,
      enableDualPane,
      dualPaneSide,
      narrowChatContextPlacement,
      restoreTabsOnStartup,
      skillsSynced,
      sessionManagerOrganization,
      pinnedLinkedContentPaths,
      hiddenAccountUsage: normalizeHiddenAccountUsage(stored.hiddenAccountUsage),
      lastSelectedChatModel,
      inlineEditModel: normalizeStoredInlineEditModelSelection(stored.inlineEditModel),
    };

    const merged = {
      ...this.#getDefaults(),
      ...normalizedSettings,
    };

    let didNormalizeProviderSettings = false;
    for (const { adapter } of getProviderSettingsAdapters()) {
      didNormalizeProviderSettings = adapter.normalizeStored(
        merged,
        normalizedProviderSettings,
      ) || didNormalizeProviderSettings;
    }
    const pruned = pruneDeselectedProviderProjections(merged);
    const didPruneDeselectedModels = pruned.savedProviderModel !== merged.savedProviderModel;
    Object.assign(merged, pruned);
    const didNormalizeHostScopedProviderConfigs = hasHostScopedProviderConfigNormalization(
      providerConfigs,
      merged.providerConfigs,
    );

    if (
      'persistentExternalContextPaths' in stored
      || 'enableAutoScroll' in stored
      || ('autoScrollMode' in stored && stored.autoScrollMode !== autoScrollMode)
      || ('chatViewPlacement' in stored && stored.chatViewPlacement !== chatViewPlacement)
      || shouldPersistChatViewNormalization(
        stored,
        enableZenMode,
        enableDualPane,
        dualPaneSide,
        restoreTabsOnStartup,
      )

      || ('narrowChatContextPlacement' in stored && stored.narrowChatContextPlacement !== narrowChatContextPlacement)
      || (
        'sessionManagerOrganization' in stored
        && stored.sessionManagerOrganization !== sessionManagerOrganization
      )
      || 'pinnedLinkedNotePaths' in stored
      || (
        'pinnedLinkedContentPaths' in stored
        && JSON.stringify(stored.pinnedLinkedContentPaths)
          !== JSON.stringify(pinnedLinkedContentPaths)
      )
      || JSON.stringify(envSnippets) !== JSON.stringify(stored.envSnippets ?? [])
      || 'hiddenProviderCommands' in stored
      || (
        'hiddenCommands' in stored
        && JSON.stringify(hiddenCommands) !== JSON.stringify(stored.hiddenCommands)
      )
      || didNormalizeProviderSettings
      || didStripRuntimeProviderConfig
      || didNormalizeHostScopedProviderConfigs
      || didNormalizeChatModelSelection
      || didPruneDeselectedModels
    ) {
      await this.save(merged);
    }

    return merged;
  }

  async save(settings: StoredClaudianSettings): Promise<void> {
    const providerConfigs = projectPersistableProviderConfigs(settings);
    const { enableExperimentalChat, ...shared } = settings;
    const content = JSON.stringify(
      stripRetiredSharedFields(pruneDeselectedProviderProjections({
        ...shared,
        enableCollaborationMode: enableExperimentalChat,
        providerConfigs,
        sessionManagerOrganization: normalizeSessionManagerOrganization(
          settings.sessionManagerOrganization,
        ),
        pinnedLinkedContentPaths: normalizePinnedLinkedContentPaths(
          settings.pinnedLinkedContentPaths,
        ),
      })),
      null,
      2,
    );
    await this.adapter.write(CLAUDIAN_SETTINGS_PATH, content);
  }

  #getDefaults(): StoredClaudianSettings {
    return structuredClone(this.defaults);
  }

}
