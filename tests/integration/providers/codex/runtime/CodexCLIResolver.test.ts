// @test-ci {"native":true}
import '@test/helpers/nativeProcessProbe';

import { spawn as spawnProcess } from 'node:child_process';

import { packageQueryFixture } from '@test/helpers/providers/codex/codexWindowsPackages';
import { testClock, testDate } from '@test/helpers/testClock';
import spawn from 'cross-spawn';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getInstallationKey as getHostnameKey } from '@/core/device/InstallationKey';
import { CodexCLIResolver } from '@/providers/codex/runtime/CodexCLIResolver';

const mockFS = await import('fs');

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

describe('CodexCLIResolver', () => {
  let tempDir: string;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const originalEnvironment = {
    CODEX_INSTALL_DIR: process.env.CODEX_INSTALL_DIR,
    HOME: process.env.HOME,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    PATH: process.env.PATH,
    USERPROFILE: process.env.USERPROFILE,
  };

  function restoreEnvironmentVariable(
    name: keyof typeof originalEnvironment,
  ): void {
    const value = originalEnvironment[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  function resolveOnPlatform(platform: NodeJS.Platform, additionalPath = '') {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    return new CodexCLIResolver().resolveFromSettings({
      sharedEnvironmentVariables: additionalPath ? `PATH=${additionalPath}` : '',
    });
  }

  function createCompleteWindowsCodexRuntime(dir: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const cliPath = path.join(dir, 'codex.exe');
    fs.writeFileSync(cliPath, '', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'codex-code-mode-host.exe'), '', { mode: 0o755 });
    return cliPath;
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-resolver-'));
    process.env.PATH = '';
    vi.stubEnv('SystemRoot', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(spawn).mockReset();
    Object.defineProperty(process, 'platform', originalPlatform);
    restoreEnvironmentVariable('CODEX_INSTALL_DIR');
    restoreEnvironmentVariable('HOME');
    restoreEnvironmentVariable('LOCALAPPDATA');
    restoreEnvironmentVariable('PATH');
    restoreEnvironmentVariable('USERPROFILE');
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('finds a codex executable on PATH', async () => {
    const pathDir = path.join(tempDir, 'bin');
    const pathBinary = path.join(pathDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(pathBinary, '', { mode: 0o755 });

    expect(await resolveOnPlatform(process.platform, pathDir)).toBe(pathBinary);
  });

  it('finds a Windows codex.cmd shim on PATH', async () => {
    const pathDir = path.join(tempDir, 'bin');
    const pathBinary = path.join(pathDir, 'codex.cmd');
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(pathBinary, '', { mode: 0o755 });

    expect(await resolveOnPlatform('win32', pathDir)).toBe(pathBinary);
  });

  it('finds a complete Codex install from CODEX_INSTALL_DIR on Windows', async () => {
    const installDir = path.join(tempDir, 'custom-codex-install');
    const cliPath = createCompleteWindowsCodexRuntime(installDir);
    process.env.CODEX_INSTALL_DIR = installDir;
    process.env.LOCALAPPDATA = path.join(tempDir, 'empty-local-app-data');

    expect(await resolveOnPlatform('win32')).toBe(cliPath);
  });

  it('finds the default standalone Codex install on Windows', async () => {
    process.env.LOCALAPPDATA = tempDir;
    delete process.env.CODEX_INSTALL_DIR;
    const installDir = path.join(tempDir, 'Programs', 'OpenAI', 'Codex', 'bin');
    const cliPath = createCompleteWindowsCodexRuntime(installDir);

    expect(await resolveOnPlatform('win32')).toBe(cliPath);
  });

  it('finds the newest complete Codex desktop runtime on Windows', async () => {
    process.env.LOCALAPPDATA = tempDir;
    delete process.env.CODEX_INSTALL_DIR;
    const runtimeRoot = path.join(tempDir, 'OpenAI', 'Codex', 'bin');
    const olderCompleteDir = path.join(runtimeRoot, 'older-complete-runtime');
    const olderCompleteCliPath = createCompleteWindowsCodexRuntime(olderCompleteDir);
    const newerCompleteDir = path.join(runtimeRoot, 'newer-complete-runtime');
    const newerCompleteCliPath = createCompleteWindowsCodexRuntime(newerCompleteDir);
    const incompleteDir = path.join(runtimeRoot, 'newer-incomplete-runtime');
    fs.mkdirSync(incompleteDir, { recursive: true });
    const incompleteCliPath = path.join(incompleteDir, 'codex.exe');
    fs.writeFileSync(incompleteCliPath, '', { mode: 0o755 });
    const older = testDate({ days: -1 });
    const newer = testDate();
    const newest = testDate({ days: 1 });
    fs.utimesSync(olderCompleteCliPath, older, older);
    fs.utimesSync(newerCompleteCliPath, newer, newer);
    fs.utimesSync(incompleteCliPath, newest, newest);

    expect(await resolveOnPlatform('win32')).toBe(newerCompleteCliPath);
  });

  it('breaks equal desktop runtime timestamps by path regardless of directory enumeration order', async () => {
    process.env.LOCALAPPDATA = tempDir;
    delete process.env.CODEX_INSTALL_DIR;
    const root = path.join(tempDir, 'OpenAI', 'Codex', 'bin');
    const first = createCompleteWindowsCodexRuntime(path.join(root, 'aaa'));
    const second = createCompleteWindowsCodexRuntime(path.join(root, 'bbb'));
    const timestamp = testDate();
    fs.utimesSync(first, timestamp, timestamp);
    fs.utimesSync(second, timestamp, timestamp);
    const entries = fs.readdirSync(root, { withFileTypes: true });
    entries.sort((left, right) => right.name.localeCompare(left.name));
    vi.spyOn(mockFS, 'readdirSync').mockReturnValueOnce(entries as never);

    expect(await resolveOnPlatform('win32')).toBe(first);
  });

  it('resolves Windows CLI settings, install overrides, inherited PATH, and automatic installs in priority order', async () => {
    vi.stubEnv('SystemRoot', systemRoot);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.LOCALAPPDATA = tempDir;
    const desktop = createCompleteWindowsCodexRuntime(path.join(tempDir, 'OpenAI', 'Codex', 'bin', 'hash'));
    const standalone = createCompleteWindowsCodexRuntime(path.join(tempDir, 'Programs', 'OpenAI', 'Codex', 'bin'));
    const overrideDir = path.join(tempDir, 'install override');
    const override = createCompleteWindowsCodexRuntime(overrideDir);
    process.env.CODEX_INSTALL_DIR = `"${overrideDir}"`;
    const firstPathDir = path.join(tempDir, 'npm');
    const secondPathDir = path.join(tempDir, 'other-cli');
    fs.mkdirSync(firstPathDir);
    fs.mkdirSync(secondPathDir);
    const firstPathBinary = path.join(firstPathDir, 'codex.cmd');
    const secondPathBinary = path.join(secondPathDir, 'codex.exe');
    fs.writeFileSync(firstPathBinary, '', { mode: 0o755 });
    fs.writeFileSync(secondPathBinary, '', { mode: 0o755 });
    process.env.PATH = `"${path.join(tempDir, 'missing')}";"${firstPathDir}";"${secondPathDir}"`;
    const explicitDir = path.join(tempDir, 'my tools');
    fs.mkdirSync(explicitDir);
    const shim = path.join(explicitDir, 'codex.cmd');
    fs.writeFileSync(shim, '', { mode: 0o755 });
    const configured = path.join(tempDir, 'configured.exe');
    fs.writeFileSync(configured, '', { mode: 0o755 });
    const runtimePath = `"${path.join(tempDir, 'missing')}";"${explicitDir}"`;

    expect(resolveCodexCLIPath(configured, `PATH='${runtimePath}'`, { method: 'native-windows' })).toBe(configured);
    expect(resolveCodexCLIPath('', `PATH='${runtimePath}'`, { method: 'native-windows' })).toBe(shim);
    expect(resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(override);

    // An incomplete install override must not hide the user's PATH installation.
    fs.unlinkSync(path.join(overrideDir, 'codex-code-mode-host.exe'));
    expect(resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(firstPathBinary);
    process.env.PATH = `${secondPathDir};${firstPathDir}`;
    expect(resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(secondPathBinary);

    process.env.PATH = path.join(tempDir, 'missing');
    expect(resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(standalone);
    expect(spawn).not.toHaveBeenCalled();
    fs.unlinkSync(standalone);
    vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('PowerShell unavailable'); });
    expect(await resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(desktop);
  });

  function windowsDesktop() {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('SystemRoot', systemRoot);
    process.env.LOCALAPPDATA = tempDir;
    delete process.env.CODEX_INSTALL_DIR;
    const extracted = createCompleteWindowsCodexRuntime(path.join(tempDir, 'OpenAI', 'Codex', 'bin', 'hash'));
    const resolver = new CodexCLIResolver();
    const resolve = () => resolver.resolveFromSettings({}, {
      executionTarget: { method: 'native-windows', platformFamily: 'windows', platformOs: 'windows' },
    });
    return { extracted, resolver, resolve };
  }

  function desktopRegistration(version: string, publisherId = '2p2nqsd0c76g0', name = 'OpenAI.Codex') {
    const folder = `${name}_${version}_x64__${publisherId}`;
    const installLocation = path.join(tempDir, 'Program Files', 'WindowsApps', folder);
    const command = createCompleteWindowsCodexRuntime(path.join(installLocation, 'app', 'resources'));
    return { Name: name, PublisherId: publisherId, Version: version, InstallLocation: installLocation, command };
  }

  function codexVersion() {
    return spawnProcess(process.execPath, ['-e', 'process.stdout.write("codex-cli 0.174.0-alpha.17")']);
  }

  it('selects the newest usable registered desktop package ahead of an extracted copy', async () => {
    const { resolve, resolver, extracted } = windowsDesktop();
    const older = desktopRegistration('26.9.100.0');
    const current = desktopRegistration('26.1201.5006.0');
    const denied = desktopRegistration('26.1202.100.0');
    const unrelated = desktopRegistration('26.1203.100.0', current.PublisherId, 'OpenAI.CodexPrimaryRuntime.v1');
    const otherPublisher = desktopRegistration('26.1204.100.0', 'anotherpublisher');
    const query = packageQueryFixture([older, otherPublisher, unrelated, denied, current], [denied, current, older]);
    vi.mocked(spawn).mockImplementation((command, args, options) => {
      if (command === denied.command) throw new Error('Access denied');
      if (args?.[0] === '--version') return codexVersion();
      return query(command, args, options);
    });

    expect(await resolve()).toBe(current.command);
    expect(spawn).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      expect.arrayContaining([expect.stringMatching(/Get-AppxPackage -Name 'OpenAI\.Codex'.*PublisherId -eq '2p2nqsd0c76g0'/u)]),
      expect.anything(),
    );
    expect(spawn).toHaveBeenCalledWith(current.command, ['--version'], expect.anything());

    // When the denied package is the only complete one, retain the extracted fallback.
    fs.unlinkSync(current.command);
    fs.unlinkSync(older.command);
    resolver.reset();
    expect(await resolve()).toBe(extracted);
  });

  it('shares desktop probes across concurrent and repeated resolutions, then refreshes the registration', async () => {
    const { resolve, resolver, extracted } = windowsDesktop();
    const clock = testClock();
    vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
    const first = desktopRegistration('26.1201.5006.0');
    const next = desktopRegistration('26.1202.100.0');
    let registration = first;
    vi.mocked(spawn).mockImplementation((_command, args) => {
      if (args?.[0] === '--version') return codexVersion();
      return spawnProcess(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', registration.InstallLocation]);
    });

    expect(await Promise.all([resolve(), resolve()])).toEqual([first.command, first.command]);
    expect(spawn).toHaveBeenCalledTimes(2);
    registration = next;
    clock.advance({ minutes: 9 });
    expect(await resolve()).toBe(first.command);
    expect(spawn).toHaveBeenCalledTimes(2);
    const standalone = createCompleteWindowsCodexRuntime(path.join(tempDir, 'Programs', 'OpenAI', 'Codex', 'bin'));
    expect(await resolve()).toBe(standalone);
    fs.unlinkSync(standalone);
    expect(spawn).toHaveBeenCalledTimes(2);
    clock.advance({ minutes: 1 });
    expect(await resolve()).toBe(next.command);
    expect(spawn).toHaveBeenCalledTimes(4);

    fs.unlinkSync(path.join(path.dirname(next.command), 'codex-code-mode-host.exe'));
    expect(await resolve()).toBe(extracted);
    expect(spawn).toHaveBeenCalledTimes(5);
    registration = first;
    clock.advance({ minutes: 4 });
    expect(await resolve()).toBe(extracted);
    clock.advance({ minutes: 1 });
    expect(await resolve()).toBe(first.command);

    createCompleteWindowsCodexRuntime(path.dirname(next.command));
    registration = next;
    resolver.reset();
    expect(await resolve()).toBe(next.command);
  });

  it.each(['darwin', 'linux'] as const)('prefers inherited PATH over automatic %s installations', async (platform) => {
    // A POSIX PATH cannot contain the drive colon of a Windows temporary directory.
    // Model only the filesystem boundary while retaining the real PATH parsing and lookup order.
    process.env.HOME = '/mock/home';
    const automaticDir = platform === 'darwin'
      ? path.join('/mock/home', 'Applications', 'Codex.app', 'Contents', 'Resources')
      : path.join('/mock/home', '.local', 'bin');
    const pathDir = '/mock/chosen-cli';
    const pathBinary = path.join(pathDir, 'codex');
    const nativeFile = path.join(tempDir, 'codex');
    fs.writeFileSync(nativeFile, '', { mode: 0o755 });
    const fileStat = fs.statSync(nativeFile);
    vi.spyOn(mockFS, 'statSync').mockImplementation(candidate => {
      if ([pathBinary, path.join(automaticDir, 'codex')].includes(path.normalize(String(candidate)))) return fileStat;
      throw Object.assign(new Error('No fixture'), { code: 'ENOENT' });
    });
    // This case supplies virtual files; real execute-permission behavior has filesystem integration coverage.
    vi.spyOn(mockFS, 'accessSync').mockImplementation(() => undefined);
    process.env.PATH = pathDir;

    expect(await resolveOnPlatform(platform)).toBe(pathBinary);
    process.env.PATH = '';
    expect(await resolveOnPlatform(platform)).toBe(path.join(automaticDir, 'codex'));
  });

  it('falls back from an incomplete install override to a complete desktop runtime', async () => {
    process.env.LOCALAPPDATA = tempDir;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const override = path.join(tempDir, 'incomplete');
    fs.mkdirSync(override);
    fs.writeFileSync(path.join(override, 'codex.exe'), '', { mode: 0o755 });
    process.env.CODEX_INSTALL_DIR = override;
    const desktop = createCompleteWindowsCodexRuntime(
      path.join(tempDir, 'OpenAI', 'Codex', 'bin', 'hash'),
    );

    expect(await resolveCodexCLIPath('', '', { method: 'native-windows' })).toBe(desktop);
  });

  it('prefers the macOS Codex app bundle over the ChatGPT app fallback', async () => {
    process.env.HOME = tempDir;
    const appDir = path.join(tempDir, 'Applications', 'Codex.app', 'Contents', 'Resources');
    const appBinary = path.join(appDir, 'codex');
    const chatGptAppDir = path.join(
      tempDir,
      'Applications',
      'ChatGPT.app',
      'Contents',
      'Resources',
    );
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(chatGptAppDir, { recursive: true });
    fs.writeFileSync(appBinary, '', { mode: 0o755 });
    fs.writeFileSync(path.join(chatGptAppDir, 'codex'), '', { mode: 0o755 });

    expect(await resolveOnPlatform('darwin')).toBe(appBinary);
  });

  it('falls back to the unified macOS ChatGPT app bundle', async () => {
    process.env.HOME = tempDir;
    const appDir = path.join(tempDir, 'Applications', 'ChatGPT.app', 'Contents', 'Resources');
    const appBinary = path.join(appDir, 'codex');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(appBinary, '', { mode: 0o755 });

    expect(await resolveOnPlatform('darwin')).toBe(appBinary);
  });

  it('prefers a user-local Codex binary over the ChatGPT app fallback', async () => {
    process.env.HOME = tempDir;
    const localDir = path.join(tempDir, '.local', 'bin');
    const localBinary = path.join(localDir, 'codex');
    const appDir = path.join(tempDir, 'Applications', 'ChatGPT.app', 'Contents', 'Resources');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(localBinary, '', { mode: 0o755 });
    fs.writeFileSync(path.join(appDir, 'codex'), '', { mode: 0o755 });

    expect(await resolveOnPlatform('darwin')).toBe(localBinary);
  });

  it('honors an explicit runtime PATH before preferred macOS Codex locations', async () => {
    process.env.HOME = tempDir;
    const explicitDir = path.join(tempDir, 'explicit-bin');
    const explicitBinary = path.join(explicitDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    const appDir = path.join(tempDir, 'Applications', 'Codex.app', 'Contents', 'Resources');
    fs.mkdirSync(explicitDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(explicitBinary, '', { mode: 0o755 });
    fs.writeFileSync(path.join(appDir, 'codex'), '', { mode: 0o755 });

    expect(await resolveOnPlatform(process.platform, explicitDir)).toBe(explicitBinary);
  });

  it('prefers a user-local Codex binary before generic Unix PATH auto-detection', async () => {
    process.env.HOME = tempDir;
    const localDir = path.join(tempDir, '.local', 'bin');
    const localBinary = path.join(localDir, 'codex');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(localBinary, '', { mode: 0o755 });

    expect(await resolveOnPlatform('linux')).toBe(localBinary);
  });

  it('resolves a configured path for this host', () => {
    const hostnamePath = path.join(tempDir, 'hostname-codex');
    fs.writeFileSync(hostnamePath, '', { mode: 0o755 });

    expect(resolveCodexCLIPath(hostnamePath, '')).toBe(hostnamePath);
  });

  it('falls back to PATH lookup when no configured file exists', () => {
    const pathDir = path.join(tempDir, 'bin');
    const pathBinary = path.join(pathDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(pathBinary, '', { mode: 0o755 });

    expect(resolveCodexCLIPath('', `PATH=${pathDir}`)).toBe(pathBinary);
  });

  it('uses the configured Linux command directly in WSL mode', () => {
    expect(resolveCodexCLIPath(
      'codex',
      '',
      { method: 'wsl' },
    )).toBe('codex');
  });

  it('strips matching surrounding quotes from configured Linux commands in WSL mode', () => {
    expect(resolveCodexCLIPath(
      '"/home/user/my tools/codex"',
      '',
      { method: 'wsl' },
    )).toBe('/home/user/my tools/codex');
    expect(resolveCodexCLIPath(
      "'/home/user/codex'",
      '',
      { method: 'wsl' },
    )).toBe('/home/user/codex');
  });

  it('keeps Linux-side home and environment references literal in WSL mode', () => {
    const originalRoot = process.env.TEST_WSL_CODEX_ROOT;
    process.env.TEST_WSL_CODEX_ROOT = 'C:\\host-tools';
    try {
      expect(resolveCodexCLIPath(
        '"~/tools/codex"',
        '',
        { method: 'wsl' },
      )).toBe('~/tools/codex');
      expect(resolveCodexCLIPath(
        '"$TEST_WSL_CODEX_ROOT/bin/codex"',
        '',
        { method: 'wsl' },
      )).toBe('$TEST_WSL_CODEX_ROOT/bin/codex');
    } finally {
      if (originalRoot === undefined) {
        delete process.env.TEST_WSL_CODEX_ROOT;
      } else {
        process.env.TEST_WSL_CODEX_ROOT = originalRoot;
      }
    }
  });

  it('falls back to the default Linux command in WSL mode', () => {
    expect(resolveCodexCLIPath(
      '',
      '',
      { method: 'wsl' },
    )).toBe('codex');
  });

  it('ignores a Windows-native CLI path in WSL mode and falls back to the Linux command', () => {
    expect(resolveCodexCLIPath(
      'C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe',
      '',
      { method: 'wsl' },
    )).toBe('codex');
  });

  it('ignores a quoted Windows-native CLI path in WSL mode and uses the default command', () => {
    expect(resolveCodexCLIPath(
      '"C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe"',
      '',
      { method: 'wsl' },
    )).toBe('codex');
  });
});

function resolveCodexCLIPath(
  hostnamePath: string,
  envText: string,
  target: { method: 'host-native' | 'native-windows' | 'wsl' } = { method: 'host-native' },
): string | null | Promise<string | null> {
  return new CodexCLIResolver().resolveFromSettings({
    providerConfigs: { codex: { cliPathsByHost: { [getHostnameKey()]: hostnamePath } } },
    sharedEnvironmentVariables: envText,
  }, { executionTarget: { ...target, platformFamily: 'unix', platformOs: 'linux' } });
}

vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs') }));
