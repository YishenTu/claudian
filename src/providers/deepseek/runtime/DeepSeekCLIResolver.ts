import { getInstallationKey } from '@/core/device/InstallationKey';
import { isWindowsStyleCLIReference } from '@/core/process/cliPath';
import { CachedProviderCLIResolver } from '@/core/providers/cli/CachedProviderCLIResolver';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { stripSurroundingQuotes } from '@/utils/strings';

import { getDeepSeekProviderSettings } from '../settings';
import { findDeepSeekDesktopCLI, resolveDeepSeekCLIPath } from './DeepSeekInstallation';

export class DeepSeekCLIResolver {
  private readonly resolver = new CachedProviderCLIResolver({
    providerId: 'deepseek', binaryName: 'dsh',
    getSettingsProjection: settings => {
      const current = getDeepSeekProviderSettings(settings);
      return { cliPathsByHost: current.cliPathsByHost, environmentText: getRuntimeEnvironmentText(settings, 'deepseek') };
    },
    resolve: (context, resolveDefault) => {
      if (context.hostnamePath) return resolveDeepSeekCLIPath(context.hostnamePath);
      const cli = resolveDefault();
      return cli ? resolveDeepSeekCLIPath(cli) : findDeepSeekDesktopCLI();
    },
    // Install, move and uninstall can change Auto resolution without a settings edit.
    shouldCache: () => false,
  });

  resolveFromSettings(settings: Record<string, unknown>): string | null {
    const config = getDeepSeekProviderSettings(settings);
    if (process.platform === 'win32' && config.installationMethod === 'wsl') return resolveDeepSeekWSLCLIPath(config);
    return this.resolver.resolveFromSettings(settings);
  }
  reset(): void { this.resolver.reset(); }
}


/** A host Desktop/npm locator cannot establish a Linux installation. Probe dsh inside the distro instead. */
export function resolveDeepSeekWSLCLIPath(config: { cliPathsByHost: Record<string, string> }): string {
  const configured = stripSurroundingQuotes((config.cliPathsByHost[getInstallationKey()] ?? '').trim());
  return configured && !isWindowsStyleCLIReference(configured) ? configured : 'dsh';
}
