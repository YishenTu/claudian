import { getInstallationKey } from '@/core/device/InstallationKey';
import { getEnhancedPath, parseEnvironmentVariables } from '@/core/process/env';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ExecutionTarget } from '@/core/process/execution-target/types';

import { createCLIPathFingerprintInputs } from '../../../core/providers/cli/CLIPathFingerprintInputs';
import { createRuntimeInputFingerprint } from '../../../core/providers/settings/RuntimeInputFingerprint';
import type { GrokProviderSettings } from '../config';

/**
 * Grok imports a Claude-compatible `permissions.defaultMode` from `~/.claude/settings.json`, which can loosen
 * Claudian's Ask and Accept edits into native auto-review. This internal variable (only the exact value `1`
 * works) makes Grok treat Claude settings as already imported, so Claudian's permission mode is authoritative.
 * Unified builds then also skip Claude-compatible MCP servers (`.mcp.json`, `~/.claude.json`); accepted.
 */
export const GROK_CLAUDE_IMPORT_MARKER_ENV = '_GROK_CLAUDE_MARKER_OVERRIDE';

export function buildGrokRuntimeEnv(
  environmentText: string,
  cliPath: string,
  target?: ExecutionTarget,
): NodeJS.ProcessEnv {
  const configuredEnvironment = parseEnvironmentVariables(environmentText);

  return {
    // Embedded vaults need native project discovery without a terminal trust prompt.
    // Explicit process or configured environment values retain precedence.
    GROK_FOLDER_TRUST: '0',
    ...process.env,
    ...configuredEnvironment,
    ...(target?.method === 'wsl' ? {} : { PATH: getEnhancedPath(configuredEnvironment.PATH, cliPath || undefined) }),
    [GROK_CLAUDE_IMPORT_MARKER_ENV]: '1',
  };
}

/** Fingerprint of Grok's runtime inputs: the CLI path for this installation and the environment. */
export function computeGrokRuntimeInputHash(
  settings: Pick<GrokProviderSettings, 'cliPath' | 'cliPathsByHost'> & Partial<Pick<GrokProviderSettings, 'installationMethod' | 'wslDistroOverride'>>,
  environmentText: string,
  target = resolveExecutionTarget({ settings: { installationMethod: settings.installationMethod ?? 'native-windows', wslDistroOverride: settings.wslDistroOverride ?? '' } }),
): string {
  const cliPathInputs = createCLIPathFingerprintInputs(
    settings.cliPathsByHost[getInstallationKey()],
    settings.cliPath,
  );
  const environment = Object.entries(parseEnvironmentVariables(environmentText))
    .sort(([left], [right]) => left.localeCompare(right));
  return createRuntimeInputFingerprint({
    additionalInputs: { ...cliPathInputs, target: JSON.stringify(target) },
    environmentKeys: environment.map(([key]) => key),
    environmentText,
  });
}
