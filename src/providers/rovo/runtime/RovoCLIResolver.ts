import * as fs from 'node:fs';
import * as path from 'node:path';

import { findCLIBinaryPath } from '@/core/process/cliBinaryLocator';

import { CachedProviderCLIResolver } from '../../../core/providers/cli/CachedProviderCLIResolver';
import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { getRovoProviderSettings, ROVO_PROVIDER_ID } from '../settings';

/**
 * Resolves the native Rovo binary on Windows before falling back to `rovo` on PATH.
 * Running `current\rovo.exe` or `current\atlassian_cli_rovodev.exe` directly avoids
 * `rovo.ps1`'s synchronous upgrade check, PowerShell startup latency, and any wrapper
 * output that could interfere with ACP stdio JSON-RPC.
 */
export function findRovoBinaryPath(additionalPath?: string): string | null {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    const roots = [
      process.env.AGENT_HOME,
      localAppData ? path.join(localAppData, 'Programs', 'rovo') : undefined,
    ].filter((value): value is string => Boolean(value?.trim()));

    for (const root of roots) {
      for (const candidate of ['rovo.exe', 'atlassian_cli_rovodev.exe']) {
        const binaryPath = path.join(root, 'current', candidate);
        if (fs.existsSync(binaryPath)) return binaryPath;
      }
    }
  }
  return findCLIBinaryPath('rovo', additionalPath);
}

export function resolveRovoWSLCLIPath(config: { cliPathsByHost: Record<string, string> }, hostKey?: string): string {
  const configured = hostKey ? config.cliPathsByHost[hostKey]?.trim() : '';
  return configured || 'rovo';
}

export class RovoCLIResolver {
  private readonly resolver = new CachedProviderCLIResolver({
    binaryName: 'rovo',
    findBinaryPath: findRovoBinaryPath,
    getSettingsProjection: (settings) => {
      const providerSettings = getRovoProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, ROVO_PROVIDER_ID),
      };
    },
    providerId: ROVO_PROVIDER_ID,
  });

  resolveFromSettings(settings: Record<string, unknown>): string | null {
    const config = getRovoProviderSettings(settings);
    if (process.platform === 'win32' && config.installationMethod === 'wsl') {
      const configured = Object.values(config.cliPathsByHost).find(value => value.trim().length > 0)?.trim();
      return configured || 'rovo';
    }
    return this.resolver.resolveFromSettings(settings);
  }

  reset(): void {
    this.resolver.reset();
  }
}
