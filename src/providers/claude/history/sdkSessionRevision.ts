import { readFileRevision } from '@/utils/fileRevision';
import { findLastJSONLLine } from '@/utils/jsonlTail';

/** The uuid of a main-transcript entry; queue bookkeeping, session metadata and sidechains have none. */
function transcriptEntryId(line: string): string | null {
  let record: unknown;
  try {
    record = JSON.parse(line);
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
  const search = await findLastJSONLLine(sessionPath, transcriptEntryId);
  if (!search) return null;
  if (search.kind === 'found') return `${search.end}:${search.value}`;
  if (search.kind === 'absent') return '0:';
  // The newest entry is too large to find cheaply; any change to the file then counts.
  return await readFileRevision(sessionPath);
}
