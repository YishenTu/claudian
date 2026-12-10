// @test-ci {"native":true}
import { spawn as spawnProcess } from 'node:child_process';

import spawn from 'cross-spawn';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { CodexRuntimeContext } from '@/providers/codex/runtime/CodexRuntimeContext';
import {
  formatCodexWorkspaceDependencies,
  resolveCodexWorkspaceDependencies,
} from '@/providers/codex/runtime/CodexWorkspaceDependencyResolver';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

function createRuntimeBundle(home: string, platform: NodeJS.Platform = process.platform): string {
  const runtimeRoot = path.join(
    home,
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
  );
  writeRuntimeBundle(runtimeRoot, platform);
  return runtimeRoot;
}

function writeRuntimeBundle(runtimeRoot: string, platform: NodeJS.Platform): void {
  const dependenciesRoot = path.join(runtimeRoot, 'dependencies');

  fs.mkdirSync(path.join(dependenciesRoot, 'node', 'bin'), { recursive: true });
  fs.mkdirSync(
    path.join(dependenciesRoot, 'node', 'node_modules', '@oai', 'artifact-tool'),
    { recursive: true },
  );
  fs.mkdirSync(path.join(dependenciesRoot, 'python', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dependenciesRoot, 'bin', 'override'), { recursive: true });
  fs.mkdirSync(path.join(dependenciesRoot, 'bin', 'fallback'), { recursive: true });

  fs.writeFileSync(path.join(runtimeRoot, 'runtime.json'), JSON.stringify({
    bundleFormatVersion: 2,
    bundleVersion: '26.715.12143',
    targetPlatform: platform,
  }));
  fs.writeFileSync(path.join(dependenciesRoot, 'node', 'bin', 'node'), '');
  fs.writeFileSync(path.join(dependenciesRoot, 'python', 'bin', platform === 'win32' ? 'python.exe' : 'python3'), '');
  fs.writeFileSync(path.join(dependenciesRoot, 'bin', 'fallback', 'git'), '');
  fs.writeFileSync(path.join(dependenciesRoot, 'bin', 'fallback', 'pnpm'), '');
  fs.writeFileSync(
    path.join(dependenciesRoot, 'node', 'node_modules', '@oai', 'artifact-tool', 'package.json'),
    JSON.stringify({ version: '2.8.24' }),
  );
}

function createHostRuntimeContext(
  home: string,
  env: Record<string, string> = { HOME: home },
): CodexRuntimeContext {
  const target = {
    method: process.platform === 'win32' ? 'native-windows' as const : 'host-native' as const,
    platformFamily: process.platform === 'win32' ? 'windows' as const : 'unix' as const,
    platformOs: process.platform === 'win32' ? 'windows' as const : process.platform === 'darwin' ? 'macos' as const : 'linux' as const,
  };

  return {
    launchSpec: {
      target,
      command: 'codex',
      args: [],
      spawnCwd: '/vault',
      targetCwd: '/vault',
      env,
      pathMapper: {
        target,
        toTargetPath: value => value,
        toHostPath: value => value,
      },
    },
    initializeResult: {
      userAgent: 'test',
      codexHome: path.join(home, '.codex'),
      platformFamily: target.platformFamily,
      platformOs: target.platformOs,
    },
    codexHomeTarget: path.join(home, '.codex'),
    sessionsDirHost: path.join(home, '.codex', 'sessions'),
  };
}

const windowsHome = 'C:\\Users\\tester';

function createWindowsRuntimeContext(targetRoot: string, hostRoot: string): CodexRuntimeContext {
  const context = createHostRuntimeContext(hostRoot, { USERPROFILE: windowsHome });
  const target = { method: 'native-windows', platformFamily: 'windows', platformOs: 'windows' } as const;
  context.launchSpec.target = target;
  context.launchSpec.pathMapper = {
    target,
    toTargetPath: value => value,
    toHostPath: value => value.startsWith(targetRoot + '\\')
      ? path.join(hostRoot, ...path.win32.relative(targetRoot, value).split('\\'))
      : null,
  };
  return context;
}

