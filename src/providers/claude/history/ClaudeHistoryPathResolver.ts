import type { Dirent } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import { forEachJSONLLine } from '@/utils/jsonlFile';

import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { getClaudeExecutionTarget, getClaudeHostPathModule, resolveClaudeConfigDir } from '../config/ClaudeConfigDir';
import type { SDKNativeMessage, SDKSessionReadResult } from './sdkHistoryTypes';

export interface SDKSessionLocation {
  availability: 'available' | 'relocated' | 'missing' | 'unknown';
  sessionPath?: string;
}

/**
 * Encodes a vault path for the SDK project directory name.
 * The SDK replaces non-alphanumeric characters with `-`; long names use its
 * 200-character prefix and a base-36 hash of the original absolute path.
 */
export function encodeVaultPathForSDK(vaultPath: string, context?: ClaudeConfigDirContext): string {
  const target = getClaudeExecutionTarget(context);
  const linuxCwd = target?.method === 'wsl' ? createExecutionPathMapper(target).toTargetPath(vaultPath) : undefined;
  if (target?.method === 'wsl' && !linuxCwd) throw new Error('Claude workspace is outside the selected WSL distro');
  const absolutePath = linuxCwd ? path.posix.resolve(linuxCwd) : path.resolve(vaultPath);
  const encoded = absolutePath.replace(/[^a-zA-Z0-9]/g, '-');
  if (encoded.length <= 200) return encoded;
  let hash = 0;
  for (let index = 0; index < absolutePath.length; index++) {
    hash = ((hash << 5) - hash + absolutePath.charCodeAt(index)) | 0;
  }
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

export function getSDKProjectsPath(context?: ClaudeConfigDirContext): string {
  return getClaudeHostPathModule(context).join(resolveClaudeConfigDir(context), 'projects');
}

/** Validates an identifier for safe use in filesystem paths (no traversal, bounded length). */
export function isPathSafeId(value: string): boolean {
  if (!value || value.length === 0 || value.length > 128) {
    return false;
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\')) {
    return false;
  }
  return /^[a-zA-Z0-9_-]+$/.test(value);
}

export function isValidSessionId(sessionId: string): boolean {
  return isPathSafeId(sessionId);
}

export function getSDKSessionPath(
  vaultPath: string,
  sessionId: string,
  context?: ClaudeConfigDirContext,
): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid session ID: ${sessionId}`);
  }

  const pathContext = context ? { ...context, vaultPath } : undefined;
  const projectsPath = getSDKProjectsPath(pathContext);
  const encodedVault = encodeVaultPathForSDK(vaultPath, pathContext);
  return getClaudeHostPathModule(pathContext).join(projectsPath, encodedVault, `${sessionId}.jsonl`);
}

/** Directories listed at once while searching the projects tree for moved transcripts. */
const DIRECTORY_SCAN_CONCURRENCY = 8;

type DirectoryListing = { entries: Dirent[] } | { error: unknown };

function hasFileSystemErrorCode(error: unknown, code: string): boolean {
  return !!error
    && typeof error === 'object'
    && 'code' in error
    && error.code === code;
}

/**
 * `knownRelocatedPaths` holds earlier lookups' results: a session absent from its current path that is still
 * at its known relocated path resolves there without searching the projects tree.
 */
export async function locateSDKSessions(
  vaultPath: string,
  sessionIds: string[],
  context?: ClaudeConfigDirContext,
  knownRelocatedPaths?: ReadonlyMap<string, string>,
): Promise<Map<string, SDKSessionLocation>> {
  const locations = new Map<string, SDKSessionLocation>();
  const currentPaths = new Map<string, string>();
  const unresolvedIds = new Set<string>();

  await Promise.all([...new Set(sessionIds)].map(async (sessionId) => {
    let sessionPath: string;
    try {
      sessionPath = getSDKSessionPath(vaultPath, sessionId, context);
    } catch {
      locations.set(sessionId, { availability: 'unknown' });
      return;
    }

    currentPaths.set(sessionId, sessionPath);
    try {
      await fs.access(sessionPath);
      locations.set(sessionId, { availability: 'available', sessionPath });
    } catch (error) {
      if (hasFileSystemErrorCode(error, 'ENOENT')) {
        const knownPath = knownRelocatedPaths?.get(sessionId);
        if (knownPath && await fs.access(knownPath).then(() => true, () => false)) {
          locations.set(sessionId, { availability: 'relocated', sessionPath: knownPath });
        } else {
          unresolvedIds.add(sessionId);
        }
      } else {
        locations.set(sessionId, { availability: 'unknown' });
      }
    }
  }));

  if (unresolvedIds.size === 0) {
    return locations;
  }

  const targetIdsByFileName = new Map(
    [...unresolvedIds].map(sessionId => [`${sessionId}.jsonl`, sessionId]),
  );
  const projectsPath = getSDKProjectsPath(context);
  let rootExists = true;
  let scanComplete = true;

  const applyListing = (directory: string, listing: DirectoryListing, nextLevel: string[]): void => {
    if ('error' in listing) {
      if (directory === projectsPath && hasFileSystemErrorCode(listing.error, 'ENOENT')) {
        rootExists = false;
      } else if (!hasFileSystemErrorCode(listing.error, 'ENOENT')) {
        scanComplete = false;
      }
      return;
    }

    for (const entry of listing.entries) {
      const entryPath = getClaudeHostPathModule(context).join(directory, entry.name);
      if (entry.isFile()) {
        const sessionId = targetIdsByFileName.get(entry.name);
        if (sessionId && unresolvedIds.has(sessionId)) {
          const availability = entryPath === currentPaths.get(sessionId)
            ? 'available'
            : 'relocated';
          locations.set(sessionId, { availability, sessionPath: entryPath });
          unresolvedIds.delete(sessionId);
        }
      } else if (entry.isDirectory() && entry.name !== 'subagents') {
        nextLevel.push(entryPath);
      } else if (!entry.isDirectory()) {
        // Do not follow symlinks or special files during a global history scan.
        // Their contents remain unverified, so absence cannot be definitive.
        scanComplete = false;
      }
    }
  };

  // Breadth-first, one level at a time. Directories of a level are listed concurrently but applied in
  // order, so a session filed under several projects resolves to the same copy as a serial walk. A level
  // settles once every session is found, without waiting on listings it no longer needs.
  const listLevel = (directories: readonly string[]): Promise<string[]> => new Promise((resolve) => {
    const listings = new Array<DirectoryListing | undefined>(directories.length);
    const nextLevel: string[] = [];
    let applied = 0;
    let started = 0;
    let running = 0;
    let settled = false;
    const advance = (): void => {
      if (settled) return;
      for (let listing = listings[applied]; listing && unresolvedIds.size > 0; listing = listings[applied]) {
        applyListing(directories[applied], listing, nextLevel);
        applied++;
      }
      if (unresolvedIds.size === 0 || applied === directories.length) {
        settled = true;
        resolve(nextLevel);
        return;
      }
      while (running < DIRECTORY_SCAN_CONCURRENCY && started < directories.length) {
        const index = started++;
        running++;
        void fs.readdir(directories[index], { withFileTypes: true })
          .then((entries): DirectoryListing => ({ entries }), (error: unknown): DirectoryListing => ({ error }))
          .then((listing) => {
            running--;
            listings[index] = listing;
            advance();
          });
      }
    };
    advance();
  });
  for (let level = [projectsPath]; level.length > 0 && unresolvedIds.size > 0;) {
    level = await listLevel(level);
  }

  for (const sessionId of unresolvedIds) {
    locations.set(sessionId, {
      availability: rootExists && scanComplete ? 'missing' : 'unknown',
    });
  }

  return locations;
}

/**
 * The session's transcript: under the current vault's project, else where Claude Code kept it after a vault move
 * (it resumes and appends there). Falls back to the current path, so a missing session still reads as missing.
 */
export async function resolveSDKSessionFilePath(
  vaultPath: string,
  sessionId: string,
  context?: ClaudeConfigDirContext,
): Promise<string> {
  const location = (await locateSDKSessions(vaultPath, [sessionId], context)).get(sessionId);
  return location?.sessionPath ?? getSDKSessionPath(vaultPath, sessionId, context);
}

export async function readSDKSession(
  vaultPath: string,
  sessionId: string,
  context?: ClaudeConfigDirContext,
): Promise<SDKSessionReadResult> {
  try {
    const sessionPath = getSDKSessionPath(vaultPath, sessionId, context);
    if (!await fs.access(sessionPath).then(() => true, () => false)) {
      return { messages: [], skippedLines: 0 };
    }
    return readSDKSessionFile(sessionPath);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return { messages: [], skippedLines: 0, error: errorMsg };
  }
}

export async function readSDKSessionFile(sessionPath: string): Promise<SDKSessionReadResult> {
  try {
    const messages: SDKNativeMessage[] = [];
    let skippedLines = 0;

    // Stream so transcripts beyond one JavaScript string stay readable; each chunk read
    // yields to the UI, and all records (including pre-compaction history) are kept.
    await forEachJSONLLine(sessionPath, line => {
      if (!line.trim()) return;
      try {
        messages.push(JSON.parse(line) as SDKNativeMessage);
      } catch {
        skippedLines++;
      }
    });

    return { messages, skippedLines };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return { messages: [], skippedLines: 0, error: errorMsg };
  }
}
