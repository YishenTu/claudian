import { isRecord } from '../http/OpencodeHTTPClient';
import { readOpencodeHTTPMessages } from '../http/OpencodeHTTPHistory';
import type { OpencodeServerLease } from '../http/OpencodeServerService';

type NativeRow = Record<string, unknown>;
type OpencodeReader = Pick<OpencodeServerLease, 'request'>;

const CHECKPOINT_NOT_FOUND = 'OpenCode fork checkpoint not found. Reload the conversation and try again.';

/**
 * Reads a session's rows and the index of the assistant reply `resumeAt` names. Until a fork reloads, its transcript
 * keeps its ancestors' ids for inherited replies; native fork copies rows in order under new ids, so an ancestor's id
 * names the row at the same index, within the prefix each fork inherited.
 */
export async function readOpencodeForkCheckpoint(
  client: OpencodeReader,
  sessionId: string,
  resumeAt: string,
): Promise<{ rows: NativeRow[]; index: number }> {
  const rows = await readOpencodeHTTPMessages(client, sessionId);
  let index = rows.findIndex(row => row.id === resumeAt);
  let inherited = rows.length;
  for (let session = sessionId; index === -1;) {
    const lineage = await readForkLineage(client, session);
    const ancestor = lineage ? await readOpencodeHTTPMessages(client, lineage.sessionId).catch(() => null) : null;
    const boundary = ancestor?.findIndex(row => row.id === lineage!.messageId) ?? -1;
    if (!lineage || !ancestor || boundary === -1) break;
    inherited = Math.min(inherited, lineage.through ? boundary + 1 : boundary);
    index = ancestor.slice(0, inherited).findIndex(row => row.id === resumeAt);
    session = lineage.sessionId;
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

/** The session this one was forked from, and the message its copy stops before or ends at. */
async function readForkLineage(
  client: OpencodeReader,
  sessionId: string,
): Promise<{ sessionId: string; messageId: string; through: boolean } | null> {
  const session = await client.request(`/api/session/${encodeURIComponent(sessionId)}`).catch(() => null);
  const fork = isRecord(session) && isRecord(session.data) && isRecord(session.data.fork) ? session.data.fork : null;
  const boundary = fork && isRecord(fork.boundary) ? fork.boundary : null;
  if (typeof fork?.sessionID !== 'string' || typeof boundary?.messageID !== 'string') return null;
  return { sessionId: fork.sessionID, messageId: boundary.messageID, through: boundary.type === 'through' };
}

async function requestOpencodeHTTPFork(client: OpencodeServerLease, sourceSessionId: string, before?: string): Promise<string> {
  const child = await client.request<{ data: { id: string } }>(`/api/session/${encodeURIComponent(sourceSessionId)}/fork`, { method: 'POST', body: before ? { before } : {} });
  if (typeof child.data?.id !== 'string' || !child.data.id.trim() || child.data.id === sourceSessionId) throw new Error('OpenCode fork returned an invalid child session.');
  return child.data.id;
}