describe('CodexWorkspaceDependencyResolver', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.stubEnv('SystemRoot', process.env.SystemRoot ?? 'C:\\Windows');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-codex-runtime-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('resolves and describes the validated primary runtime bundle', async () => {
    const runtimeRoot = createRuntimeBundle(tempDir);

    const result = await resolveCodexWorkspaceDependencies(
      createHostRuntimeContext(tempDir),
    );

    expect(result).toEqual(expect.objectContaining({
      bundleVersion: '26.715.12143',
      artifactToolVersion: '2.8.24',
      runtimeRoot,
      nodeExecutable: path.join(runtimeRoot, 'dependencies', 'node', 'bin', 'node'),
      nodePackages: path.join(runtimeRoot, 'dependencies', 'node', 'node_modules'),
      pythonExecutable: path.join(runtimeRoot, 'dependencies', 'python', 'bin', process.platform === 'win32' ? 'python.exe' : 'python3'),
      pythonPackages: path.join(runtimeRoot, 'dependencies', 'python'),
      gitExecutable: path.join(runtimeRoot, 'dependencies', 'bin', 'fallback', 'git'),
      pnpmExecutable: path.join(runtimeRoot, 'dependencies', 'bin', 'fallback', 'pnpm'),
    }));

    expect(spawn).not.toHaveBeenCalled();
    expect(formatCodexWorkspaceDependencies(result!)).toContain(
      `- Node.js packages: \`${path.join(runtimeRoot, 'dependencies', 'node', 'node_modules')}\``,
    );
  });

  it('prefers an explicitly configured dependency root', async () => {
    const defaultHome = path.join(tempDir, 'default-home');
    const explicitHome = path.join(tempDir, 'explicit-home');
    createRuntimeBundle(defaultHome);
    const explicitRuntimeRoot = createRuntimeBundle(explicitHome);
    const explicitDependencies = path.join(explicitRuntimeRoot, 'dependencies');

    const result = await resolveCodexWorkspaceDependencies(createHostRuntimeContext(
      defaultHome,
      {
        HOME: defaultHome,
        CODEX_RUNTIME_DEPENDENCIES: explicitDependencies,
      },
    ));

    expect(result?.runtimeRoot).toBe(explicitRuntimeRoot);
  });

  it('resolves Windows executable names through the target-to-host filesystem mapping', async () => {
    const runtimeRoot = createRuntimeBundle(tempDir, 'win32');
    const targetRoot = 'C:\\Users\\tester\\.cache\\codex-runtimes\\codex-primary-runtime';
    const context = createWindowsRuntimeContext(targetRoot, runtimeRoot);
    context.launchSpec.env.CODEX_RUNTIME_DEPENDENCIES = `${targetRoot}\\dependencies`;

    const result = await resolveCodexWorkspaceDependencies(context);

    expect(result?.runtimeRoot).toBe(targetRoot);
    expect(spawn).not.toHaveBeenCalled();
    expect(result?.pythonExecutable).toBe(`${targetRoot}\\dependencies\\python\\bin\\python.exe`);
  });

  // Windows PowerShell cold start can exceed Vitest's five-second default on CI.
  it('selects the newest valid OpenAI runtime from registered Windows packages', { timeout: 30_000 }, async () => {
    const windowsApps = String.raw`D:\Program Files\WindowsApps`;
    const context = createWindowsRuntimeContext(windowsApps, tempDir);
    function registration(version: string, publisherId = '3k8sg7r9htsxt') {
      const name = `OpenAI.CodexPrimaryRuntime.v${version.replaceAll('.', '-')}`;
      const folder = `${name}_${version}_x64__${publisherId}`;
      writeRuntimeBundle(path.join(tempDir, folder), 'win32');
      return {
        Name: name,
        PublisherId: publisherId,
        Version: version,
        InstallLocation: path.win32.join(windowsApps, folder),
      };
    }

    const older = registration('26.9.100.0');
    const newestValid = registration('26.1123.915.0');
    const incomplete = registration('26.1201.100.0');
    const otherPublisher = registration('26.1202.100.0', 'anotherpublisher');
    fs.unlinkSync(path.join(tempDir, path.win32.basename(incomplete.InstallLocation), 'runtime.json'));

    vi.mocked(spawn).mockImplementation((command, args, options) => {
      if (process.platform === 'win32' && Array.isArray(args)) {
        // Substitute the installed package records, leaving the production PowerShell pipeline intact.
        const registrations = [older, otherPublisher, newestValid, incomplete];
        const fixture = 'function Get-AppxPackage($Name) { (ConvertFrom-Json $env:TEST_PACKAGES) | Where-Object Name -like $Name };';
        return spawnProcess(command, [...args.slice(0, -1), fixture + args.at(-1)], {
          ...options,
          env: { ...options?.env, TEST_PACKAGES: JSON.stringify(registrations) },
        });
      }
      // On other hosts, exercise the resolver with the locations a successful query would emit.
      const stdout = [incomplete.InstallLocation, newestValid.InstallLocation, older.InstallLocation, ''].join('\r\n');
      return spawnProcess(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', stdout]);
    });

    const result = await resolveCodexWorkspaceDependencies(context);

    expect(result?.runtimeRoot).toBe(newestValid.InstallLocation);
    expect(result?.artifactToolVersion).toBe('2.8.24');
    expect(spawn).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      expect.arrayContaining([expect.stringMatching(/Get-AppxPackage .*OpenAI\.CodexPrimaryRuntime\*/u)]),
      expect.anything(),
    );
  });

  it('does not expose a partial bundle without artifact-tool', async () => {
    const runtimeRoot = createRuntimeBundle(tempDir, 'win32');
    const context = createWindowsRuntimeContext(windowsHome, tempDir);
    fs.rmSync(
      path.join(runtimeRoot, 'dependencies', 'node', 'node_modules', '@oai', 'artifact-tool'),
      { recursive: true },
    );
    // No registered packages: the query succeeds and writes nothing.
    const query = vi.mocked(spawn).mockImplementationOnce(() => spawnProcess(process.execPath, ['-e', '']));

    await expect(resolveCodexWorkspaceDependencies(context)).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.results[0]?.value?.exitCode).toBe(0);
  });

  it('returns target paths while validating mapped host paths for WSL', async () => {
    const runtimeRoot = createRuntimeBundle(tempDir, 'linux');
    const targetHome = '/home/tester';
    const targetRuntimeRoot = `${targetHome}/.cache/codex-runtimes/codex-primary-runtime`;
    const context = createHostRuntimeContext(tempDir) as CodexRuntimeContext;
    context.launchSpec.target = {
      method: 'wsl',
      platformFamily: 'unix',
      platformOs: 'linux',
      distroName: 'Ubuntu',
    };
    context.launchSpec.pathMapper.target = context.launchSpec.target;
    context.launchSpec.pathMapper.toHostPath = value => value.replace(targetRuntimeRoot, runtimeRoot);
    context.launchSpec.pathMapper.toTargetPath = value => value.replace(runtimeRoot, targetRuntimeRoot);
    context.launchSpec.env = {};
    context.initializeResult = {
      userAgent: 'test',
      codexHome: `${targetHome}/.codex`,
      platformFamily: 'unix',
      platformOs: 'linux',
    };
    context.codexHomeTarget = `${targetHome}/.codex`;
    fs.writeFileSync(path.join(runtimeRoot, 'runtime.json'), JSON.stringify({
      bundleFormatVersion: 2,
      bundleVersion: '26.715.12143',
      targetPlatform: 'linux',
    }));

    const result = await resolveCodexWorkspaceDependencies(context);

    expect(result?.runtimeRoot).toBe(targetRuntimeRoot);
    expect(result?.nodePackages).toBe(`${targetRuntimeRoot}/dependencies/node/node_modules`);
  });
});
