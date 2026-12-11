import * as fs from 'node:fs';
import * as path from 'node:path';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { getEnhancedPath, parseEnvironmentVariables } from '@/core/process/env';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { selectWSLForwardedEnvironment, type WSLForwardedVariable } from '@/core/process/execution-target/WSLEnvironment';

import { createRuntimeInputFingerprint } from '../../../core/providers/settings/RuntimeInputFingerprint';
import type { RovoProviderSettings } from '../config';

/**
 * Infers the Rovo installation root (`AGENT_HOME`) from a Windows binary path
 * such as `%LOCALAPPDATA%\Programs\rovo\current\atlassian_cli_rovodev.exe`.
 */
export function inferRovoAgentHome(cliPath: string): string | null {
  const trimmed = cliPath.trim();
  if (!trimmed) return null;
  const dir = path.dirname(trimmed);
  const folder = path.basename(dir).toLowerCase();
  if (folder === 'current' || folder === 'bin') {
    const parent = path.dirname(dir);
    if (parent && parent !== dir) return parent;
  }
  return null;
}

/**
 * Builds the runtime environment for `rovo` / `atlassian_cli_rovodev.exe`.
 * When spawning the native binary directly on Windows (bypassing `rovo.ps1`),
 * injects the same mode, OAuth, and bundled-TWG variables that `rovo.ps1` sets,
 * while letting user-configured environment variables take precedence.
 */
export function buildRovoRuntimeEnv(
  environmentText: string,
  cliPath: string,
  target?: ExecutionTarget,
): Record<string, string> {
  const configured = parseEnvironmentVariables(environmentText);
  const inferredHome = target?.method === 'wsl' ? null : inferRovoAgentHome(cliPath);
  const agentHome = configured.AGENT_HOME || process.env.AGENT_HOME || inferredHome;

  const rovoDefaults: Record<string, string> = {};
  if (agentHome && target?.method !== 'wsl') {
    rovoDefaults.AGENT_HOME = agentHome;
    const twgRoot = path.join(agentHome, 'twg');
    if (fs.existsSync(twgRoot)) {
      const xdgConfigHome = path.join(agentHome, 'twg-config');
      rovoDefaults.ROVO_BUNDLED_TWG = '1';
      rovoDefaults.TWG_SKILLS_DIR = path.join(twgRoot, 'skills');
      rovoDefaults.XDG_CONFIG_HOME = xdgConfigHome;
      rovoDefaults.TWG_CONFIG_DIR = path.join(xdgConfigHome, 'twg');
    }
  }
  if (!process.env.ATLASSIAN_AGENT_TYPE) rovoDefaults.ATLASSIAN_AGENT_TYPE = 'rovo';
  if (!process.env.AUTH_METHOD) rovoDefaults.AUTH_METHOD = 'oauth';

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...rovoDefaults,
    ...configured,
    ...(target?.method === 'wsl' ? {} : { PATH: getEnhancedPath(configured.PATH, cliPath || undefined) }),
  };
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

export function getRovoWSLForwardedEnvironment(
  env: Record<string, string>,
  environmentText: string,
): WSLForwardedVariable[] {
  return selectWSLForwardedEnvironment({
    configured: parseEnvironmentVariables(environmentText),
    env,
    inheritedKeys: Object.keys(env).filter(key => /^(?:ROVO_|ATLASSIAN_|TWG_)/u.test(key)),
    providerPathVariables: [],
  });
}

/** Fingerprint of the launch inputs: this installation's CLI path, its execution target and the environment. */
export function computeRovoRuntimeInputHash(
  settings: Pick<RovoProviderSettings, 'cliPathsByHost' | 'installationMethod' | 'wslDistroOverride'>,
  environmentText: string,
  target = resolveExecutionTarget({ settings }),
): string {
  const environment = Object.entries(parseEnvironmentVariables(environmentText))
    .sort(([left], [right]) => left.localeCompare(right));
  return createRuntimeInputFingerprint({
    additionalInputs: {
      hostnameCliPath: (settings.cliPathsByHost[getInstallationKey()] ?? '').trim(),
      target: JSON.stringify(target),
    },
    environmentKeys: environment.map(([key]) => key),
    environmentText,
  });
}
