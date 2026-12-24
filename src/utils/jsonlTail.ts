import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';

import { JSONL_IDLE_TIMEOUT_MS } from '@/utils/jsonlFile';

const INITIAL_WINDOW_BYTES = 64 * 1024;
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;

export type JSONLTailSearch<T> =
  /** `end` is the byte offset just past the matching line's content. */
  | { kind: 'found'; value: T; end: number }
  /** Every whole line was tested and none matched. */
  | { kind: 'absent' }
  /** The match, if any, lies before the largest window; callers fall back to reading the file forward. */
  | { kind: 'too-large' };

export interface JSONLTailOptions {
  initialWindowBytes?: number;
  maxWindowBytes?: number;
}

/**
 * Finds the newest JSONL line `match` accepts by reading whole lines backward from the end of the file
 * in doubling windows, so the latest record of an append-only log costs a tail read instead of a parse of
 * the whole file. `match` returns null to keep searching; it receives every line, including a partially
 * appended last line and blank lines. The byte range [start, end) and stat come from the same handle.
 * Returns null when the file cannot be opened or read, or an operation
 * stalls for the forward reader's idle timeout.
 */
export async function findLastJSONLLine<T>(
  filePath: string,
  match: (line: string, end: number, start: number, stat: Stats) => T | null,
  options: JSONLTailOptions = {},
): Promise<JSONLTailSearch<T> | null> {
  const opening = fs.open(filePath, 'r');
  let file: fs.FileHandle;
  try {
    file = await withIdleTimeout(opening);
  } catch {
    // A handle that opens after the timeout is closed when it arrives.
    void opening.then(handle => handle.close()).catch(() => undefined);
    return null;
  }
  try {
    const stat = await withIdleTimeout(file.stat());
    const { size } = stat;
    const maxWindow = options.maxWindowBytes ?? MAX_WINDOW_BYTES;
    // Exclusive end of the newest line not yet tested; lines after it were tested by a smaller window.
    let untestedEnd = size;
    for (let window = options.initialWindowBytes ?? INITIAL_WINDOW_BYTES; ; window *= 2) {
      const start = Math.max(0, size - Math.min(window, maxWindow));
      const buffer = Buffer.alloc(untestedEnd - start);
      // A read may return fewer bytes than requested; a partly filled window would hide its newest lines.
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await withIdleTimeout(file.read(buffer, filled, buffer.length - filled, start + filled));
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const text = buffer.subarray(0, filled);
      // A window that starts mid-file may cut its first line; only lines after its first newline are whole.
      const cut = start === 0 ? -1 : text.indexOf(0x0a);
      if (start === 0 || cut >= 0) {
        const firstWhole = cut + 1;
        let end = text.length;
        for (;;) {
          const lineStart = Math.max(end === 0 ? 0 : text.lastIndexOf(0x0a, end - 1) + 1, firstWhole);
          const value = match(text.subarray(lineStart, end).toString('utf8'), start + end, start + lineStart, stat);
          if (value !== null) return { kind: 'found', value, end: start + end };
          if (lineStart === firstWhole) break;
          end = lineStart - 1;
        }
        if (start === 0) return { kind: 'absent' };
        untestedEnd = start + cut;
      }
      if (window >= maxWindow) return { kind: 'too-large' };
    }
  } catch {
    return null;
  } finally {
    // Closing can stall like a read; the result does not depend on it.
    void file.close().catch(() => undefined);
  }
}

/** Rejects when a single file operation stalls, as the forward JSONL reader does between chunks. */
function withIdleTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error('Timed out reading JSONL history.')), JSONL_IDLE_TIMEOUT_MS);
  });
  return Promise.race([operation, timeout]).finally(() => window.clearTimeout(timer));
}
