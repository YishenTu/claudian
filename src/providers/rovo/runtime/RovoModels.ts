import { createConfigCatalogStore, ProviderModelCatalogController } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { decodeRovoConfig, getOrderedRovoVisibleModelIds, updateRovoConfig } from '../config';
import type { RovoModelCatalog } from './RovoModelCatalog';

export function createRovoModels(
  host: ProviderRuntimeHost,
  catalog: Pick<RovoModelCatalog, 'refresh'>,
): ProviderModelCatalogController {
  return new ProviderModelCatalogController({
    providerName: 'Rovo',
    store: createConfigCatalogStore(host, {
      update: updateRovoConfig,
      read: (config, selection) => {
        const current = decodeRovoConfig(config, selection);
        return {
          aliases: current.modelAliases,
          enabled: current.enabled,
          models: (current.currentCatalog?.models ?? []).map(model => ({ id: model.rawId, name: model.displayName })),
          selectedIds: getOrderedRovoVisibleModelIds(current),
        };
      },
    }),
    discover: signal => catalog.refresh(signal),
  });
}
