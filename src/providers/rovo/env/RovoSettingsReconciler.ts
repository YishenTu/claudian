import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';

import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import type { ProviderSettingsReconciler } from '../../../core/providers/types';
import { decodeRovoModelId, encodeRovoModelId } from '../models';
import { computeRovoRuntimeInputHash } from '../runtime/RovoRuntimeEnvironment';
import {
  getRovoProviderSettings,
  ROVO_PROVIDER_ID,
  updateRovoProviderSettings,
} from '../settings';

export const rovoSettingsReconciler: ProviderSettingsReconciler = {
  reconcileModelWithEnvironment(settings, context) {
    const current = getRovoProviderSettings(settings);
    if (!current.enabled) return { changed: false };
    const environmentText = getRuntimeEnvironmentText(settings, ROVO_PROVIDER_ID);
    const target = resolveExecutionTarget({
      settings: current,
      hostVaultPath: context?.vaultPath,
      resolveDefaultWSLDistro: context?.resolveDefaultWSLDistro,
    });
    const environmentHash = computeRovoRuntimeInputHash(current, environmentText, target);
    if (current.environmentHash === environmentHash) return { changed: false };
    updateRovoProviderSettings(settings, { environmentHash });
    return { changed: true };
  },

  normalizeModelVariantSettings(settings): boolean {
    let changed = normalizeSelectionAt(settings, 'model');
    changed = normalizeSelectionAt(settings, 'titleGenerationModel') || changed;
    const saved = settings.savedProviderModel;
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      changed = normalizeSelectionAt(saved as Record<string, unknown>, ROVO_PROVIDER_ID) || changed;
    }
    return changed;
  },
};

function normalizeSelectionAt(settings: Record<string, unknown>, key: string): boolean {
  const current = settings[key];
  if (typeof current !== 'string') return false;
  const rawId = decodeRovoModelId(current);
  const normalized = rawId ? encodeRovoModelId(rawId) : null;
  if (normalized === null || normalized === current) return false;
  settings[key] = normalized;
  return true;
}
