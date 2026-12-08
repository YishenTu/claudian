import { isWindowsStyleCLIReference } from '@/core/process/cliPath';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';
import { stripSurroundingQuotes } from '@/utils/strings';

import { CachedProviderCLIResolver } from '../../../core/providers/cli/CachedProviderCLIResolver';
import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { getPiProviderSettings } from '../settings';

export class PiCLIResolver {
  private readonly resolver = new CachedProviderCLIResolver({
    binaryName: 'pi',
    getSettingsProjection: (settings) => {
      const providerSettings = getPiProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, 'pi'),
      };
    },
    providerId: 'pi',
    resolve: (context, resolveDefault) => {
      if (context.resolutionInputs?.method !== 'wsl') return resolveDefault();
      const configured = stripSurroundingQuotes(context.hostnamePath);
      return configured && !isWindowsStyleCLIReference(configured) ? configured : 'pi';
    },
  });

  resolveFromSettings(settings: Record<string, unknown>, context: ProviderCLIResolutionContext = {}): string | null {
    const target = context.executionTarget ?? resolveExecutionTarget({ settings: getPiProviderSettings(settings) });
    return this.resolver.resolveFromSettings(settings, { ...target });
  }

  reset(): void {
    this.resolver.reset();
  }
}
