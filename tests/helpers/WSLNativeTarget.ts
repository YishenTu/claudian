import { execFileSync } from 'node:child_process';

import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { getWSLExecutable } from '@/core/process/execution-target/WSLExecutable';

/** Native suites skip developer machines without WSL; the dedicated CI job must run. */
export function hasNativeWSL(): boolean {
  const required = process.env.CLAUDIAN_REQUIRE_WSL === '1';
  const distro = process.platform === 'win32'
    ? resolveExecutionTarget({ settings: { installationMethod: 'wsl', wslDistroOverride: '' } }).distroName
    : undefined;
  if (!distro) {
    if (required) throw new Error('Native WSL CI could not resolve the default distro.');
    return false;
  }
  try {
    execFileSync(getWSLExecutable(), ['--distribution', distro, '--exec', '/bin/true'], { timeout: 20_000, windowsHide: true });
    return true;
  } catch (error) {
    if (required) throw error;
    return false;
  }
}
