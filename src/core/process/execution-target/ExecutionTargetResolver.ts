import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';

import type {
  ExecutionPlatformFamily,
  ExecutionPlatformOs,
  ExecutionTarget,
} from '@/core/process/execution-target/types';
import { getWSLExecutable } from '@/core/process/execution-target/WSLExecutable';
import type { InstallationSettings } from '@/core/providers/settings/InstallationSettings';

export type ExecutionTargetSettings = InstallationSettings;

export interface ResolveExecutionTargetOptions {
  settings: ExecutionTargetSettings;
  hostPlatform?: NodeJS.Platform;
  hostVaultPath?: string | null;
  /**
   * Replaces the shared default-distro lookup when supplied. A caller that must not block may throw
   * `DefaultWSLDistroPendingError` from it while `getCachedDefaultWSLDistro()` has no answer.
   */
  resolveDefaultWSLDistro?: () => string | undefined;
}

function resolveHostPlatformOs(hostPlatform: NodeJS.Platform): ExecutionPlatformOs {
  if (hostPlatform === 'win32') {
    return 'windows';
  }

  if (hostPlatform === 'darwin') {
    return 'macos';
  }

  return 'linux';
}

export function resolveHostPlatformFamily(hostPlatform: NodeJS.Platform = process.platform): ExecutionPlatformFamily {
  return hostPlatform === 'win32' ? 'windows' : 'unix';
}

export function inferWSLDistroFromWindowsPath(hostPath: string | null | undefined): string | undefined {
  if (!hostPath) {
    return undefined;
  }

  const normalized = hostPath.replace(/\//g, '\\');
  const match = normalized.match(/^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\|$)/i);
  return match?.[1] || undefined;
}

function looksLikeUTF16LE(output: Buffer): boolean {
  const sampleLength = Math.min(output.length - (output.length % 2), 512);
  if (sampleLength < 4) {
    return false;
  }

  let evenNullBytes = 0;
  let oddNullBytes = 0;
  for (let index = 0; index < sampleLength; index += 2) {
    if (output[index] === 0) {
      evenNullBytes += 1;
    }
    if (output[index + 1] === 0) {
      oddNullBytes += 1;
    }
  }

  const bytePairs = sampleLength / 2;
  return oddNullBytes / bytePairs >= 0.2 && oddNullBytes > evenNullBytes * 2;
}

function decodeWSLListOutput(output: string | Buffer): string {
  if (typeof output === 'string') {
    return output;
  }

  const hasUTF16LEBom = output.length >= 2 && output[0] === 0xFF && output[1] === 0xFE;
  if (hasUTF16LEBom || looksLikeUTF16LE(output)) {
    return output.toString('utf16le');
  }

  return output.toString('utf8');
}

export function parseDefaultWSLDistroListOutput(output: string | Buffer): string | undefined {
  const decodedOutput = decodeWSLListOutput(output);
  for (const line of decodedOutput.replace(/\uFEFF/g, '').split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('*')) {
      continue;
    }

    const candidate = trimmed.slice(1).trimStart().split(/\s{2,}/)[0]?.trim();
    if (candidate) {
      return candidate;
    }
  }

  return undefined;
}

const execFileAsync = promisify(execFile);

/** Signals that a non-blocking caller needs the default WSL distro before any lookup has found it. */
export class DefaultWSLDistroPendingError extends Error {
  readonly name = 'DefaultWSLDistroPendingError';
  constructor() { super('The default WSL distro has not been resolved yet.'); }
}

type DefaultWSLDistroState =
  | { phase: 'unknown' }
  | { phase: 'probing'; probe: Promise<string | undefined> }
  | { phase: 'resolved'; distroName: string };

/**
 * The default distro from `wsl.exe --list --verbose`, shared by all callers for the process lifetime and never
 * persisted. Only a found distro is kept, so a failed or empty lookup runs again next time. Runtime-settings commits
 * call `invalidateWSLMachineFacts`, which is when a `wsl --set-default` made outside Claudian is seen.
 */
let defaultWSLDistro: DefaultWSLDistroState = { phase: 'unknown' };
/** Other caches of WSL machine facts (session-tool interop checks) are valid only for the generation they saw. */
let wslMachineFactsGeneration = 0;

/** Drops every cached WSL machine fact: the default distro here, and caches keyed on the generation. */
export function invalidateWSLMachineFacts(): void {
  defaultWSLDistro = { phase: 'unknown' };
  wslMachineFactsGeneration += 1;
}

export function getWSLMachineFactsGeneration(): number {
  return wslMachineFactsGeneration;
}

/**
 * The machine-facts generation a WSL target's distro depends on, or null when an override or the vault path
 * names the distro. Caches derived from a resolved target can key on it to follow default-distro changes.
 */
export function getDefaultWSLDistroDependency(
  settings: ExecutionTargetSettings,
  hostVaultPath?: string | null,
): number | null {
  return settings.wslDistroOverride || inferWSLDistroFromWindowsPath(hostVaultPath) ? null : wslMachineFactsGeneration;
}

