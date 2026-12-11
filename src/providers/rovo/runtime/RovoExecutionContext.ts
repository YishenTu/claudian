import { getInstallationKey } from '@/core/device/InstallationKey';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildTargetLaunchSpec, type BuildTargetLaunchSpecOptions } from '@/core/process/execution-target/TargetLaunchSpec';
import type { ExecutionTarget, TargetLaunchSpec } from '@/core/process/execution-target/types';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';

import { decodeRovoConfig } from '../config';
import { buildRovoRuntimeEnv, getRovoWSLForwardedEnvironment } from './RovoRuntimeEnvironment';

export type RovoExecutionContext = Omit<BuildTargetLaunchSpecOptions, 'args'> & { env: Record<string, string> };

function resolveRovoExecutionTarget(host: ProviderRuntimeHost, hostCwd: string): Promise<ExecutionTarget> {
  return resolveExecutionTargetAsync({ settings: decodeRovoConfig(host.config, host.selection), hostVaultPath: hostCwd });
}

export async function resolveRovoExecutionWorkingDirectory(host: ProviderRuntimeHost, hostCwd: string): Promise<string> {
  const target = await resolveRovoExecutionTarget(host, hostCwd);
  if (target.method !== 'wsl') return hostCwd;
  const targetPath = createExecutionPathMapper(target).toTargetPath(hostCwd);
  if (!targetPath) throw new Error('The Vault path cannot be represented in the selected WSL distro.');
  return targetPath;
}

export async function resolveRovoExecutionContext(
  host: ProviderRuntimeHost,
  hostCwd = host.workingDirectory ?? process.cwd(),
  ownerContext?: ProviderCLIResolutionContext,
): Promise<RovoExecutionContext> {
  const target = await resolveRovoExecutionTarget(host, hostCwd);
  const config = decodeRovoConfig(host.config, host.selection);
  const command = target.method === 'wsl'
    ? (config.cliPathsByHost[getInstallationKey()]?.trim() || 'rovo')
    : await host.resolveCliPath(ownerContext) ?? 'rovo';
  const environmentText = host.environmentText;
  const env = buildRovoRuntimeEnv(environmentText, command, target);
  return {
    command,
    env,
    forwardEnvironment: getRovoWSLForwardedEnvironment(env, environmentText),
    hostCwd,
    target,
  };
}

export async function resolveRovoLaunchSpec(
  host: ProviderRuntimeHost,
  args: readonly string[],
  hostCwd = host.workingDirectory ?? process.cwd(),
  ownerContext?: ProviderCLIResolutionContext,
): Promise<TargetLaunchSpec> {
  return buildTargetLaunchSpec({ ...await resolveRovoExecutionContext(host, hostCwd, ownerContext), args });
}
