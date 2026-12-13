import * as path from 'path';

import { runProcessProbe } from '@/core/process/ProcessProbe';

const packages = {
  desktop: { name: 'OpenAI.Codex', publisherId: '2p2nqsd0c76g0' },
  workspace: { name: 'OpenAI.CodexPrimaryRuntime*', publisherId: '3k8sg7r9htsxt' },
};

// Query the current user's registrations since Store packages can move between volumes.
export async function getCodexPackageLocations(kind: keyof typeof packages): Promise<string[]> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return [];

  const { name, publisherId } = packages[kind];
  const locations = await runProcessProbe({
    command: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
      `Get-AppxPackage -Name '${name}'`,
      `| Where-Object PublisherId -eq '${publisherId}'`,
      '| Sort-Object { [version]$_.Version } -Descending',
      '| Select-Object -ExpandProperty InstallLocation',
    ].join(' ')],
    cwd: systemRoot,
    env: process.env,
  });
  return locations?.split(/\r?\n/u).filter(location => path.win32.isAbsolute(location)) ?? [];
}
