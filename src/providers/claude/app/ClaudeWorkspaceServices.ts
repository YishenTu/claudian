import { AsyncDisposal } from '@/utils/AsyncDisposal';

import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderCLIResolver,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import {
  ClaudeCommandCatalog,
  type CommandProbe,
} from '../commands/ClaudeCommandCatalog';
import { probeRuntimeCommands } from '../commands/probeRuntimeCommands';
import { toClaudeAccountUsage } from '../runtime/claudeAccountUsage';
import { ClaudeCLIResolver } from '../runtime/ClaudeCLIResolver';
import {
  applySessionClaudeCatalog,
  type ClaudeCatalogProbe,
  createClaudeModels,
  discoverClaudeModels,
} from '../runtime/ClaudeModels';
import { type ClaudeRuntimeCatalog, probeClaudeCatalog } from '../runtime/probeClaudeModels';
import { probeClaudeUsage } from '../runtime/probeClaudeRuntime';
import { createClaudeSettingsTabRenderer } from '../ui/ClaudeSettingsTab';

export interface ClaudeWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: ProviderCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  /** Writes back the models and output styles a live session reported at init. */
  publishSessionCatalog(catalog: ClaudeRuntimeCatalog): Promise<void>;
  dispose(): Promise<void>;
}

export interface ClaudeWorkspaceServicesOptions {
  readonly commandProbe?: CommandProbe;
  readonly catalogProbe?: ClaudeCatalogProbe;
}

export async function createClaudeWorkspaceServices(
  plugin: ProviderHost,
  options: ClaudeWorkspaceServicesOptions = {},
): Promise<ClaudeWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost('claude');
  const cliResolver = new ClaudeCLIResolver();
  const commandCatalog = new ClaudeCommandCatalog(
    options.commandProbe ?? (signal => probeRuntimeCommands(runtimeHost, signal)),
  );
  // One Claude Code initialization answers both catalogs; model discovery hands its commands over.
  const catalogProbe: ClaudeCatalogProbe = options.catalogProbe
    ?? ((host, signal) => probeClaudeCatalog(host, signal, commandCatalog.acceptSharedProbe()));
  const modelCatalog = createClaudeModels(
    runtimeHost,
    signal => discoverClaudeModels(runtimeHost, signal, catalogProbe),
  );
  const disposal = new AsyncDisposal();
  const unregisterTransitionHook = plugin.executionLifecycleRegistry
    .registerTransitionHook('claude', {
      beforeTransition: async () => {
        modelCatalog.beginTransition();
        await modelCatalog.quiesce();
        await commandCatalog.beginEnvironmentTransition();
      },
      afterTransition: () => {
        commandCatalog.endEnvironmentTransition();
        modelCatalog.endTransition();
      },
    });

  return {
    cliResolver,
    commandCatalog,
    settingsTabRenderer: createClaudeSettingsTabRenderer({ cliResolver, modelCatalog }),
    modelCatalog,
    accountUsage: { read: async signal => toClaudeAccountUsage(await probeClaudeUsage(runtimeHost, signal)) },
    async publishSessionCatalog(catalog) {
      // A session reporting across an environment transition may describe the old runtime.
      await applySessionClaudeCatalog(runtimeHost, catalog, () => modelCatalog.acceptsSessionReports);
    },
    dispose() {
      return disposal.run(async () => {
        unregisterTransitionHook();
        await Promise.all([modelCatalog.dispose(), commandCatalog.dispose()]);
      });
    },
  };
}

export const claudeWorkspaceRegistration: ProviderWorkspaceRegistration<ClaudeWorkspaceServices> = {
  providesAccountUsage: true,
  initialize: async ({ plugin }) => createClaudeWorkspaceServices(plugin),
};

export function getClaudeWorkspaceServices(): ClaudeWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getIfInitialized('claude') as ClaudeWorkspaceServices | null;
}
