import { ASYNC_WAIT_TIMEOUT_MS } from '@test/helpers/async';
import { jobsOf, NativePeer, rootFollow } from '@test/helpers/deepseek/NativePeer';
import { nativeRequest } from '@test/helpers/deepseek/NativeRequest';
import { testDate } from '@test/helpers/testClock';

import { DeepSeekSessionObserver } from '@/providers/deepseek/execution/DeepSeekSessionObserver';
import { DeepSeekRoster } from '@/providers/deepseek/runtime/DeepSeekRoster';

let peer: NativePeer;
let roster: DeepSeekRoster;
let observer: DeepSeekSessionObserver | undefined;
const row = (sessionId: string, extra = {}) => ({ sessionId, running: false, agentAvailable: true, ...extra });

beforeEach(async () => {
  peer = new NativePeer(); await peer.open();
  roster = new DeepSeekRoster(peer.client, error => { throw error; });
});
afterEach(async () => { observer?.dispose(); observer = undefined; roster.dispose(); await peer.close(); });

function observe(rootId: string): DeepSeekSessionObserver {
  roster.claim(rootId, () => {});
  return new DeepSeekSessionObserver(peer.client, roster, rootId, () => {}, error => { throw error; });
}

it('keeps status changes during roster loading and waits for descendant job baselines', async () => {
  let releaseRoster!: (value: unknown) => void;
  let childJobs!: (value: unknown) => void;
  peer.onCall = () => new Promise(resolve => { releaseRoster = resolve; });
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/control') send({ type: 'baseline', value: { projections: { root: { values: { subagentCatalog: [{ id: 'child', mode: 'one-shot' }, { id: 'cold', mode: 'continuable' }] } }, child: { values: { subagent: { mode: 'one-shot', seq: 1 } } } } } });
    if (endpoint === 'session/follow') send({ type: 'snapshot', cursor: 0, records: [], projections: { asOfSeq: 0, values: {} } });
    if (endpoint === 'job/list') {
      if (nativeRequest(args).sessionId === 'child') childJobs = send;
      else send({ type: 'rows', jobs: [{ id: 'unowned', status: 'running' }] });
    }
  };
  const listing = roster.start();
  observer = observe('root');
  const ready = observer.start();
  await until(() => !!releaseRoster);
  peer.send('$events', { type: 'emit', event: 'api-session/status', args: ['root', true] });
  releaseRoster({ items: [row('root', { parentSessionId: 'source' }), row('child', { parentSessionId: 'root', origin: 'subagent' }), row('cold', { parentSessionId: 'root', origin: 'subagent', agentAvailable: false }), row('sibling')] });
  await listing;
  await until(() => !!childJobs);
  expect(observer.hasWork()).toBe(true);
  childJobs({ type: 'rows', jobs: [{ id: 'child-job', owner: 'child', status: 'running' }, { id: 'foreign', owner: 'sibling', status: 'running' }] });
  await ready;
  expect(observer.permissionBoundaryAvailable()).toBe(false);
  peer.send('$events', { type: 'emit', event: 'api-session/status', args: ['root', false] });
  await until(() => observer!.permissionBoundaryAvailable());
  expect(observer.hasWork()).toBe(true);
  expect(observer.ownedJobs()).toEqual([{ id: 'child-job', owner: 'child', status: 'running' }]);
  expect([...peer.streams.values()].filter(s => s.endpoint === 'session/follow').map(s => nativeRequest(s.args).address)).toEqual(expect.arrayContaining([
    { kind: 'session', sessionId: 'root' }, { kind: 'subagent', childSessionId: 'child', parentSessionId: 'root', mode: 'one-shot' },
  ]));
  expect([...peer.streams.values()].some(s => JSON.stringify(s.args).includes('cold'))).toBe(false);
  childJobs({ type: 'rows', jobs: [] });
  await until(() => !observer!.hasWork());
});

