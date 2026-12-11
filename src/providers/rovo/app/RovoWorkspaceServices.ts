import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { RovoCommandCatalog } from '../commands/RovoCommandCatalog';
import { RovoCLIResolver } from '../runtime/RovoCLIResolver';
import { RovoModelCatalog } from '../runtime/RovoModelCatalog';
import { createRovoModels } from '../runtime/RovoModels';
import { ROVO_PROVIDER_ID } from '../settings';
import { rovoSettingsTabRenderer } from '../ui/RovoSettingsTab';
import { RovoCommandLoader } from './RovoCommandLoader';
import { RovoMetadataProbe } from './RovoMetadataProbe';

export interface RovoWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: RovoCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  modelCatalogOwner: RovoModelCatalog;
  dispose(): Promise<void>;
}

export async function createRovoWorkspaceServices(plugin: ProviderHost): Promise<RovoWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost(ROVO_PROVIDER_ID);
  const metadataProbe = new RovoMetadataProbe(runtimeHost);
  const modelCatalogOwner = new RovoModelCatalog(runtimeHost, metadataProbe);
  const modelCatalog = createRovoModels(runtimeHost, modelCatalogOwner);
  const unregisterTransitionHook = plugin.executionLifecycleRegistry.registerTransitionHook(ROVO_PROVIDER_ID, {
    beforeTransition: async () => {
      modelCatalog.beginTransition();
      metadataProbe.beginEnvironmentTransition();
      await Promise.all([
        modelCatalog.quiesce(),
        metadataProbe.quiesceForEnvironmentChange(),
      ]);
    },
    afterTransition: async () => {
      try {
        await Promise.all([
          modelCatalog.quiesce(),
          metadataProbe.quiesceForEnvironmentChange(),
        ]);
      } finally {
        metadataProbe.endEnvironmentTransition();
        modelCatalog.endTransition();
      }
    },
  });

  return {
    cliResolver: new RovoCLIResolver(),
    commandCatalog: new RovoCommandCatalog(),
    commandLoader: new RovoCommandLoader(metadataProbe),
    modelCatalog,
    modelCatalogOwner,
    settingsTabRenderer: rovoSettingsTabRenderer,
    async dispose() {
      unregisterTransitionHook();
      modelCatalogOwner.dispose();
      await Promise.all([modelCatalog.dispose(), metadataProbe.dispose()]);
    },
  };
}

export const rovoWorkspaceRegistration: ProviderWorkspaceRegistration<RovoWorkspaceServices> = {
  consumesAgentSkills: true,
  initialize: async ({ plugin }) => createRovoWorkspaceServices(plugin),
};

export function getRovoWorkspaceServices(): RovoWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(ROVO_PROVIDER_ID) as RovoWorkspaceServices;
}
