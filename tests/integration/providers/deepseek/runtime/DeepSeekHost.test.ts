import { globalAgent } from 'node:http';

import { ASYNC_WAIT_TIMEOUT_MS, deferred } from '@test/helpers/async';
import { NativePeer } from '@test/helpers/deepseek/NativePeer';
import { nativeRequest } from '@test/helpers/deepseek/NativeRequest';

let peer: NativePeer;

beforeEach(async () => {
  peer = new NativePeer();
  peer.onCall = method => method === 'session/list' ? { items: [] } : `${method} answered`;
  await peer.open();
});
afterEach(async () => { vi.useRealTimers(); await peer.close(); });

it('runs one fork at a time and lets only an ephemeral fork hold a token, withdrawn even when native refuses', async () => {
  let releaseFirst!: () => void;
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  peer.onCall = async (method, args) => {
    if (method === 'session/list') return { items: [] };
    if (method !== 'session/fork') return `${method} answered`;
    if (nativeRequest(args).sessionId === 'refused') throw Object.assign(new Error('fork refused'), { code: 'session/fork-unavailable' });
    if (peer.calls.filter(call => call.method === 'session/fork').length === 1) await held;
    return { sessionId: `fork-${peer.calls.filter(call => call.method === 'session/fork').length}` };
  };
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    expect(lease.ephemeral).toBe(true);
    // A persistent fork of the same parent and checkpoint would claim the token if it reached native concurrently.
    const ephemeral = lease.fork({ sessionId: 'saved', atSeq: 4 }, true);
    const persistent = lease.fork({ sessionId: 'saved', atSeq: 4 }, false);
    await until(() => peer.calls.some(call => call.method === 'session/fork'));
    await flush();
    expect(peer.calls.filter(call => call.method === 'session/fork')).toHaveLength(1);
    releaseFirst();
    expect(await ephemeral).toBe('fork-1');
    expect(await persistent).toBe('fork-2');
    await expect(lease.fork({ sessionId: 'refused', atSeq: 1 }, true)).rejects.toThrow('fork refused');
    expect(await lease.fork({ sessionId: 'saved', atSeq: 4 }, false)).toBe('fork-4');
    expect(lifecycle.ephemeralForks).toEqual([
      { parent: 'saved', atSeq: 4, forksAtOffer: 0, forksAtWithdraw: 1 },
      { parent: 'refused', atSeq: 1, forksAtOffer: 2, forksAtWithdraw: 3 },
    ]);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('refuses an ephemeral fork on a process whose plugin is not ready instead of letting native store it', async () => {
  const { deepseek, lifecycle } = peer.host({ ephemeralReady: false });
  try {
    const lease = await deepseek.attach();
    await expect(lease.fork({ sessionId: 'saved', atSeq: 1 }, true)).rejects.toThrow(/ephemeral/i);
    expect(peer.calls.some(call => call.method === 'session/fork')).toBe(false);
    expect(lifecycle.ephemeralForks).toEqual([]);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('keeps an ephemeral fork token until native work ends: no client deadline, and an ambiguous failure retires the process first', async () => {
  let finish!: () => void;
  const slow = new Promise<void>(resolve => { finish = resolve; });
  peer.onCall = async (method, args) => {
    if (method === 'session/list') return { items: [] };
    if (method !== 'session/fork') return `${method} answered`;
    if (nativeRequest(args).atSeq === 1) { await slow; return { sessionId: 'slow-fork' }; }
    // A failure native did not classify: the fork may still complete inside the process.
    throw new Error('connection reset');
  };
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    // Only the client deadline is virtual; the fixture server answers on immediates.
    vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const forking = lease.fork({ sessionId: 'saved', atSeq: 1 }, true);
    forking.catch(() => undefined);
    await peer.waitForCall('session/fork');
    // Native forks have no cancellation; a client deadline would withdraw the token while native still forks.
    vi.advanceTimersByTime(120_000);
    await flush();
    expect(lifecycle.ephemeralForks[0].forksAtWithdraw).toBeUndefined();
    finish();
    expect(await forking).toBe('slow-fork');
    vi.useRealTimers();

    const lost = vi.fn();
    lease.onLost(lost);
    await expect(lease.fork({ sessionId: 'saved', atSeq: 2 }, true)).rejects.toThrow('connection reset');
    // The token stays published until the process that might still claim it is gone.
    expect(lifecycle.ephemeralForks[1]).toEqual({ parent: 'saved', atSeq: 2, forksAtOffer: 1 });
    expect(lifecycle.disposed).toBe(1);
    expect(lost).toHaveBeenCalledWith('transport', expect.any(Error));
    lease.release();
  } finally { await deepseek.dispose(); }
});

it.each([false, true])('retires the process after an unclassified failure of any fork (ephemeral %s) so the unfinished fork cannot claim a later token', async ephemeralFork => {
  peer.onCall = async (method, args) => {
    if (method === 'session/list') return { items: [] };
    if (method !== 'session/fork') return `${method} answered`;
    if (nativeRequest(args).atSeq === 9) throw Object.assign(new Error('native refused'), { code: 'session/fork-unavailable' });
    throw new Error('connection reset');
  };
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    // A native refusal proves no fork exists and keeps the process.
    await expect(lease.fork({ sessionId: 'saved', atSeq: 9 }, ephemeralFork)).rejects.toThrow('native refused');
    expect(lifecycle.disposed).toBe(0);
    const lost = vi.fn();
    lease.onLost(lost);
    await expect(lease.fork({ sessionId: 'saved', atSeq: 2 }, ephemeralFork)).rejects.toThrow('connection reset');
    expect(lifecycle.disposed).toBe(1);
    expect(lost).toHaveBeenCalledWith('transport', expect.any(Error));
    // Only a refused ephemeral fork withdrew its token; the unfinished one stays offered until its process is gone.
    expect(lifecycle.ephemeralForks).toEqual(ephemeralFork
      ? [{ parent: 'saved', atSeq: 9, forksAtOffer: 0, forksAtWithdraw: 1 }, { parent: 'saved', atSeq: 2, forksAtOffer: 1 }] : []);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it.each([true, false])('retires the process when a native fork never settles instead of blocking every later fork (plugin ready %s)', async ready => {
  peer.onCall = async method => {
    if (method === 'session/list') return { items: [] };
    if (method === 'session/fork') return new Promise(() => {});
    return `${method} answered`;
  };
  const { deepseek, lifecycle } = peer.host({ ephemeralReady: ready });
  try {
    const lease = await deepseek.attach();
    vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    // Without the plugin the unfinished fork could still persist an orphan after Claudian reported it failed.
    const hung = lease.fork({ sessionId: 'saved', atSeq: 1 }, ready);
    const queued = lease.fork({ sessionId: 'saved', atSeq: 1 }, false);
    const settled = vi.fn();
    hung.then(settled, settled); queued.then(settled, settled);
    await peer.waitForCall('session/fork');
    // Native forks may legitimately wait on MCP discovery; minutes pass before the Host gives up.
    vi.advanceTimersByTime(4 * 60_000);
    await flush();
    expect(settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
    await expect(hung).rejects.toThrow(/did not finish/);
    await expect(queued).rejects.toThrow();
    expect(lifecycle.disposed).toBe(1);
    // The queued fork never reached native: the retired process received no second fork.
    expect(peer.calls.filter(call => call.method === 'session/fork')).toHaveLength(1);
    expect(lifecycle.ephemeralForks).toEqual(ready ? [{ parent: 'saved', atSeq: 1, forksAtOffer: 0 }] : []);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('retires the process when a refused fork\'s token cannot be withdrawn, but keeps a fork that claimed its token', async () => {
  peer.onCall = async (method, args) => {
    if (method === 'session/list') return { items: [] };
    if (method !== 'session/fork') return `${method} answered`;
    if (nativeRequest(args).atSeq === 9) throw Object.assign(new Error('native refused'), { code: 'session/fork-unavailable' });
    return { sessionId: 'side' };
  };
  const { deepseek, lifecycle } = peer.host({ failWithdrawals: true });
  try {
    const lease = await deepseek.attach();
    // The successful fork claimed its token, so a stale entry can never be claimed again.
    expect(await lease.fork({ sessionId: 'saved', atSeq: 4 }, true)).toBe('side');
    expect(lifecycle.disposed).toBe(0);
    // A refused fork leaves its token unclaimed; a later durable fork of that checkpoint would take it.
    await expect(lease.fork({ sessionId: 'saved', atSeq: 9 }, true)).rejects.toThrow('native refused');
    expect(lifecycle.disposed).toBe(1);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('lets a caller stop waiting for its fork and never starts a fork whose lease or process is gone', async () => {
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  peer.onCall = async method => {
    if (method === 'session/list') return { items: [] };
    if (method !== 'session/fork') return `${method} answered`;
    await held;
    return { sessionId: 'side' };
  };
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    const other = await deepseek.attach();
    const stop = new AbortController();
    const waiting = lease.fork({ sessionId: 'saved', atSeq: 4 }, true, stop.signal);
    const queued = other.fork({ sessionId: 'saved', atSeq: 5 }, false);
    await until(() => peer.calls.some(call => call.method === 'session/fork'));
    stop.abort();
    await expect(waiting).rejects.toThrow(/cancel/i);
    // The Host keeps the token until native settles, whatever the caller does.
    expect(lifecycle.ephemeralForks[0].forksAtWithdraw).toBeUndefined();
    other.release();
    finish();
    await expect(queued).rejects.toThrow(/released/);
    await until(() => lifecycle.ephemeralForks[0].forksAtWithdraw !== undefined);
    expect(peer.calls.filter(call => call.method === 'session/fork')).toHaveLength(1);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it.each([true, false])('hands out ephemeral identities only from a process whose plugin is ready (%s)', async ready => {
  const { deepseek } = peer.host({ ephemeralReady: ready });
  try {
    const lease = await deepseek.attach();
    const mint = (): string => { try { return lease.ephemeralSessionId(); } catch (error) { return `refused: ${(error as Error).message}`; } };
    expect(mint()).toMatch(ready ? /^claudian-ephemeral-[0-9a-f-]{36}$/ : /^refused: DeepSeek cannot keep this session ephemeral/);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it.each([true, false])('reports per process whether ephemeral sessions are available (%s) and tells processes apart', async ready => {
  const { deepseek, lifecycle } = peer.host({ ephemeralReady: ready });
  try {
    const first = await deepseek.attach();
    expect(first.ephemeral).toBe(ready);
    const second = await deepseek.attach();
    expect(second.generation).toBe(first.generation);
    lifecycle.exit();
    first.release(); second.release();
    const replacement = await deepseek.attach();
    expect(replacement.generation).not.toBe(first.generation);
    replacement.release();
  } finally { await deepseek.dispose(); }
});

it('shares one startup between attachments and reads, then stops only after the last user idles', async () => {
  let release!: () => void;
  const startup = new Promise<void>(resolve => { release = resolve; });
  // Idle timers are virtual so no wall-clock delay can stand in for the lease holding the process.
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const { deepseek, lifecycle } = peer.host({ idleMs: 30, beforeStart: () => startup });
  try {
    const attaching = deepseek.attach();
    const reading = deepseek.read(reader => reader.call('models/catalog'));
    release();
    const lease = await attaching;
    expect(await reading).toBe('models/catalog answered');
    expect(lifecycle.starts).toBe(1);
    // The read has left; only the held lease keeps the process past many idle periods.
    vi.advanceTimersByTime(300);
    await flush();
    expect(lifecycle.disposed).toBe(0);
    lease.release();
    vi.advanceTimersByTime(29);
    await flush();
    expect(lifecycle.disposed).toBe(0);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    await until(() => lifecycle.disposed === 1);
    expect(await deepseek.read(reader => reader.call('session/projections', { request: { sessionId: 'saved' } }))).toBe('session/projections answered');
    expect(lifecycle.starts).toBe(2);
    await expect(deepseek.read(reader => reader.call('session/create'))).rejects.toThrow(/cannot call session\/create/);
  } finally { await deepseek.dispose(); }
});

it('keeps a shared startup for remaining users when one waiter cancels, and fences transitions', async () => {
  const startup = deferred();
  const { deepseek, lifecycle } = peer.host({ beforeStart: () => startup.promise });
  try {
    const aborted = new AbortController();
    const cancelled = deepseek.read(reader => reader.call('models/catalog'), aborted.signal);
    const kept = deepseek.read(reader => reader.call('models/catalog'));
    aborted.abort();
    await expect(cancelled).rejects.toThrow(/abort|cancel/);
    startup.resolve();
    expect(await kept).toBe('models/catalog answered');
    await deepseek.beginTransition();
    expect(lifecycle.disposed).toBe(1);
    const waiting = deepseek.read(reader => reader.call('models/catalog'));
    // Launch resolution and spawn are microtask continuations; an unfenced read would have started by now.
    await flush();
    expect(lifecycle.starts).toBe(1);
    deepseek.endTransition();
    expect(await waiting).toBe('models/catalog answered');
    expect(lifecycle.starts).toBe(2);
  } finally { startup.resolve(); await deepseek.dispose(); }
});

it('notifies attachments when the process exits and starts a replacement only after the old one released its writers', async () => {
  let finishTeardown!: () => void;
  const teardown = new Promise<void>(resolve => { finishTeardown = resolve; });
  const { deepseek, lifecycle } = peer.host({ onDispose: () => teardown });
  try {
    const lease = await deepseek.attach();
    const lost = vi.fn();
    lease.onLost(lost);
    lifecycle.exit();
    expect(lost).toHaveBeenCalledWith('process-exited', expect.any(Error));
    const replacement = deepseek.attach();
    // Launch resolution and spawn are microtask continuations; only the held teardown can delay the replacement.
    await flush();
    expect(lifecycle.starts).toBe(1);
    finishTeardown();
    (await replacement).release();
    expect(lifecycle.starts).toBe(2);
    lease.release();
  } finally { finishTeardown(); await deepseek.dispose(); }
});

it('never hands out a lease on a process that exited while startup was finishing', async () => {
  const { deepseek, lifecycle } = peer.host();
  try {
    peer.onCall = method => { if (method === 'session/list') lifecycle.exit(); return { items: [] }; };
    await expect(deepseek.attach()).rejects.toThrow(/exited/);
    peer.onCall = method => method === 'session/list' ? { items: [] } : `${method} answered`;
    const lease = await deepseek.attach();
    expect(await lease.client.call('models/catalog')).toBe('models/catalog answered');
    expect(lifecycle.starts).toBe(2);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('keeps one live mux while reconnecting the live process through a roster failure and a socket that drops again', async () => {
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    const losses: string[] = [];
    lease.onLost(loss => losses.push(loss));
    const lists = (): number => peer.calls.filter(call => call.method === 'session/list').length;
    const before = lists();
    const sockets = openSockets();
    let drops = 0;
    lease.client.onDisconnect(() => { drops++; });
    peer.onCall = async method => {
      if (method !== 'session/list') return `${method} answered`;
      if (lists() === before + 1) throw new Error('roster unavailable');
      if (lists() === before + 2) {
        // Native's heartbeat terminates a stalled client again after the reconnected socket subscribed to its streams.
        dropHost();
        await settle(() => drops === 2);
      }
      return { items: [] };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    dropHost();
    // Let the client consume each failed roster exchange before advancing its retry delay.
    for (const attempt of [1, 2]) {
      await settle(() => lists() === before + attempt && !httpInFlight());
      vi.advanceTimersToNextTimer();
    }
    await settle(() => lists() === before + 3);
    vi.useRealTimers();
    await until(() => [...peer.streams.values()].some(stream => stream.endpoint === 'session/control' && stream.socket.readyState === stream.socket.OPEN));
    await until(() => openSockets() === sockets);
    expect(losses).toEqual([]);
    expect(lifecycle.disposed).toBe(0);
    lease.release();
  } finally { await deepseek.dispose(); }
});

it('retries a failed reconnection of the live process, failing attached sessions and replacing it only when the budget ends', async () => {
  const { deepseek, lifecycle } = peer.host();
  try {
    const lease = await deepseek.attach();
    const losses: Array<[string, Error]> = [];
    lease.onLost((loss, error) => losses.push([loss, error]));
    const lists = (): number => peer.calls.filter(call => call.method === 'session/list').length;
    let hang = false;
    let hung = 0;
    // Late in the budget native stops answering the roster; its request must not outlive the budget.
    peer.onCall = method => method !== 'session/list' ? `${method} answered`
      : hang ? (hung++, new Promise<never>(() => {})) : Promise.reject(new Error('roster unavailable'));
    // The fixture server answers on immediates; reconnection waits and client deadlines run on the fake clock.
    vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    // The budget starts when the client observes the close, which is real I/O. The Host subscribed at boot, before this
    // listener, so once it runs the budget timer exists on the fake clock; advancing earlier would spend budget time.
    let observed = false;
    lease.client.onDisconnect(() => { observed = true; });
    let attempts = 0;
    lease.roster.onReset(() => { attempts++; });
    const listed = lists();
    dropHost();
    for (const deadline = realNow() + ASYNC_WAIT_TIMEOUT_MS; !observed && realNow() < deadline;) await flush();
    expect(observed).toBe(true);
    // The budget timer was armed at this virtual instant.
    const budgetEnds = Date.now() + 60_000;
    /** Fires the Host's pending backoff, which starts its next attempt. */
    const startNextAttempt = async (): Promise<void> => {
      for (const started = attempts; attempts === started;) {
        expect(Date.now()).toBeLessThan(budgetEnds);
        vi.advanceTimersToNextTimer();
        await flush();
      }
    };
    for (let attempt = 1; ; attempt++) {
      // Each attempt connects and asks native's roster over real I/O. Once its roster request has reached native and the
      // client's HTTP exchange has ended, the failure was consumed in that turn and the Host is waiting on its backoff.
      await settle(() => lists() === listed + attempt && !httpInFlight());
      if (Date.now() >= budgetEnds - 10_000) break;
      await startNextAttempt();
    }
    expect(lists()).toBeGreaterThan(5);
    // Late in the budget native stops answering; the next attempt's roster request reaches it and stays outstanding.
    hang = true;
    await startNextAttempt();
    await settle(() => hung === 1);
    // Its own 30-second deadline cannot elapse before the budget ends, so this request is outstanding at expiry.
    vi.advanceTimersByTime(budgetEnds - Date.now() - 1);
    await flush();
    expect(hung).toBe(1);
    expect(losses).toEqual([]);
    expect(lifecycle.disposed).toBe(0);
    vi.advanceTimersByTime(1);
    // Socket teardown is real I/O: bound the wait by real time, not by a count of flushes a loaded runner can exhaust.
    for (const deadline = realNow() + ASYNC_WAIT_TIMEOUT_MS; !losses.length && realNow() < deadline;) await flush();
    vi.useRealTimers();
    expect(losses).toHaveLength(1);
    const [[loss, error]] = losses;
    expect(loss).toBe('transport');
    expect(error.message).toMatch(/roster unavailable/);
    await until(() => lifecycle.disposed === 1);
    // Only the fixture's own client remains: no attempt's socket outlives the process.
    await until(() => openSockets() === 1);
    lease.release();
    peer.onCall = method => method === 'session/list' ? { items: [] } : `${method} answered`;
    const replacement = await deepseek.attach();
    expect(await replacement.client.call('models/catalog')).toBe('models/catalog answered');
    expect(lifecycle.starts).toBe(2);
    replacement.release();
  } finally { await deepseek.dispose(); }
});

/** Native's heartbeat terminating the Host's mux; the fixture's own client keeps its socket. */
function dropHost(): void {
  for (const stream of peer.streams.values()) if (stream.endpoint === 'session/control') stream.socket.terminate();
}

/** Distinct open mux sockets at the native peer, including the fixture's own client. */
function openSockets(): number {
  return new Set([...peer.streams.values()].filter(stream => stream.socket.readyState === stream.socket.OPEN).map(stream => stream.socket)).size;
}

// Captured before any test fakes timers, so waits on real I/O stay bounded by real time.
const realNow = performance.now.bind(performance);

/** Waits on real I/O for a lifecycle point; the real-time bound only reports a missing signal. */
async function settle(predicate: () => boolean): Promise<void> {
  for (const deadline = realNow() + ASYNC_WAIT_TIMEOUT_MS; !predicate() && realNow() < deadline;) await flush();
  expect(predicate()).toBe(true);
}

/** Whether a client HTTP exchange is still open: the agent releases its socket once the response has ended. */
function httpInFlight(): boolean {
  return Object.values(globalAgent.sockets).some(sockets => sockets?.length);
}

/** Settles every pending microtask continuation. */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + ASYNC_WAIT_TIMEOUT_MS;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Host fixture timed out.'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
