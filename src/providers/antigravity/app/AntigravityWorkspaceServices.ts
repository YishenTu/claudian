import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { AntigravityCommandCatalog } from '../commands/AntigravityCommandCatalog';
import { AntigravityCLIResolver } from '../runtime/AntigravityCLIResolver';
import { AntigravityModelCatalog } from '../runtime/AntigravityModelCatalog';
import { createAntigravityModels } from '../runtime/AntigravityModels';
import { readAntigravityAccountUsage } from '../runtime/readAntigravityAccountUsage';
import { ANTIGRAVITY_PROVIDER_ID } from '../settings';
import { createAntigravitySettingsTabRenderer } from '../ui/AntigravitySettingsTab';
import { AntigravityCommandLoader } from './AntigravityCommandLoader';
import { AntigravityMetadataProbe } from './AntigravityMetadataProbe';
import { AntigravitySessionForker } from './AntigravitySessionForker';

export interface AntigravityWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: AntigravityCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  modelCatalogOwner: AntigravityModelCatalog;
  sessionForker: AntigravitySessionForker;
  dispose(): Promise<void>;
}

export async function createAntigravityWorkspaceServices(plugin: ProviderHost): Promise<AntigravityWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost(ANTIGRAVITY_PROVIDER_ID);
  const metadataProbe = new AntigravityMetadataProbe(runtimeHost);
  const sessionForker = new AntigravitySessionForker(runtimeHost);
  const modelCatalogOwner = new AntigravityModelCatalog(runtimeHost);
  const modelCatalog = createAntigravityModels(runtimeHost, modelCatalogOwner);
  const unregisterTransitionHook = plugin.executionLifecycleRegistry.registerTransitionHook(ANTIGRAVITY_PROVIDER_ID, {
    beforeTransition: async () => {
      modelCatalog.beginTransition();
      metadataProbe.beginEnvironmentTransition();
      sessionForker.beginEnvironmentTransition();
      await Promise.all([
        modelCatalog.quiesce(), metadataProbe.quiesceForEnvironmentChange(), sessionForker.quiesceForEnvironmentChange(),
      ]);
    },
    afterTransition: async () => {
      try {
        await Promise.all([
          modelCatalog.quiesce(), metadataProbe.quiesceForEnvironmentChange(), sessionForker.quiesceForEnvironmentChange(),
        ]);
      } finally {
        sessionForker.endEnvironmentTransition();
        metadataProbe.endEnvironmentTransition();
        modelCatalog.endTransition();
      }
    },
  });

  const cliResolver = new AntigravityCLIResolver();
  return {
    cliResolver,
    commandCatalog: new AntigravityCommandCatalog(),
    commandLoader: new AntigravityCommandLoader(metadataProbe),
    modelCatalog,
    modelCatalogOwner,
    sessionForker,
    accountUsage: { read: signal => readAntigravityAccountUsage(runtimeHost, signal) },
    settingsTabRenderer: createAntigravitySettingsTabRenderer({ cliResolver, modelCatalog }),
    async dispose() {
      unregisterTransitionHook();
      modelCatalogOwner.dispose();
      await Promise.all([modelCatalog.dispose(), metadataProbe.dispose(), sessionForker.dispose()]);
    },
  };
}

export const antigravityWorkspaceRegistration: ProviderWorkspaceRegistration<AntigravityWorkspaceServices> = {
  consumesAgentSkills: true,
  providesAccountUsage: true,
  initialize: async ({ plugin }) => createAntigravityWorkspaceServices(plugin),
};

export function getAntigravityWorkspaceServices(): AntigravityWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(ANTIGRAVITY_PROVIDER_ID) as AntigravityWorkspaceServices;
}
