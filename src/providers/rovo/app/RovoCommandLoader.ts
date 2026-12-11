import type { ProviderCommandDiscoveryResult } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import { loadRuntimeCommands } from '@/core/providers/commands/RuntimeCommandLoader';
import type {
  ProviderCommandLoader,
  ProviderCommandLoaderContext,
} from '@/core/providers/types';
import type { SlashCommand } from '@/core/types';

import { filterRovoCommands } from '../commands/RovoCommandCatalog';
import { getRovoProviderSettings } from '../settings';
import type { RovoMetadataProbe } from './RovoMetadataProbe';

export class RovoCommandLoader implements ProviderCommandLoader {
  constructor(private readonly metadataProbe: Pick<RovoMetadataProbe, 'loadCommands'>) {}

  getCacheFingerprint(settings: Record<string, unknown>): string {
    const current = getRovoProviderSettings(settings);
    const configuredCli = Object.values(current.cliPathsByHost).some(path => path.trim().length > 0);
    return ['rovo:commands:v1', current.enabled ? 'enabled' : 'disabled', configuredCli ? 'configured-cli' : 'auto-cli'].join(':');
  }

  isAvailable(settings: Record<string, unknown>): boolean {
    return getRovoProviderSettings(settings).enabled;
  }

  loadCommands(context: ProviderCommandLoaderContext): Promise<ProviderCommandDiscoveryResult<SlashCommand>> {
    return loadRuntimeCommands({
      allowIsolatedMetadataCreation: context.allowIsolatedMetadataCreation,
      discover: signal => this.metadataProbe.loadCommands(signal),
      errorMessage: 'Could not load Rovo commands.',
      projectItems: commands => filterRovoCommands(commands),
      readyCommandSnapshot: context.readyCommandSnapshot,
      requiresSessionMessage: 'Rovo command metadata has not been loaded for this tab.',
      signal: context.signal,
    });
  }
}
