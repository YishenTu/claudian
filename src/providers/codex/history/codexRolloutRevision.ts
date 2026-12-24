import type { ProviderNativeHistoryCheck } from '@/core/execution';
import { readFileRevision } from '@/utils/fileRevision';
import { findLastJSONLLine } from '@/utils/jsonlTail';
import { isRecord } from '@/utils/plainData';

interface RolloutTurn {
  turnId: string;
  start: number;
  clientId?: string;
  threadId?: string;
}

interface RolloutRevision {
  file: string;
  size: number;
  modified: number;
  turn?: RolloutTurn;
}

/**
 * The server persists the submitted clientUserMessageId on the user item, not
 * on the turn. Only prove a complete turn contiguous with the previous EOF.
 * Legacy, partial, compressed and oversized turns still have a file revision.
 */
export async function readCodexRolloutRevision(path: string): Promise<string | null> {
  if (path.endsWith('.zst')) return readFileRevision(path);
  let head: RolloutRevision | undefined;
  let turn: Omit<RolloutTurn, 'start'> | undefined;
  const result = await findLastJSONLLine(path, (line, _end, start, stat) => {
    head ??= { file: `${stat.dev}:${stat.ino}`, size: stat.size, modified: stat.mtimeMs };
    if (!line.trim()) return null;
    let row: unknown;
    try { row = JSON.parse(line); } catch { return false; }
    if (!isRecord(row) || !isRecord(row.payload)) return false;
    const payload = row.payload;
    if (!turn) {
      if (row.type !== 'event_msg' || payload.type !== 'task_complete' || typeof payload.turn_id !== 'string') return false;
      turn = { turnId: payload.turn_id };
      return null;
    }
    if (typeof payload.turn_id === 'string' && payload.turn_id !== turn.turnId) return false;
    if (row.type === 'session_meta') return false;
    if (row.type !== 'event_msg') return null;
    if (payload.type === 'task_started' && payload.turn_id === turn.turnId) {
      head.turn = { ...turn, start };
      return true;
    }
    if (payload.type === 'task_complete' || payload.type === 'turn_aborted') return false;
    if (payload.type === 'item_completed' && isRecord(payload.item) && payload.item.type === 'UserMessage') {
      // Walking backwards, the first submission supersedes any later steer.
      turn.clientId = typeof payload.item.client_id === 'string' ? payload.item.client_id : undefined;
      turn.threadId = typeof payload.thread_id === 'string' ? payload.thread_id : undefined;
    }
    return null;
  }, { maxWindowBytes: 512 * 1024 });
  if (!result) return null;
  return head ? JSON.stringify(head) : readFileRevision(path);
}

export function codexHistoryCheck(threadId: string | null): ProviderNativeHistoryCheck {
  return {
    classify(previous, current, write) {
      if (!write) return 'external';
      if (write.kind !== 'turn' || !threadId || !current.startsWith('{') || !previous.startsWith('{')) return 'unknown';
      const before = JSON.parse(previous) as RolloutRevision;
      const after = JSON.parse(current) as RolloutRevision;
      const turn = after.turn;
      if (!turn) return 'unknown';
      // Other clients can omit clientUserMessageId. A conflicting native turn
      // still disproves ownership, even when we cannot prove a positive match.
      if ((write.nativeCheckpointId && turn.turnId !== write.nativeCheckpointId)
        || (turn.clientId && turn.clientId !== write.turnId)
        || (turn.threadId && turn.threadId !== threadId)) return 'external';
      if (!turn.clientId || !turn.threadId || !write.nativeCheckpointId) return 'unknown';
      return before.file === after.file && before.size === turn.start ? 'local' : 'external';
    },
    dispose() {},
  };
}
