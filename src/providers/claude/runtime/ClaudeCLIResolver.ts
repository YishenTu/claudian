import { isWindowsStyleCLIReference } from '@/core/process/cliPath';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { CachedProviderCLIResolver } from '@/core/providers/cli/CachedProviderCLIResolver';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';
import { stripSurroundingQuotes } from '@/utils/strings';

import { getClaudeProviderSettings } from '../settings';
import { findClaudeBinaryPath } from './ClaudeBinaryLocator';

export class ClaudeCLIResolver {
  private readonly resolver = new CachedProviderCLIResolver({
    binaryName: 'claude',
    findBinaryPath: findClaudeBinaryPath,
    getSettingsProjection: (settings) => {
      const providerSettings = getClaudeProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, 'claude'),
      };
    },
    providerId: 'claude',
    resolve: (context, resolveDefault) => {
      if (context.resolutionInputs?.method !== 'wsl') return resolveDefault();
      const configured = stripSurroundingQuotes(context.hostnamePath);
      return configured && !isWindowsStyleCLIReference(configured) ? configured : 'claude';
    },
    // A missing installation can appear before the next settings change.
    shouldCache: result => result !== null,
  });

  resolveFromSettings(settings: Record<string, unknown>, context: ProviderCLIResolutionContext = {}): string | null {
    const target = context.executionTarget ?? resolveExecutionTarget({ settings: getClaudeProviderSettings(settings) });
    return this.resolver.resolveFromSettings(settings, { ...target });
  }

  reset(): void {
    this.resolver.reset();
  }
}
