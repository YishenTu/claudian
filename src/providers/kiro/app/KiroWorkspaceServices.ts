import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { KiroModelDiscoveryService } from '../runtime/KiroModelDiscoveryService';
import { createKiroModels } from '../runtime/KiroModels';
import { kiroSettingsTabRenderer } from '../ui/KiroSettingsTab';
import { getKiroCLIResolver, type KiroCLIResolver, resetKiroCLIResolver } from './KiroCLIResolver';

/**
 * Kiro workspace services interface.
 */
export interface KiroWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: KiroCLIResolver;
}

export async function createKiroWorkspaceServices(
  plugin: ProviderHost,
): Promise<KiroWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost('kiro');
  const cliResolver = getKiroCLIResolver();
  const discoveryService = new KiroModelDiscoveryService(
    runtimeHost,
    () => runtimeHost.resolveCliPath(),
  );
  const modelCatalog = createKiroModels(runtimeHost, discoveryService);

  return {
    cliResolver,
    modelCatalog,
    settingsTabRenderer: kiroSettingsTabRenderer,
    async dispose() {
      resetKiroCLIResolver();
      await modelCatalog.dispose();
    },
  };
}

/**
 * Kiro workspace registration.
 */
export const kiroWorkspaceRegistration: ProviderWorkspaceRegistration<KiroWorkspaceServices> = {
  initialize: async ({ plugin }) => createKiroWorkspaceServices(plugin),
};

export function getKiroWorkspaceServices(): KiroWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices('kiro') as KiroWorkspaceServices;
}

export function maybeGetKiroWorkspaceServices(): KiroWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getServices('kiro') as KiroWorkspaceServices | null;
}
