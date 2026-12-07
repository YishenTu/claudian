import type { Mock } from 'vitest';

import { forkOpencodeHTTPSession, readOpencodeCheckpoint } from '@/providers/opencode/history/OpencodeSessionFork';
import type { OpencodeServerLease } from '@/providers/opencode/http/OpencodeServerService';

type Row = { id: string; type: string; time?: { created: number } };

/**
 * A v2 server whose sessions copy messages on fork, honoring the exclusive `before` boundary. As OpenCode 2.4 does,
 * a copy keeps each row's creation time under a new id, and the child records its lineage.
 */
function createServer(onForkRequested: () => void = () => undefined, source: Row[] = [{ id: 'msg_user', type: 'user' }, { id: 'msg_reply', type: 'assistant' }]) {
  const sessions = new Map<string, Row[]>([['ses_source', source]]);
  const lineage = new Map<string, { sessionID: string; boundary: { type: 'before' | 'through'; messageID?: string } }>();
  let ordinal = 0;
  const request = vi.fn(async (route: string, init?: { method?: string; body?: { before?: string } }) => {
    const [, , , sessionId, action] = route.split('?')[0].split('/');
    const id = decodeURIComponent(sessionId);
    if (action === 'message') return { data: sessions.get(id) ?? [] };
    if (action === 'fork' && init?.method === 'POST') {
      onForkRequested();
      const source = sessions.get(id)!;
      const before = init.body?.before;
      const end = before ? source.findIndex(message => message.id === before) : source.length;
      const childId = `ses_child_${++ordinal}`;
      sessions.set(childId, source.slice(0, end).map((message, index) => ({ ...message, id: `${childId}_${index}` })));
      lineage.set(childId, { sessionID: id, boundary: before ? { type: 'before', messageID: before } : { type: 'through', messageID: source.at(-1)?.id } });
      return { data: { id: childId } };
    }
    if (init?.method === 'DELETE') {
      sessions.delete(id);
      return {};
    }
    if (!action && sessions.has(id)) return { data: { id, ...(lineage.has(id) ? { fork: lineage.get(id) } : {}) } };
    throw new Error(`Unexpected route: ${route}`);
  });
  return { client: { request } as unknown as OpencodeServerLease, sessions };
}

it('bounds the child at the checkpoint when a source turn lands between the read and the fork', async () => {
  let admitted = false;
  const server = createServer(() => {
    if (admitted) return;
    admitted = true;
    server.sessions.get('ses_source')!.push({ id: 'msg_running', type: 'user' });
  });

  const childId = await forkOpencodeHTTPSession(server.client, 'ses_source', 'msg_reply');

  expect(server.sessions.get(childId)?.map(message => message.type)).toEqual(['user', 'assistant']);
  expect([...server.sessions.keys()]).toEqual(['ses_source', childId]);
  expect(server.sessions.get('ses_source')).toHaveLength(3);
});

it('deletes an unbounded child whose history cannot be verified', async () => {
  const server = createServer();
  const request = server.client.request as Mock;
  const serve = request.getMockImplementation()!;
  request.mockImplementation(async (route: string, init?: { method?: string }) => {
    if (route.startsWith('/api/session/ses_child_1/message')) throw new Error('History read failed');
    return serve(route, init);
  });

  await expect(forkOpencodeHTTPSession(server.client, 'ses_source', 'msg_reply')).rejects.toThrow('History read failed');
  expect([...server.sessions.keys()]).toEqual(['ses_source']);
});

describe('a fork whose transcript still carries its ancestors\' ids', () => {
  const exchange = (user: string, reply: string, created: number): Row[] => [
    { id: user, type: 'user', time: { created } },
    { id: reply, type: 'assistant', time: { created: created + 1 } },
    { id: `${reply}_idle`, type: 'idle', time: { created: created + 2 } },
  ];
  /** A source with two settled exchanges: rows 0-2 and 3-5. */
  const createSource = () => createServer(undefined, [...exchange('u1', 'a1', 10), ...exchange('u2', 'a2', 20)]);
  const ownTurn = (rows: Row[], name: string, created: number) => rows.push(...exchange(`${name}_user`, `${name}_reply`, created));
  const resolve = (server: ReturnType<typeof createServer>, sessionId: string, resumeAt: string) =>
    readOpencodeCheckpoint(server.client, sessionId, resumeAt, 'assistant').then(({ rows, index }) => rows[index].id);

  it('resolves an inherited reply to its copy, and refuses a source reply past the fork\'s boundary', async () => {
    const server = createSource();
    const child = await forkOpencodeHTTPSession(server.client, 'ses_source', 'a1');
    // The child's own reply lands at the index the source's later reply has.
    ownTurn(server.sessions.get(child)!, 'c', 30);
    expect(await resolve(server, child, 'a1')).toBe(`${child}_1`);
    await expect(resolve(server, child, 'a2')).rejects.toThrow(/checkpoint not found/);
    await expect(resolve(server, child, 'u1')).rejects.toThrow(/checkpoint not found/);
  });

  it('resolves the last reply a fork copied through the source\'s end', async () => {
    const server = createServer(undefined, [...exchange('u1', 'a1', 10), { id: 'u2', type: 'user', time: { created: 20 } }, { id: 'a2', type: 'assistant', time: { created: 21 } }]);
    // The reply is still the source's last row, so the fork is unbounded and records a `through` boundary.
    const child = await forkOpencodeHTTPSession(server.client, 'ses_source', 'a2');
    ownTurn(server.sessions.get(child)!, 'c', 30);
    server.sessions.get('ses_source')!.push(...exchange('u3', 'a3', 40));
    expect(await resolve(server, child, 'a2')).toBe(`${child}_4`);
    await expect(resolve(server, child, 'a3')).rejects.toThrow(/checkpoint not found/);
  });

  it('resolves through two forks, within the narrower copy', async () => {
    const server = createSource();
    const child = await forkOpencodeHTTPSession(server.client, 'ses_source', 'a2');
    ownTurn(server.sessions.get(child)!, 'c', 30);
    const grandchild = await forkOpencodeHTTPSession(server.client, child, 'a1');
    ownTurn(server.sessions.get(grandchild)!, 'g', 40);
    expect(await resolve(server, grandchild, 'a1')).toBe(`${grandchild}_1`);
    // The child copied `a2`, but the grandchild stopped before it; its row there is its own reply.
    await expect(resolve(server, grandchild, 'a2')).rejects.toThrow(/checkpoint not found/);
  });

  it('refuses an inherited reply the fork replaced natively, creating no fork', async () => {
    const server = createSource();
    const child = await forkOpencodeHTTPSession(server.client, 'ses_source', 'a2');
    // Another OpenCode client reverts the child to before its second exchange and sends a replacement there.
    const rows = server.sessions.get(child)!;
    rows.splice(3);
    ownTurn(rows, 'replacement', 50);
    const before = server.sessions.size;
    await expect(forkOpencodeHTTPSession(server.client, child, 'a2')).rejects.toThrow(/checkpoint not found/);
    expect(server.sessions.size).toBe(before);
  });
});
