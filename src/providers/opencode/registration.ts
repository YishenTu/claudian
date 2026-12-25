import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getOpencodeWorkspaceServices,
  maybeGetOpencodeWorkspaceServices,
  opencodeWorkspaceRegistration,
} from './app/OpencodeWorkspaceServices';
import { OPENCODE_PROVIDER_CAPABILITIES } from './capabilities';
import { opencodeSettingsReconciler } from './env/OpencodeSettingsReconciler';
import { OpencodeExecutionBackend } from './execution/OpencodeExecutionBackend';
import { OpencodeConversationHistoryService } from './history/OpencodeConversationHistoryService';
import { opencodeModelPolicy } from './OpencodeModelPolicy';
import { opencodeTargetPath, resolveOpencodeTarget } from './runtime/OpencodeExecutionTarget';
import { opencodeTaskResultInterpreter } from './runtime/OpencodeTaskResultInterpreter';
import { getOpencodeProviderSettings, projectOpencodeModelSettings, updateOpencodeProviderSettings } from './settings';
import { opencodeSubagentAdapter } from './subagentAdapter';
import { opencodeChatUIConfig } from './ui/OpencodeChatUIConfig';

export const opencodeProviderRegistration: ProviderModule = {
  id: 'opencode',
  resolveExecutionWorkspace: async (host, cwd) => {
    const target = await resolveOpencodeTarget(host.getRuntimeHost('opencode').config, cwd);
    return { workingDirectory: opencodeTargetPath(cwd, target), platformFamily: target.platformFamily };
  },
  blankTabOrder: 10,
  capabilities: OPENCODE_PROVIDER_CAPABILITIES,
  modelPolicy: opencodeModelPolicy,
  chatUIConfig: opencodeChatUIConfig,
  createExecutionBackend: (plugin) => {
    const workspace = getOpencodeWorkspaceServices();
    return new OpencodeExecutionBackend(plugin.getRuntimeHost('opencode'), {
      serverService: workspace.serverService,
    });
  },

  displayName: 'OpenCode',
  environmentKeyPatterns: [/^OPENCODE_/i],
  // History recovery can run before the workspace is initialized lazily.
  historyService: new OpencodeConversationHistoryService({
    getServerService: async context => {
      if (!maybeGetOpencodeWorkspaceServices()) await context?.ensureWorkspace?.();
      return maybeGetOpencodeWorkspaceServices()?.serverService;
    },
  }),
  isEnabled: (settings) => getOpencodeProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateOpencodeProviderSettings(settings, { enabled }),
  settingsReconciler: opencodeSettingsReconciler,
  settingsStorage: {
    projectPersistedConfig: projectOpencodeModelSettings,
    needsReasoningMetadata(settings) {
      const current = getOpencodeProviderSettings(settings);
      return current.visibleModels.some(id => !Object.hasOwn(current.thinkingOptionsByModel, id)
        || !current.discoveredModels.some(model => model.rawId === id));
    },
    hostScopedFields: ['cliPathsByHost', 'installationMethodsByHost', 'wslDistroOverridesByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'opencode');
      const normalized = getOpencodeProviderSettings(stored);
      updateOpencodeProviderSettings(target, normalized);
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'opencode'),
      );
    },
  },
  taskResultInterpreter: opencodeTaskResultInterpreter,
  subagentAdapter: opencodeSubagentAdapter,
  workspace: opencodeWorkspaceRegistration,
};
