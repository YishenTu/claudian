import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';

/**
 * Resolve the working directory for Kiro execution.
 * Uses the vault path as the default working directory.
 */
export function resolveKiroExecutionWorkingDirectory(
  _runtimeHost: ProviderRuntimeHost,
  workingDirectory: string,
): string {
  // Kiro uses the vault path as-is for the working directory
  return workingDirectory;
}
