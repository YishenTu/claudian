import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';

import type { ProviderNativeHistoryCheck } from '@/core/execution';
import { findLastJSONLLine } from '@/utils/jsonlTail';
import { isRecord } from '@/utils/plainData';

import { PiRPCResponseError } from '../runtime/PiRPCTransport';
import { samePiTargetPath } from '../runtime/piTargetPaths';

const MAX_BYTES = 8 * 1024 * 1024;

interface PiRevision {
  file: string;
  session: string | undefined;
  identity: string;
  size: number;
  mtime: number;
  tail?: { id: string; start: number; digest: string };
}

function identity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

/** Match the handle-based identity used by the JSONL reader. */
async function fileStats(path: string): Promise<Stats> {
  const file = await fs.open(path, 'r');
  try { return await file.stat(); }
  finally { await file.close(); }
}

function digest(line: string): string {
  return createHash('sha256').update(line).digest('base64url');
}

export async function readPiRevision(file: string, session?: string): Promise<string | null> {
  const revision = (stat: Stats): PiRevision => ({ file, session, identity: identity(stat), size: stat.size, mtime: stat.mtimeMs });
  const result = await findLastJSONLLine(file, (line, end, start, stat) => {
    if (!line && end === stat.size && stat.size) return null;
    const sample = revision(stat);
    if (end === stat.size - 1) {
      try {
        const entry: unknown = JSON.parse(line);
        if (isRecord(entry) && typeof entry.id === 'string' && entry.type !== 'session') {
          sample.tail = { id: entry.id, start, digest: digest(line) };
        }
      } catch { /* A partial entry has a revision but cannot anchor a comparison. */ }
    }
    return sample;
  });
  if (!result) return null;
  return JSON.stringify(result.kind === 'found' ? result.value : revision(await fileStats(file)));
}

/** Read the old anchor and every complete entry through the sampled byte offset, including sibling branches. */
async function readSuffix(before: PiRevision, after: PiRevision, signal?: AbortSignal) {
  const anchor = before.tail!;
  const file = await fs.open(before.file, 'r');
  try {
    const stat = await file.stat();
    if (identity(stat) !== before.identity || stat.size < after.size) return null;
    const bytes = Buffer.alloc(after.size - anchor.start);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, anchor.start + offset);
      if (!bytesRead) throw new Error('Short Pi history read.');
      offset += bytesRead;
    }
    const lines = bytes.toString('utf8').split('\n');
    if (lines.pop() !== '' || digest(lines[0]) !== anchor.digest || digest(lines.at(-1)!) !== after.tail!.digest) return null;
    return lines.slice(1).map(line => JSON.parse(line) as unknown);
  } finally {
    await file.close();
  }
}

/** On resume Pi loads all branches, including other writers' entries. Only later appends can be attributed. */
export class PiHistoryEvidence {
  private constructor(readonly file: string, readonly session: string, private readonly loaded: Stats) {}

  static async loaded(file: string, session: string): Promise<PiHistoryEvidence | undefined> {
    try { return new PiHistoryEvidence(file, session, await fileStats(file)); }
    catch { return undefined; }
  }

  check(isCurrent: () => boolean, entriesSince: (id: string, signal?: AbortSignal) => Promise<unknown>): ProviderNativeHistoryCheck {
    return {
      isCurrent,
      classify: async (previous, current, write, signal) => {
        const before = JSON.parse(previous) as PiRevision;
        const after = JSON.parse(current) as PiRevision;
        if (write?.kind === 'branch') return 'unknown';
        if ([before, after].some(r => r.session !== this.session || !samePiTargetPath(r.file, this.file)
          || r.identity !== identity(this.loaded)) || after.size <= before.size) return 'external';
        if (before.size < this.loaded.size || !before.tail || after.size - before.tail.start > MAX_BYTES) return 'unknown';
        if (!after.tail) throw new Error('Incomplete Pi history entry.');
        const rows = await readSuffix(before, after, signal);
        if (!rows) return 'external';
        if (!isCurrent()) throw new Error('Pi session changed during history lookup.');
        let result: unknown;
        try { result = await entriesSince(before.tail.id, signal); }
        catch (error) {
          if (error instanceof PiRPCResponseError) return 'unknown';
          throw error;
        }
        if (!isRecord(result) || !Array.isArray(result.entries)) return 'unknown';
        const entries = result.entries;
        // The RPC can already see later appends. Only the prefix through the sampled end belongs to this check.
        if (rows.some((row, index) => JSON.stringify(row) !== JSON.stringify(entries[index]))) return 'external';
        // Extension messages written without a corresponding live event still need ordinary hydration.
        if (rows.some(row => !isRecord(row) || (row.type === 'custom_message' && row.display !== false))) return 'unknown';
        return 'local';
      },
      dispose() {},
    };
  }
}
