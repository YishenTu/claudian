import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getRovoWorkspaceServices,
  rovoWorkspaceRegistration,
} from './app/RovoWorkspaceServices';
import { ROVO_PROVIDER_CAPABILITIES } from './capabilities';
import { getRovoMigratedVisibleModelIds } from './config';
import { rovoSettingsReconciler } from './env/RovoSettingsReconciler';
import { RovoExecutionBackend } from './execution/RovoExecutionBackend';
import { RovoConversationHistoryService } from './history/RovoConversationHistoryService';
import { rovoModelPolicy } from './RovoModelPolicy';
import { resolveRovoExecutionWorkingDirectory } from './runtime/RovoExecutionContext';
import {
  getRovoProviderSettings,
  projectRovoModelSettings,
  ROVO_PROVIDER_ID,
  updateRovoProviderSettings,
} from './settings';
import { rovoChatUIConfig } from './ui/RovoChatUIConfig';

export const rovoProviderRegistration: ProviderModule = {
  id: ROVO_PROVIDER_ID,
  blankTabOrder: 15,
  capabilities: ROVO_PROVIDER_CAPABILITIES,
  chatUIConfig: rovoChatUIConfig,
  createExecutionBackend: plugin => new RovoExecutionBackend(plugin.getRuntimeHost(ROVO_PROVIDER_ID), {
    modelSink: getRovoWorkspaceServices().modelCatalogOwner,
  }),
  displayName: 'Rovo',
  environmentKeyPatterns: [/^ROVO_/i, /^ATLASSIAN_/i, /^TWG_/i],
  historyService: new RovoConversationHistoryService(),
  isEnabled: settings => getRovoProviderSettings(settings).enabled,
  modelPolicy: rovoModelPolicy,
  resolveExecutionWorkingDirectory: (plugin, workingDirectory) => resolveRovoExecutionWorkingDirectory(
    plugin.getRuntimeHost(ROVO_PROVIDER_ID),
    workingDirectory,
  ),
  setEnabled: (settings, enabled) => updateRovoProviderSettings(settings, { enabled }),
  settingsReconciler: rovoSettingsReconciler,
  settingsStorage: {
    hostScopedFields: [
      'installationMethodsByHost', 'wslDistroOverridesByHost', 'cliPathsByHost', 'catalogsByHost', 'selectedModelsByHost',
    ],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, ROVO_PROVIDER_ID);
      const current = getRovoProviderSettings(stored);
      updateRovoProviderSettings(target, { ...current, visibleModels: getRovoMigratedVisibleModelIds(current) });
      return hasStoredConfigNormalization(storedConfig, getProviderConfig(target, ROVO_PROVIDER_ID));
    },
    projectPersistedConfig: projectRovoModelSettings,
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: rovoWorkspaceRegistration,
};
