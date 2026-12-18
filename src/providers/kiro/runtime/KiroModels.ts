import { createConfigCatalogStore, ProviderModelCatalogController } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import {
  decodeKiroConfig,
  getOrderedKiroVisibleModelIds,
  updateCurrentKiroCatalogConfig,
  updateKiroConfig,
} from '../config';
import { type KiroModelDiscoveryServiceLike } from './KiroModelDiscoveryService';

/**
 * Builds the shared model catalog controller for Kiro, backed by the config-based
 * store (visible models + aliases) and `KiroModelDiscoveryService` for discovery.
 */
export function createKiroModels(
  host: ProviderRuntimeHost,
  discoveryService: KiroModelDiscoveryServiceLike,
): ProviderModelCatalogController {
  return new ProviderModelCatalogController({
    providerName: 'Kiro CLI',
    store: createConfigCatalogStore(host, {
      update: updateKiroConfig,
      read: (config, selection) => {
        const current = decodeKiroConfig(config, selection);
        return {
          enabled: current.enabled,
          models: (current.currentCatalog?.models ?? []).map(model => ({
            id: model.id,
            name: model.name,
            description: model.description,
          })),
          selectedIds: getOrderedKiroVisibleModelIds(current),
          aliases: current.modelAliases,
        };
      },
    }),
    discover: async (signal) => {
      const result = await discoveryService.discoverCatalog(signal);
      if (result.kind === 'skipped') return { changed: false };
      if (result.diagnostics && result.models.length === 0) {
        return { changed: false, diagnostics: result.diagnostics };
      }
      let changed = false;
      await host.updateConfig((config, selection) => {
        const current = decodeKiroConfig(config, selection);
        const snapshot = {
          defaultModelId: result.defaultModelId,
          fingerprint: '',
          models: result.models,
          refreshedAt: Date.now(),
        };
        changed = JSON.stringify(current.currentCatalog?.models ?? []) !== JSON.stringify(snapshot.models)
          || current.currentCatalog?.defaultModelId !== snapshot.defaultModelId;
        if (!changed) return false;
        updateCurrentKiroCatalogConfig(config, selection, snapshot);
        return true;
      });
      return { changed, diagnostics: result.diagnostics };
    },
  });
}
