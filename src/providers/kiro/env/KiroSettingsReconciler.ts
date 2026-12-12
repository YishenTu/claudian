import { getInstallationKey } from '@/core/device/InstallationKey';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { createCLIPathFingerprintInputs } from '@/core/providers/cli/CLIPathFingerprintInputs';
import { createEnvironmentRuntimeInputFingerprint } from '@/core/providers/settings/RuntimeInputFingerprint';

import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import type {
  ProviderEnvironmentReconciliation,
  ProviderSettingsReconciler,
  ProviderSettingsReconciliationContext,
} from '../../../core/providers/types';
import { getKiroProviderSettings, updateKiroProviderSettings } from '../settings';

/**
 * Settings reconciler for Kiro provider.
 *
 * Kiro has no WSL execution path of its own yet (`resolveKiroExecutionWorkingDirectory` is a
 * local-only passthrough), but the environment fingerprint still resolves the execution target
 * and honors a pending default-WSL-distro lookup the same way every other provider does. Every
 * registered provider's reconciler is expected to defer the same way under a shared, one-time
 * `wsl.exe` lookup; one that settles immediately regardless of `installationMethod` would let
 * that lookup's result apply to every other provider but this one.
 */
export const kiroSettingsReconciler: ProviderSettingsReconciler = {
  handleEnvironmentChange(_settings: Record<string, unknown>): boolean {
    // Environment changes don't require special handling for Kiro
    return false;
  },

  reconcileModelWithEnvironment(
    settings: Record<string, unknown>,
    context?: ProviderSettingsReconciliationContext,
  ): ProviderEnvironmentReconciliation {
    const kiroSettings = getKiroProviderSettings(settings);
    if (!kiroSettings.enabled) {
      return { changed: false };
    }

    const environmentText = getRuntimeEnvironmentText(settings, 'kiro');
    const cliPathInputs = createCLIPathFingerprintInputs(
      kiroSettings.cliPathsByHost[getInstallationKey()],
      kiroSettings.cliPath,
    );
    // Resolving the target before writing anything lets the shared coordinator defer this
    // provider (via DefaultWSLDistroPendingError) exactly when every other provider would be.
    const target = resolveExecutionTarget({
      settings: kiroSettings, hostVaultPath: context?.vaultPath, resolveDefaultWSLDistro: context?.resolveDefaultWSLDistro,
    });
    const targetInputs = target.method === 'wsl' ? { method: target.method, distroName: target.distroName } : {};
    const environmentHash = createEnvironmentRuntimeInputFingerprint(environmentText, {
      ...cliPathInputs,
      ...targetInputs,
      agentEngine: kiroSettings.agentEngine,
    });
    if (kiroSettings.environmentHash === environmentHash) return { changed: false };
    updateKiroProviderSettings(settings, { environmentHash });
    return { changed: true };
  },

  normalizeModelVariantSettings(
    _settings: Record<string, unknown>,
    _context?: ProviderSettingsReconciliationContext,
  ): boolean {
    // No model variant normalization needed for Kiro
    return false;
  },
};
