import { getInstallationKey } from '@/core/device/InstallationKey';
import { isWindowsStyleCLIReference } from '@/core/process/cliPath';
import { stripSurroundingQuotes } from '@/utils/strings';

export function resolveOpencodeWSLCLIPath(config: { cliPathsByHost: Record<string, string> }): string {
  const configured = stripSurroundingQuotes((config.cliPathsByHost[getInstallationKey()] ?? '').trim());
  return configured && !isWindowsStyleCLIReference(configured) ? configured : 'opencode';
}