it('follows a native child only after its durable identity, and keeps it busy until then', async () => {
  const rejected: unknown[] = [];
  const errors: Error[] = [];
  peer.onCall = () => ({ items: [row('root'), row('child', { parentSessionId: 'root', origin: 'subagent', running: true })] });
  peer.onOpen = (endpoint, args, send, fail) => {
    if (endpoint === 'session/control') send({ type: 'baseline', value: { projections: { root: { values: { subagentCatalog: [{ id: 'child', mode: 'one-shot', label: 'task' }] } }, child: { values: { subagent: null } } } } });
    if (endpoint === 'session/follow') {
      // rc.2 validates the child's durable descriptor identity before following.
      if (nativeRequest(args).address!.kind === 'subagent' && !(roster.projection('child')?.subagent)) {
        rejected.push(nativeRequest(args).address); fail!({ code: 'subagent/catalog-diagnostic', message: 'subagent descriptor is corrupt' }); return;
      }
      send({ type: 'snapshot', cursor: 0, records: [], projections: { asOfSeq: 0, values: {} } });
    }
    if (endpoint === 'job/list') send({ type: 'rows', jobs: [] });
  };
  await roster.start();
  roster.claim('root', () => {});
  observer = new DeepSeekSessionObserver(peer.client, roster, 'root', () => {}, error => errors.push(error));
  const ready = observer.start();
  // The first reconcile already ran; the peer has handled its opens and the client their replies.
  await streamBarrier();
  expect(rejected).toEqual([]);
  expect(errors).toEqual([]);
  expect(observer.hasWork()).toBe(true);
  peer.send('session/control', { type: 'projection', sessionId: 'child', seq: 3, changes: [{ key: 'subagent', val: { mode: 'one-shot', label: 'task', seq: 3 } }] });
  await ready;
  expect([...peer.streams.values()].filter(s => s.endpoint === 'session/follow').map(s => nativeRequest(s.args).address)).toContainEqual(
    { kind: 'subagent', childSessionId: 'child', parentSessionId: 'root', mode: 'one-shot' });
  expect(rejected).toEqual([]);
  expect(errors).toEqual([]);
});

it('closes the permission boundary while a native tool call is unresolved', async () => {
  peer.onCall = () => ({ items: [row('root')] });
  peer.onOpen = (endpoint, _args, send) => {
    if (endpoint === 'session/control') send({ type: 'baseline', value: { projections: {} } });
    if (endpoint === 'session/follow') send({ type: 'snapshot', cursor: 0, records: [], projections: { asOfSeq: 0, values: {} } });
    if (endpoint === 'job/list') send({ type: 'rows', jobs: [] });
  };
  await roster.start();
  observer = observe('root');
  await observer.start();
  expect(observer.permissionBoundaryAvailable()).toBe(true);
  const event = (type: string, data: unknown) => peer.send('session/follow', { type: 'event', event: { type, seq: 1, time: testDate().getTime(), data } }, rootFollow('root'));
  // No turn boundary is followed, so only the unresolved call can hold the boundary.
  event('tool/call', { callId: 'bash-1', name: 'bash', arguments: '{}' });
  await until(() => observer!.hasWork());
  expect(observer.permissionBoundaryAvailable()).toBe(false);
  event('tool/result', { message: { toolCallId: 'bash-1' } });
  await until(() => observer!.permissionBoundaryAvailable());
  expect(observer.hasWork()).toBe(false);
});

it('projects restored queues and makes disconnect unknown until all baselines return', async () => {
  peer.onCall = () => ({ items: [row('root')] });
  peer.onOpen = (endpoint, _args, send) => {
    if (endpoint === 'session/control') send({ type: 'baseline', value: { projections: { root: { asOfSeq: 4, values: { inbox: { 'next-turn': [{ id: 'queued', content: [{ type: 'text', text: 'old task' }], source: { kind: 'user', rpcId: 'old' } }] } } } } } });
    if (endpoint === 'session/follow') send({ type: 'snapshot', cursor: 4, records: [], projections: { asOfSeq: 4, values: {} } });
    if (endpoint === 'job/list') send({ type: 'rows', jobs: [] });
  };
  await roster.start();
  observer = observe('root');
  await observer.start();
  expect(observer.queuedItems('root')).toMatchObject([{ id: 'queued', source: { rpcId: 'old' } }]);
  expect(observer.hasWork()).toBe(true);
  roster.reset();
  expect(observer.permissionBoundaryAvailable()).toBe(false);
  expect(observer.hasWork()).toBe(true);
});

