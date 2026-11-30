import * as fs from 'node:fs/promises';

import { readFileRevision } from '@/utils/fileRevision';

const INITIAL_WINDOW_BYTES = 64 * 1024;
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;

/** The uuid of a main-transcript entry; queue bookkeeping, session metadata and sidechains have none. */
function transcriptEntryId(line: Buffer): string | null {
  let record: unknown;
  try {
    record = JSON.parse(line.toString('utf8'));
  } catch {
    // Includes a line still being appended at the end of the file.
    return null;
  }
  if (typeof record !== 'object' || record === null) return null;
  const { uuid, isSidechain } = record as { uuid?: unknown; isSidechain?: unknown };
  return typeof uuid === 'string' && isSidechain !== true ? uuid : null;
}

/**
 * Revises a Claude session transcript only when a main-transcript entry is appended. The CLI also appends
 * records that are not transcript entries: queue bookkeeping for a task notification before it opens the
 * automatic turn, and session metadata such as `last-prompt` or `cost-state`, including at shutdown. Counting
 * those would report the session's own process as an outside writer.
 */
export async function readSDKSessionRevision(sessionPath: string): Promise<string | null> {
  let file: fs.FileHandle;
  try {
    file = await fs.open(sessionPath, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await file.stat();
    for (let window = INITIAL_WINDOW_BYTES; window <= MAX_WINDOW_BYTES; window *= 2) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, bytesRead);
      // A window that starts mid-file may cut its first line; only lines after its first newline are whole.
      const firstNewline = text.indexOf(0x0a);
      const firstWhole = start === 0 ? 0 : firstNewline < 0 ? text.length : firstNewline + 1;
      let end = text.length;
      while (end > firstWhole) {
        const newline = text.lastIndexOf(0x0a, end - 1);
        const lineStart = Math.max(newline + 1, firstWhole);
        const id = transcriptEntryId(text.subarray(lineStart, end));
        if (id !== null) return `${start + end}:${id}`;
        end = lineStart - 1;
      }
      if (start === 0) return '0:';
    }
    // The newest entry is too large to find cheaply; any change to the file then counts.
    return await readFileRevision(sessionPath);
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}
