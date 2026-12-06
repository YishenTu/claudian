import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getGrokWorkspaceServices,
  grokWorkspaceRegistration,
  type GrokWorkspaceServices,
  maybeGetGrokWorkspaceServices,
} from './app/GrokWorkspaceServices';
import { GROK_PROVIDER_CAPABILITIES, GROK_UNIFIED_PROVIDER_CAPABILITIES } from './capabilities';
import { getGrokMigratedVisibleModelIds, getOrderedGrokVisibleModelIds } from './config';
import { grokSettingsReconciler } from './env/GrokSettingsReconciler';
import { GrokExecutionBackend } from './execution/GrokExecutionBackend';
import { grokModelPolicy } from './GrokModelPolicy';
import { GrokConversationHistoryService } from './history/GrokConversationHistoryService';
import { grokSubagentLifecycleAdapter } from './normalization/grokSubagentNormalization';
import { resolveGrokExecutionWorkingDirectory } from './runtime/GrokExecutionContext';
import { getGrokProviderSettings, projectGrokModelSettings, updateGrokProviderSettings } from './settings';
import { grokChatUIConfig } from './ui/GrokChatUIConfig';

export const grokProviderRegistration: ProviderModule = {
  id: 'grok',
  blankTabOrder: 12,
  /** Unified, the current build, until a check of the configured CLI finds Grok 1.x. */
  get capabilities() {
    // Workspace services are registered as untyped bags; a host may register Grok's without its CLI check.
    const cliBuild = (maybeGetGrokWorkspaceServices() as Partial<GrokWorkspaceServices> | null)?.cliBuild;
    return cliBuild?.lastKnown === 'legacy'
      ? GROK_PROVIDER_CAPABILITIES
      : GROK_UNIFIED_PROVIDER_CAPABILITIES;
  },
  modelPolicy: grokModelPolicy,
  chatUIConfig: grokChatUIConfig,
  resolveExecutionWorkingDirectory: (host, cwd) => resolveGrokExecutionWorkingDirectory(host.getRuntimeHost('grok'), cwd),
  createExecutionBackend: (plugin) => {
    const workspace = getGrokWorkspaceServices();
    return new GrokExecutionBackend(plugin.getRuntimeHost('grok'), {
      modelCatalogCoordinator: workspace.modelCatalogCoordinator,
      cliBuild: workspace.cliBuild,
      sessionLeases: workspace.sessionLeases,
    });
  },

  displayName: 'Grok Build',
  environmentKeyPatterns: [/^GROK_/i, /^XAI_/i],
  // History reads can run before the workspace is initialized lazily.
  historyService: new GrokConversationHistoryService({
    getWorkspace: async context => {
      if (!maybeGetGrokWorkspaceServices()) await context?.ensureWorkspace?.();
      return maybeGetGrokWorkspaceServices();
    },
  }),
  isEnabled: settings => getGrokProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateGrokProviderSettings(settings, { enabled }),
  settingsReconciler: grokSettingsReconciler,
  settingsStorage: {
    projectPersistedConfig: projectGrokModelSettings,
    needsReasoningMetadata(settings) {
      const current = getGrokProviderSettings(settings);
      return getOrderedGrokVisibleModelIds(current).some(id => {
        const model = current.currentCatalog?.models.find(model => model.rawId === id);
        return !model || (!model.reasoningEfforts.length && !model.reasoningMetadataResolved);
      });
    },
    hostScopedFields: ['installationMethodsByHost', 'wslDistroOverridesByHost', 'cliPathsByHost', 'catalogsByHost', 'selectedModelsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'grok');
      const current = getGrokProviderSettings(stored);
      updateGrokProviderSettings(target, { ...current, visibleModels: getGrokMigratedVisibleModelIds(current) });
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'grok'),
      );
    },
  },
  subagentAdapter: grokSubagentLifecycleAdapter,
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: grokWorkspaceRegistration,
};
