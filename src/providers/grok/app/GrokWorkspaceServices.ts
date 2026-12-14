import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { GrokCommandCatalog } from '../commands/GrokCommandCatalog';
import { GrokSessionLeases } from '../execution/GrokSessionLeases';
import { GrokReplayReader } from '../history/GrokReplayReader';
import { GrokCLIBuildDetector } from '../runtime/GrokCLIBuildDetector';
import { GrokCLIResolver } from '../runtime/GrokCLIResolver';
import { GrokModelCatalogCoordinator } from '../runtime/GrokModelCatalogCoordinator';
import { GrokModelDiscoveryService } from '../runtime/GrokModelDiscoveryService';
import { createGrokModels } from '../runtime/GrokModels';
import { createGrokSettingsTabRenderer } from '../ui/GrokSettingsTab';
import { GrokCommandLoader } from './GrokCommandLoader';
import { GrokCommandMetadataProbe } from './GrokCommandMetadataProbe';

export interface GrokWorkspaceServices extends ProviderWorkspaceServices {
  cliBuild: GrokCLIBuildDetector;
  cliResolver: GrokCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  modelCatalogCoordinator: GrokModelCatalogCoordinator;
  replayReader: GrokReplayReader;
  sessionLeases: GrokSessionLeases;
  dispose(): Promise<void>;
}

export interface GrokWorkspaceServicesOptions {
  readonly cliBuild?: GrokCLIBuildDetector;
  readonly commandMetadataProbe?: GrokCommandMetadataProbe;
  readonly replayReader?: GrokReplayReader;
}

export async function createGrokWorkspaceServices(
  plugin: ProviderHost,
  options: GrokWorkspaceServicesOptions = {},
): Promise<GrokWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost('grok');
  const modelCatalogService = new GrokModelDiscoveryService(runtimeHost);
  const modelCatalogCoordinator = new GrokModelCatalogCoordinator(
    runtimeHost,
    modelCatalogService,
  );
  const commandMetadataProbe = options.commandMetadataProbe
    ?? new GrokCommandMetadataProbe(runtimeHost);
  const sessionLeases = new GrokSessionLeases();
  const cliBuild = options.cliBuild ?? new GrokCLIBuildDetector(runtimeHost);
  const replayReader = options.replayReader ?? new GrokReplayReader(runtimeHost, { sessionLeases });
  const modelCatalog = createGrokModels(runtimeHost, modelCatalogCoordinator);
  const unregisterTransitionHook =
    plugin.executionLifecycleRegistry.registerTransitionHook('grok', {
      beforeTransition: async () => {
        cliBuild.reset();
        modelCatalog.beginTransition();
        modelCatalogCoordinator.beginEnvironmentTransition();
        commandMetadataProbe.beginEnvironmentTransition();
        replayReader.beginEnvironmentTransition();
        await Promise.all([
          modelCatalogCoordinator.quiesceForEnvironmentChange(),
          commandMetadataProbe.quiesceForEnvironmentChange(),
          replayReader.quiesceForEnvironmentChange(),
        ]);
      },
      afterTransition: async () => {
        try {
          await Promise.all([
            modelCatalogCoordinator.quiesceForEnvironmentChange(),
            commandMetadataProbe.quiesceForEnvironmentChange(),
          ]);
        } finally {
          modelCatalogCoordinator.endEnvironmentTransition();
          commandMetadataProbe.endEnvironmentTransition();
          replayReader.endEnvironmentTransition();
          modelCatalog.endTransition();
        }
      },
    });

  const cliResolver = new GrokCLIResolver();
  return {
    cliBuild,
    cliResolver,
    commandCatalog: new GrokCommandCatalog(),
    modelCatalogCoordinator,
    replayReader,
    sessionLeases,
    commandLoader: new GrokCommandLoader(commandMetadataProbe),
    settingsTabRenderer: createGrokSettingsTabRenderer({ cliResolver, modelCatalog, cliBuild }),
    modelCatalog,
    async dispose() {
      unregisterTransitionHook();
      await Promise.all([
        modelCatalog.dispose(),
        modelCatalogCoordinator.dispose(),
        commandMetadataProbe.dispose(),
        replayReader.dispose(),
      ]);
    },
  };
}

export const grokWorkspaceRegistration: ProviderWorkspaceRegistration<GrokWorkspaceServices> = {
  consumesAgentSkills: true,
  initialize: async ({ plugin }) => createGrokWorkspaceServices(plugin),
};

export function getGrokWorkspaceServices(): GrokWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices('grok') as GrokWorkspaceServices;
}

export function maybeGetGrokWorkspaceServices(): GrokWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getIfInitialized('grok') as GrokWorkspaceServices | null;
}
