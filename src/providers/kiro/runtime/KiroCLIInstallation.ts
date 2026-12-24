import { parseEnvironmentVariables } from '@/core/process/env';
import { type CLIInstallation, probeCLIInstallation } from '@/core/providers/cli/CLIInstallationProbe';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { decodeKiroConfig } from '../config';

/**
 * Inspects the configured or auto-detected `kiro-cli` installation for the settings UI.
 * Kiro runs locally only for now (no WSL/remote execution target), so this is a direct
 * probe rather than the execution-target-aware variant other providers use.
 */
export async function inspectKiroInstallation(host: ProviderRuntimeHost): Promise<CLIInstallation> {
  const config = decodeKiroConfig(host.config, host.selection);
  const command = await host.resolveCliPath();
  const env = { ...process.env, ...parseEnvironmentVariables(host.environmentText) };
  const configuredPath = config.cliPathsByHost[host.storage.installationKey] || config.cliPath;
  return probeCLIInstallation({ path: command, configuredPath, args: ['--version'], env });
}