describe('background tasks', () => {
  const time = testDate().getTime();
  const record = (seq: number, type: string, data: unknown) => ({ type: 'event', event: { type, seq, time, data } });
  const job = (call: Record<string, string>) => ({ jobId: 'job', owner: 'root', kind: 'bash', label: 'sleep 6', startedAt: time, toolCall: call });

  async function observeRoot(records: unknown[]): Promise<DeepSeekSessionObserver> {
    peer.onCall = () => ({ items: [row('root')] });
    peer.onOpen = (endpoint, _args, send) => {
      if (endpoint === 'session/control') send({ type: 'baseline', value: { projections: {} } });
      if (endpoint === 'session/follow') send({ type: 'snapshot', cursor: records.length, records });
      if (endpoint === 'job/list') send({ type: 'rows', jobs: [{ id: 'job', owner: 'root', kind: 'bash', label: 'sleep 6', status: 'running', startedAt: time }] });
    };
    await roster.start();
    const observing = observe('root');
    await observing.start();
    return observing;
  }

  it('keeps a foreground job a re-follow finds still running out of the list', async () => {
    observer = await observeRoot([record(0, 'turn/start', { turn: 1 }), record(1, 'tool/call', { callId: 'fg', name: 'bash' }), record(2, 'job/registered', job({ callId: 'fg', rootCallId: 'fg' }))]);
    expect(observer.backgroundTasks(() => undefined)).toEqual([]);
    expect(observer.ownedJobs()).toMatchObject([{ id: 'job' }]);
    expect(observer.hasWork()).toBe(true);
  });

  it('drops a settled job that the coalesced job list still names running', async () => {
    observer = await observeRoot([]);
    // fg.jsonl: the list reports the settlement ~100 ms after `tool/result`.
    peer.send('session/follow', record(1, 'tool/call', { callId: 'fg', name: 'bash' }), rootFollow('root'));
    peer.send('session/follow', record(2, 'job/registered', job({ callId: 'fg', rootCallId: 'fg' })), rootFollow('root'));
    peer.send('session/follow', record(3, 'job/settled', { jobId: 'job', owner: 'root' }), rootFollow('root'));
    peer.send('session/follow', record(4, 'tool/result', { message: { toolCallId: 'fg', content: [] } }), rootFollow('root'));
    await streamBarrier();
    expect(observer.backgroundTasks(() => undefined)).toEqual([]);
    expect(observer.ownedJobs()).toEqual([]);
    expect(observer.hasWork()).toBe(false);

    peer.send('job/list', { type: 'rows', jobs: [
      { id: 'job', owner: 'root', status: 'running' },
      { id: 'other', owner: 'root', status: 'stopping' },
    ] }, jobsOf('root'));
    await streamBarrier();
    expect(observer.backgroundTasks(() => undefined)).toMatchObject([{ id: 'other' }]);
    expect(observer.ownedJobs()).toEqual([{ id: 'other', owner: 'root', status: 'stopping' }]);
    expect(observer.hasWork()).toBe(true);
  });

  it('lists a code-mode job once its sub-call returns', async () => {
    observer = await observeRoot([]);
    peer.send('session/follow', record(1, 'tool/call', { callId: 'code', name: 'run_code' }), rootFollow('root'));
    peer.send('session/follow', record(2, 'tool/ptc-dispatch-start', { rootCallId: 'code', subCallId: 'code:ptc:1', name: 'bash' }), rootFollow('root'));
    peer.send('session/follow', record(3, 'job/registered', job({ callId: 'code:ptc:1', rootCallId: 'code' })), rootFollow('root'));
    await streamBarrier();
    expect(observer.backgroundTasks(() => undefined)).toEqual([]);
    // code.jsonl: the shell's sub-call returns while `run_code` keeps running.
    peer.send('session/follow', record(4, 'tool/ptc-dispatch', { rootCallId: 'code', subCallId: 'code:ptc:1', name: 'bash' }), rootFollow('root'));
    await streamBarrier();
    expect(observer.backgroundTasks(() => undefined)).toEqual([{ id: 'job', kind: 'shell', description: 'sleep 6', since: time }]);
  });
});

/** Resolves once the peer handled every stream the client opened before it, and the client received their replies. */
async function streamBarrier(): Promise<void> {
  let replied = false;
  const off = peer.client.subscribe('job/list', { request: { sessionId: 'barrier' } }, () => { replied = true; }, () => { replied = true; });
  try { await until(() => replied); } finally { off(); }
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + ASYNC_WAIT_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Native fixture condition timed out.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
