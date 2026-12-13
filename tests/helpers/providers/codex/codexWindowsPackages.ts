import { spawn, type SpawnOptions } from 'node:child_process';

interface Registration {
  Name: string;
  PublisherId: string;
  Version: string;
  InstallLocation: string;
}

// Capture the host before locator tests emulate Windows on other platforms.
const windowsHost = process.platform === 'win32';

export function packageQueryFixture(registrations: Registration[], expectedMatches: Registration[]) {
  return (command: string, args?: readonly string[], options?: SpawnOptions) => {
    if (windowsHost && args) {
      // Substitute only the package records so Windows exercises the production PowerShell pipeline.
      const fixture = 'function Get-AppxPackage($Name) { (ConvertFrom-Json $env:TEST_PACKAGES) | Where-Object Name -like $Name };';
      return spawn(command, [...args.slice(0, -1), fixture + args.at(-1)], {
        ...options,
        env: { ...options?.env, TEST_PACKAGES: JSON.stringify(registrations) },
      });
    }
    const stdout = expectedMatches.map(record => record.InstallLocation + '\r\n').join('');
    return spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', stdout]);
  };
}
