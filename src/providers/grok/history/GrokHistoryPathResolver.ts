import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';

import { isPathWithinRoot } from '../../../core/storage/pathContainment';
import type { GrokHistoryEnvironment } from './GrokHistoryEnvironment';
import { resolveGrokSessionHome } from './GrokSessionStore';

const MAX_CWD_DIRECTORIES_TO_SCAN = 1_024;
/** Session-directory probes one scan keeps in flight. */
const CWD_DIRECTORY_SCAN_CONCURRENCY = 8;

export function encodeGrokSessionCwd(cwd: string): string {
  return encodeURIComponent(cwd.startsWith('/') ? path.posix.resolve(cwd) : path.resolve(cwd));
}

export function decodeGrokSessionCwd(encodedCwd: string): string | null {
  try {
    const decoded = decodeURIComponent(encodedCwd);
    if (decoded.startsWith('/')) return path.posix.resolve(decoded);
    if (!path.isAbsolute(decoded)) return null;
    return path.resolve(decoded);
  } catch {
    return null;
  }
}

export async function resolveGrokSessionCwd(sessionDirectory: string): Promise<string | null> {
  const cwdDirectory = path.dirname(path.resolve(sessionDirectory));
  const decoded = decodeGrokSessionCwd(path.basename(cwdDirectory));
  if (decoded) return decoded;

  try {
    const storedCwd = (await fsp.readFile(path.join(cwdDirectory, '.cwd'), 'utf8')).trim();
    return storedCwd.startsWith('/') ? path.posix.resolve(storedCwd) : path.isAbsolute(storedCwd) ? path.resolve(storedCwd) : null;
  } catch {
    return null;
  }
}

export async function resolveGrokSessionDirectory(
  persistedHint: string | null | undefined,
  sessionId: string | null | undefined,
  vaultPath: string | null,
  context: GrokHistoryEnvironment,
): Promise<string | null> {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) {
    return null;
  }

  const roots = getTrustedSessionRoots(context);
  const hostPath = context.target?.method === 'wsl' ? path.win32 : path;
  if (
    persistedHint
    && hostPath.basename(hostPath.normalize(persistedHint)) === normalizedSessionId
    && roots.some(root => isPathWithinRoot(persistedHint, root))
    && await isDirectory(persistedHint)
  ) {
    return hostPath.resolve(persistedHint);
  }

  const nativeCwd = context.targetCwd ?? vaultPath;
  if (nativeCwd && (path.posix.isAbsolute(nativeCwd) || path.win32.isAbsolute(nativeCwd))) {
    for (const root of roots) {
      const direct = hostPath.join(root, encodeGrokSessionCwd(nativeCwd), normalizedSessionId);
      if (await isDirectory(direct)) {
        return direct;
      }
    }
  }

  for (const root of roots) {
    const found = await findExactSessionDirectory(root, normalizedSessionId, hostPath);
    if (found) {
      return found;
    }
  }
  return null;
}

function getTrustedSessionRoots(context: GrokHistoryEnvironment): string[] {
  const home = resolveGrokSessionHome(context.environment, context.hostPlatform, context.target);
  if (!home) return [];
  if (context.target?.method === 'wsl') {
    if (!context.target.distroName) return [];
    const root = createExecutionPathMapper(context.target).toHostPath(path.posix.join(home, 'sessions'));
    return root ? [root] : [];
  }
  const paths = context.hostPlatform === 'win32' ? path.win32 : path;
  return [paths.join(home, 'sessions')];
}

function normalizeSessionId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized
    && !path.isAbsolute(normalized)
    && !normalized.includes('/')
    && !normalized.includes('\\')
    && normalized !== '.'
    && normalized !== '..'
    ? normalized
    : null;
}

/** The session directory under the first cwd directory that holds it, among the root's first 1,024 in readdir order. */
async function findExactSessionDirectory(root: string, sessionId: string, hostPath = path): Promise<string | null> {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = entries
    .filter(entry => entry.isDirectory())
    .slice(0, MAX_CWD_DIRECTORIES_TO_SCAN)
    .map(entry => hostPath.join(root, entry.name, sessionId));
  // Probes run ahead of the one awaited, in order, so the first match wins as in a serial scan.
  const probes: Array<Promise<boolean>> = [];
  const startProbe = (): void => {
    if (probes.length < candidates.length) probes.push(isDirectory(candidates[probes.length]));
  };
  for (let index = 0; index < CWD_DIRECTORY_SCAN_CONCURRENCY; index++) startProbe();
  for (let index = 0; index < candidates.length; index++) {
    if (await probes[index]) return candidates[index];
    startProbe();
  }
  return null;
}

async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await fsp.stat(value)).isDirectory();
  } catch {
    return false;
  }
}
