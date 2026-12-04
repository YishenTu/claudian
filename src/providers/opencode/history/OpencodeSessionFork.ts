import { isRecord } from '../http/OpencodeHTTPClient';
import { readOpencodeHTTPMessages } from '../http/OpencodeHTTPHistory';
import type { OpencodeServerLease } from '../http/OpencodeServerService';

type NativeRow = Record<string, unknown>;
type OpencodeReader = Pick<OpencodeServerLease, 'request'>;

const CHECKPOINT_NOT_FOUND = 'OpenCode fork checkpoint not found. Reload the conversation and try again.';

/**
 * Reads a session's rows and the index of the assistant reply `resumeAt` names. Until a fork reloads, its transcript
 * keeps its ancestors' ids for inherited replies. Native fork copies rows in order under new ids and keeps their
 * creation time, so an ancestor's reply is the row at its index that was created with it; a row the fork added or
 * replaced natively (a revert in another OpenCode client) was created later and is refused.
 */
export async function readOpencodeForkCheckpoint(
  client: OpencodeReader,
  sessionId: string,
  resumeAt: string,
): Promise<{ rows: NativeRow[]; index: number }> {
  const rows = await readOpencodeHTTPMessages(client, sessionId);
  let index = rows.findIndex(row => row.id === resumeAt);
  for (let session = sessionId; index === -1;) {
    const parent = await readForkParent(client, session);
    const ancestor = parent ? await readOpencodeHTTPMessages(client, parent).catch(() => null) : null;
    if (!parent || !ancestor) break;
    const original = ancestor.findIndex(row => row.id === resumeAt);
    if (original !== -1 && createdAt(ancestor[original]) !== createdAt(rows[original])) break;
    index = original;
    session = parent;
  }
  if (index === -1 || rows[index]?.type !== 'assistant') throw new Error(CHECKPOINT_NOT_FOUND);
  return { rows, index };
}

/** Fork before the next native entry so the selected assistant reply is retained. */
export async function forkOpencodeHTTPSession(client: OpencodeServerLease, sourceSessionId: string, resumeAt?: string): Promise<string> {
  if (!resumeAt) return requestOpencodeHTTPFork(client, sourceSessionId);
  // The source may be running: a turn admitted after an unbounded read would enter that fork, so one reread bounds it.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { rows, index } = await readOpencodeForkCheckpoint(client, sourceSessionId, resumeAt);
    // The native boundary is exclusive; retain the selected assistant reply.
    const next = rows[index + 1];
    if (next) {
      if (typeof next.id !== 'string' || !next.id.trim()) throw new Error('OpenCode fork boundary has an invalid message ID.');
      return requestOpencodeHTTPFork(client, sourceSessionId, next.id);
    }
    const child = await requestOpencodeHTTPFork(client, sourceSessionId);
    let bounded = false;
    try {
      // Native fork renumbers copied messages, so the boundary is verified by count.
      bounded = (await readOpencodeHTTPMessages(client, child)).length === index + 1;
    } finally {
      // The caller never learns an unreturned child, so this fork owns its removal.
      if (!bounded) await client.request(`/api/session/${encodeURIComponent(child)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    if (bounded) return child;
  }
  throw new Error('OpenCode fork checkpoint changed while forking. Try again.');
}

function createdAt(row: NativeRow | undefined): unknown {
  return isRecord(row?.time) ? row.time.created : undefined;
}

/** The session this one was forked from. */
async function readForkParent(client: OpencodeReader, sessionId: string): Promise<string | null> {
  const session = await client.request(`/api/session/${encodeURIComponent(sessionId)}`).catch(() => null);
  const fork = isRecord(session) && isRecord(session.data) && isRecord(session.data.fork) ? session.data.fork : null;
  return typeof fork?.sessionID === 'string' ? fork.sessionID : null;
}

async function requestOpencodeHTTPFork(client: OpencodeServerLease, sourceSessionId: string, before?: string): Promise<string> {
  const child = await client.request<{ data: { id: string } }>(`/api/session/${encodeURIComponent(sourceSessionId)}/fork`, { method: 'POST', body: before ? { before } : {} });
  if (typeof child.data?.id !== 'string' || !child.data.id.trim() || child.data.id === sourceSessionId) throw new Error('OpenCode fork returned an invalid child session.');
  return child.data.id;
}
