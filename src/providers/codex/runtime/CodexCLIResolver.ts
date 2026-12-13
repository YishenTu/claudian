import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { findBinaryInDirectories, findCLIBinaryPath, isExistingFile } from '@/core/process/cliBinaryLocator';
import { isWindowsStyleCLIReference, parsePathEntries } from '@/core/process/cliPath';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import { runProcessProbe } from '@/core/process/ProcessProbe';
import { CachedProviderCLIResolver } from '@/core/providers/cli/CachedProviderCLIResolver';
import { parseCLIVersion } from '@/core/providers/cli/CLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';
import { expandHomePath } from '@/utils/path';
import { stripSurroundingQuotes } from '@/utils/strings';

import { getCodexProviderSettings } from '../settings';
import { getCodexPackageLocations } from './codexWindowsPackages';

const PACKAGE_HIT_TTL_MS = 10 * 60_000;
const PACKAGE_MISS_TTL_MS = 5 * 60_000;

type DesktopPackageLookup =
  | { phase: 'idle' }
  | { phase: 'probing'; probe: Promise<string | null> }
  | { phase: 'resolved'; command: string | null; expiresAt: number };

export class CodexCLIResolver {
  private desktopPackage: DesktopPackageLookup = { phase: 'idle' };
  private readonly resolver = new CachedProviderCLIResolver({
    binaryName: 'codex',
    findBinaryPath: findPreferredCodexBinaryPath,
    getSettingsProjection: (settings) => {
      const providerSettings = getCodexProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, 'codex'),
      };
    },
    providerId: 'codex',
    resolve: (context, resolveDefault) => context.resolutionInputs?.method === 'wsl'
      ? resolveCodexWSLCLIPath(context.hostnamePath)
      : resolveDefault(),
    // Native Windows runtimes can move without a settings change; retry missing installs too.
    shouldCache: (result, context) => result !== null && context.resolutionInputs?.method !== 'native-windows',
  });

  resolveFromSettings(
    settings: Record<string, unknown>,
    context: ProviderCLIResolutionContext = {},
  ): string | null | Promise<string | null> {
    const resolve = (target: ExecutionTarget) => {
      const preferred = this.resolver.resolveFromSettings(settings, { ...target });
      if (preferred || target.method !== 'native-windows') return preferred;
      return this.resolveDesktopPackage().then(command => command ?? findWindowsCodexFallback());
    };
    if (context.executionTarget) return resolve(context.executionTarget);
    return resolveExecutionTargetAsync({ settings: getCodexProviderSettings(settings) }).then(resolve);
  }

  reset(): void {
    this.resolver.reset();
    this.desktopPackage = { phase: 'idle' };
  }

  // Share the expensive probes across turns. A Store update can leave the old directory intact,
  // so recheck registration periodically even when the executable still exists.
  private async resolveDesktopPackage(): Promise<string | null> {
    const cached = this.desktopPackage;
    if (cached.phase === 'probing') return cached.probe;
    if (cached.phase === 'resolved' && Date.now() < cached.expiresAt
      && (!cached.command || isCompleteWindowsCodexRuntimeDir(path.dirname(cached.command)))) {
      return cached.command;
    }

    const probing = { phase: 'probing' as const, probe: findRegisteredWindowsCodexBinary().catch(() => null) };
    this.desktopPackage = probing;
    const command = await probing.probe;
    if (this.desktopPackage === probing) {
      const ttl = command ? PACKAGE_HIT_TTL_MS : PACKAGE_MISS_TTL_MS;
      this.desktopPackage = { phase: 'resolved', command, expiresAt: Date.now() + ttl };
    }
    return command;
  }
}

// Windows desktop discovery needs an asynchronous package query after these checks.
function findPreferredCodexBinaryPath(additionalPath?: string): string | null {
  const windows = process.platform === 'win32';
  const binaryNames = windows ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  const explicit = findBinaryInDirectories(parsePathEntries(additionalPath), binaryNames);
  if (explicit) return explicit;

  const installDir = windows && process.env.CODEX_INSTALL_DIR?.trim();
  if (installDir) {
    const dir = expandHomePath(stripSurroundingQuotes(installDir));
    if (isCompleteWindowsCodexRuntimeDir(dir)) return path.join(dir, 'codex.exe');
  }

  const inherited = findBinaryInDirectories(parsePathEntries(process.env.PATH), binaryNames);
  if (inherited) return inherited;

  if (windows) {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) return null;
    const dir = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin');
    return isCompleteWindowsCodexRuntimeDir(dir) ? path.join(dir, 'codex.exe') : null;
  }

  return findBinaryInDirectories(getPreferredUnixCodexBinaryDirs(), binaryNames)
    ?? findCLIBinaryPath('codex', additionalPath);
}

function getPreferredUnixCodexBinaryDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();

  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources'),
      '/Applications/Codex.app/Contents/Resources',
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'MacOS'),
      '/Applications/Codex.app/Contents/MacOS',
      path.join(home, '.local', 'bin'),
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources'),
      '/Applications/ChatGPT.app/Contents/Resources',
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS'),
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    ];
  }

  return [path.join(home, '.local', 'bin')];
}

async function findRegisteredWindowsCodexBinary(): Promise<string | null> {
  for (const location of await getCodexPackageLocations('desktop')) {
    const dir = path.join(location, 'app', 'resources');
    if (!isCompleteWindowsCodexRuntimeDir(dir)) continue;
    const command = path.join(dir, 'codex.exe');
    // A visible WindowsApps executable can still be denied permission to launch.
    const version = await runProcessProbe({ command, args: ['--version'], cwd: process.cwd(), env: process.env });
    if (parseCLIVersion(version)) return command;
  }
  return null;
}

function findWindowsCodexFallback(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const dir = findNewestExtractedRuntimeDir(path.join(localAppData, 'OpenAI', 'Codex', 'bin'));
    if (dir) return path.join(dir, 'codex.exe');
  }
  return findCLIBinaryPath('codex', undefined, 'win32');
}

function findNewestExtractedRuntimeDir(runtimeRoot: string): string | null {
  try {
    const candidates = fs.readdirSync(runtimeRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(runtimeRoot, entry.name))
      .filter(isCompleteWindowsCodexRuntimeDir)
      // Executable timestamps are a freshness heuristic, not an app-owned active-version marker.
      .map(dir => ({ dir, mtime: getCodexBinaryMtime(dir) }))
      .sort((left, right) => right.mtime - left.mtime
        || (left.dir < right.dir ? -1 : left.dir > right.dir ? 1 : 0));
    return candidates[0]?.dir ?? null;
  } catch {
    return null;
  }
}

function isCompleteWindowsCodexRuntimeDir(dir: string): boolean {
  return isExistingFile(path.join(dir, 'codex.exe'))
    && isExistingFile(path.join(dir, 'codex-code-mode-host.exe'));
}

function getCodexBinaryMtime(dir: string): number {
  try {
    return fs.statSync(path.join(dir, 'codex.exe')).mtimeMs;
  } catch {
    return 0;
  }
}

function resolveCodexWSLCLIPath(hostnamePath: string | undefined): string {
  const configuredCommand = stripSurroundingQuotes((hostnamePath ?? '').trim());
  return configuredCommand && !isWindowsStyleCLIReference(configuredCommand) ? configuredCommand : 'codex';
}
