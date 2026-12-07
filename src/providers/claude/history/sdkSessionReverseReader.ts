import type * as fs from 'node:fs/promises';

import type { SDKNativeMessage } from './sdkHistoryTypes';

/**
 * Yields a session file's records from the end, reading only as far as the caller consumes. A line
 * that does not parse (one Claude Code is still writing) is skipped, as the forward reader does.
 */
export async function* readSDKRecordsBackwards(file: fs.FileHandle): AsyncGenerator<SDKNativeMessage> {
  let position = (await file.stat()).size;
  let fragments: Buffer[] = [];
  while (position > 0) {
    const length = Math.min(position, 16 * 1024);
    position -= length;
    const chunk = Buffer.alloc(length);
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (bytesRead !== length) return;
    let end = chunk.length;
    for (let index = chunk.lastIndexOf(10, end - 1); index >= 0; index = chunk.lastIndexOf(10, end - 1)) {
      const line = Buffer.concat([chunk.subarray(index + 1, end), ...fragments.reverse()]).toString('utf8').trim();
      fragments = [];
      const record = parse(line);
      if (record) yield record;
      end = index;
      if (end === 0) break;
    }
    if (end > 0) fragments.push(chunk.subarray(0, end));
  }
  const record = parse(Buffer.concat(fragments.reverse()).toString('utf8').trim());
  if (record) yield record;
}

function parse(line: string): SDKNativeMessage | null {
  if (!line) return null;
  try {
    return JSON.parse(line) as SDKNativeMessage;
  } catch {
    return null;
  }
}
