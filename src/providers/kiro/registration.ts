import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import { kiroWorkspaceRegistration } from './app/KiroWorkspaceServices';
import { KIRO_PROVIDER_CAPABILITIES } from './capabilities';
import { kiroSettingsReconciler } from './env/KiroSettingsReconciler';
import { KiroExecutionBackend } from './execution/KiroExecutionBackend';
import { KiroConversationHistoryService } from './history/KiroConversationHistoryService';
import { kiroModelPolicy } from './KiroModelPolicy';
import { resolveKiroExecutionWorkingDirectory } from './runtime/KiroExecutionContext';
import {
  getKiroProviderSettings,
  KIRO_PROVIDER_ID,
  projectKiroModelSettings,
  updateKiroProviderSettings,
} from './settings';
import { kiroChatUIConfig } from './ui/KiroChatUIConfig';

/**
 * Kiro CLI provider registration.
 *
 * Integrates Kiro CLI as an AI agent provider in Claudian,
 * communicating via the Agent Client Protocol (ACP) over stdio.
 */
export const kiroProviderRegistration: ProviderModule = {
  id: KIRO_PROVIDER_ID,
  displayName: 'Kiro CLI',
  blankTabOrder: 15, // Between Antigravity (14) and Claude (20)

  capabilities: KIRO_PROVIDER_CAPABILITIES,
  modelPolicy: kiroModelPolicy,
  chatUIConfig: kiroChatUIConfig,

  environmentKeyPatterns: [/^KIRO_/i],

  isEnabled: settings => getKiroProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateKiroProviderSettings(settings, { enabled }),

  settingsReconciler: kiroSettingsReconciler,

  settingsStorage: {
    hostScopedFields: [
      'installationMethodsByHost',
      'wslDistroOverridesByHost',
      'cliPathsByHost',
      'catalogsByHost',
    ],
    projectPersistedConfig: projectKiroModelSettings,
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, KIRO_PROVIDER_ID);
      const current = getKiroProviderSettings(stored);
      updateKiroProviderSettings(target, current);
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, KIRO_PROVIDER_ID),
      );
    },
  },

  resolveExecutionWorkingDirectory: (plugin, workingDirectory) =>
    resolveKiroExecutionWorkingDirectory(
      plugin.getRuntimeHost(KIRO_PROVIDER_ID),
      workingDirectory,
    ),

  createExecutionBackend: plugin =>
    new KiroExecutionBackend(plugin.getRuntimeHost(KIRO_PROVIDER_ID)),

  historyService: new KiroConversationHistoryService(),
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: kiroWorkspaceRegistration,
};