/** The default distro if an earlier lookup found it; never starts one. */
function getCachedDefaultWSLDistro(): string | undefined {
  return defaultWSLDistro.phase === 'resolved' ? defaultWSLDistro.distroName : undefined;
}

/** A default-distro source for callers that must not wait: the cached answer, else `DefaultWSLDistroPendingError`. */
export function cachedDefaultWSLDistro(): string {
  const distroName = getCachedDefaultWSLDistro();
  if (!distroName) throw new DefaultWSLDistroPendingError();
  return distroName;
}

/**
 * Waits for the shared default-distro lookup and returns a source that reads the current answer: the cached
 * distro if any; if none, `undefined` (no distro) while the machine facts this lookup settled are still current;
 * otherwise `DefaultWSLDistroPendingError`, because an invalidation since then needs another lookup.
 */
export async function settleDefaultWSLDistro(): Promise<() => string | undefined> {
  const generation = wslMachineFactsGeneration;
  await resolveDefaultWSLDistroAsync();
  return () => {
    const distroName = getCachedDefaultWSLDistro();
    if (!distroName && generation !== wslMachineFactsGeneration) throw new DefaultWSLDistroPendingError();
    return distroName;
  };
}

/** Synchronous callers that run before any asynchronous lookup has answered still block on their own lookup. */
function resolveDefaultWSLDistroName(): string | undefined {
  const cached = getCachedDefaultWSLDistro();
  if (cached) return cached;
  let distroName: string | undefined;
  try {
    const output = execFileSync(getWSLExecutable(), ['--list', '--verbose'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      windowsHide: true,
    });
    distroName = parseDefaultWSLDistroListOutput(output);
  } catch {
    return undefined;
  }
  if (distroName) defaultWSLDistro = { phase: 'resolved', distroName };
  return distroName;
}

/** Concurrent callers share one lookup; a lookup superseded by invalidation answers only its own callers. */
function resolveDefaultWSLDistroAsync(): Promise<string | undefined> {
  if (defaultWSLDistro.phase === 'resolved') return Promise.resolve(defaultWSLDistro.distroName);
  if (defaultWSLDistro.phase === 'probing') return defaultWSLDistro.probe;
  const probing = { phase: 'probing' as const, probe: probeDefaultWSLDistro() };
  defaultWSLDistro = probing;
  void probing.probe.then((distroName) => {
    if (defaultWSLDistro !== probing) return;
    defaultWSLDistro = distroName ? { phase: 'resolved', distroName } : { phase: 'unknown' };
  });
  return probing.probe;
}

async function probeDefaultWSLDistro(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(getWSLExecutable(), ['--list', '--verbose'], {
      encoding: null,
      timeout: 5_000,
      windowsHide: true,
    });
    return parseDefaultWSLDistroListOutput(stdout);
  } catch {
    return undefined;
  }
}

export function resolveExecutionTarget(
  options: ResolveExecutionTargetOptions,
): ExecutionTarget {
  const hostPlatform = options.hostPlatform ?? process.platform;
  if (hostPlatform !== 'win32') {
    return {
      method: 'host-native',
      platformFamily: resolveHostPlatformFamily(hostPlatform),
      platformOs: resolveHostPlatformOs(hostPlatform),
    };
  }

  const { settings } = options;
  if (settings.installationMethod === 'wsl') {
    const distroName = settings.wslDistroOverride
      || inferWSLDistroFromWindowsPath(options.hostVaultPath)
      || (options.resolveDefaultWSLDistro ?? resolveDefaultWSLDistroName)();

    return {
      method: 'wsl',
      platformFamily: 'unix',
      platformOs: 'linux',
      distroName,
    };
  }

  return {
    method: 'native-windows',
    platformFamily: 'windows',
    platformOs: 'windows',
  };
}

export async function resolveExecutionTargetAsync(
  options: ResolveExecutionTargetOptions,
): Promise<ExecutionTarget> {
  const hostPlatform = options.hostPlatform ?? process.platform;
  if (hostPlatform !== 'win32') {
    return {
      method: 'host-native',
      platformFamily: resolveHostPlatformFamily(hostPlatform),
      platformOs: resolveHostPlatformOs(hostPlatform),
    };
  }

  const { settings } = options;
  if (settings.installationMethod === 'wsl') {
    const distroName = settings.wslDistroOverride
      || inferWSLDistroFromWindowsPath(options.hostVaultPath)
      || (options.resolveDefaultWSLDistro
        ? options.resolveDefaultWSLDistro()
        : await resolveDefaultWSLDistroAsync());

    return {
      method: 'wsl',
      platformFamily: 'unix',
      platformOs: 'linux',
      distroName,
    };
  }

  return {
    method: 'native-windows',
    platformFamily: 'windows',
    platformOs: 'windows',
  };
}
