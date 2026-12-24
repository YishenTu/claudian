import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { capturedSelectionPrompt, capturedSelections } from '@test/helpers/capturedSelections';
import { createConfig, createHost, createRequest } from '@test/helpers/providers/pi/PiExecutionFixture';
import { PiNativeProcess } from '@test/helpers/providers/pi/PiNativeProcess';
import { testTime } from '@test/helpers/testClock';
import spawn from 'cross-spawn';

import {
  isSteerableExecutionSession,
  type ProviderExecutionEvent,
  type ProviderExecutionSession,
  type ProviderSessionEvent,
} from '@/core/execution';
import type { Conversation, SubagentInfo } from '@/core/types';
import { PiExecutionBackend } from '@/providers/pi/execution/PiExecutionBackend';
import { PiConversationHistoryService } from '@/providers/pi/history/PiConversationHistoryService';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

const sessions: ProviderExecutionSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  vi.mocked(spawn).mockReset();
});

async function collect(
  events: AsyncIterable<ProviderExecutionEvent>,
  observe: (event: ProviderExecutionEvent) => void = () => undefined,
): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) {
    collected.push(event);
    observe(event);
  }
  return collected;
}

function eventSignal(predicate: (event: ProviderExecutionEvent) => boolean) {
  let resolve!: () => void;
  const seen = new Promise<void>(done => { resolve = done; });
  return { seen, observe(event: ProviderExecutionEvent) { if (predicate(event)) resolve(); } };
}

function completeTurn(kernel: PiNativeProcess): void {
  kernel.emit({ type: 'agent_start' });
  kernel.emit({ type: 'agent_end' });
  kernel.emit({ type: 'agent_settled' });
}

function getPromptMessages(kernel: PiNativeProcess): string[] {
  return kernel.requests
    .filter(({ type }) => type === 'prompt')
    .map(({ payload }) => String(payload.message));
}

async function createHarness(
  config = createConfig(),
  onProcessCreated?: (native: PiNativeProcess, index: number) => void,
  requestHandler?: <T>(type: string, payload: Record<string, unknown>) => Promise<T>,
) {
  const host = await createHost();
  const processes: PiNativeProcess[] = [];
  let processReady!: (native: PiNativeProcess) => void;
  const started = new Promise<PiNativeProcess>(resolve => { processReady = resolve; });
  const responses = new Map<string, unknown>([
    ['get_session_stats', { contextWindow: 200_000, inputTokens: 10, outputTokens: 5 }],
    ['get_state', { leafEntryId: 'assistant-1', parentSession: 'parent-session',
      sessionFile: '/tmp/pi-session.jsonl', sessionId: 'pi-session-1' }],
    ['prompt', { disposition: 'started' }], ['set_model', {}], ['set_thinking_level', {}],
    ['steer', { disposition: 'queued' }],
  ]);
  vi.mocked(spawn).mockImplementation((_command, _args, options) => {
    const native = new PiNativeProcess({ cwd: String(options?.cwd) }, responses, requestHandler);
    processes.push(native);
    processReady(native);
    onProcessCreated?.(native, processes.length - 1);
    return native.child;
  });
  const session = new PiExecutionBackend(host.getRuntimeHost('pi')).createSession(config);
  sessions.push(session);
  return { host, responses, processes, session,
    whenRequest: async (type: string) => (await started).whenRequest(type),
  };
}

it('compares Pi disk entries with the loaded process, including sibling branches and entries appended during a check', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-writer-'));
  const sessionFile = path.join(dir, 'session.jsonl');
  const sessionId = 'pi-session-1';
  const state = { sessionFile, sessionId };
  const config = createConfig({ workingDirectory: dir, resumeSeed: { providerSessionId: sessionId, providerState: state } });
  const history = new PiConversationHistoryService();
  const sample = async () => (await history.readNativeHistoryRevision({ sessionId, providerState: state, messages: [] }, dir))!;
  const append = (...rows: unknown[]) => fs.appendFile(sessionFile, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const entry = (id: string, parentId: string | null) => ({ type: 'custom', id, parentId, customType: 'peeps/run', data: { status: 'working' } });
  const open = async () => {
    const h = await createHarness(config);
    h.responses.set('get_state', state);
    h.responses.set('prompt', { disposition: 'handled' });
    expect((await collect(h.session.execute(createRequest()).events)).at(-1)?.type).toBe('turn_completed');
    return h;
  };
  try {
    await append({ type: 'session', version: 3, id: sessionId, cwd: dir }, entry('anchor', null));
    const before = await sample();
    const h = await open();
    const check = h.session.beginNativeHistoryCheck!();
    const local = entry('local', 'anchor');
    const peer = entry('peer', 'local');
    const last = entry('last', 'local');
    await append(local);
    const first = await sample();
    h.responses.set('get_entries', { entries: [local, last], leafId: 'last' });
    expect(await check.classify(before, first)).toBe('local');
    expect(h.processes[0].requests.at(-1)).toMatchObject({ type: 'get_entries', payload: { since: 'anchor' } });
    await append(peer, last);
    const mixed = await sample();
    h.responses.set('get_entries', { entries: [last], leafId: 'last' });
    expect(await check.classify(first, mixed, { kind: 'automatic' })).toBe('external');
    h.responses.set('get_entries', { entries: [{ ...peer, parentId: 'anchor' }, last] });
    expect(await check.classify(first, mixed)).toBe('external');
    await h.session.dispose();
    expect(check.isCurrent?.()).toBe(false);
    check.dispose();
    const reloaded = await open();
    const fresh = reloaded.session.beginNativeHistoryCheck!();
    reloaded.responses.set('get_entries', { entries: [peer, last] });
    expect(await fresh.classify(first, mixed)).not.toBe('local');
    const visible = { type: 'custom_message', id: 'visible', parentId: 'last', display: true, content: 'new message' };
    await append(visible);
    const next = await sample();
    reloaded.responses.set('get_entries', { entries: [visible] });
    expect(await fresh.classify(mixed, next)).toBe('unknown');
    await fs.appendFile(sessionFile, '{"id":');
    const torn = await sample();
    await expect(fresh.classify(next, torn)).rejects.toThrow();
    fresh.dispose();
    await reloaded.session.dispose();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('publishes persisted native turn statistics at live completion', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-throughput-'));
  const sessionFile = path.join(tempDir, 'session.jsonl');
  const content = [
    { type: 'session', version: 3, id: 'pi-session-1', cwd: tempDir },
    { type: 'message', id: 'u', parentId: null, timestamp: testTime(), message: { role: 'user', content: 'Work' } },
    { type: 'message', id: 'a', parentId: 'u', timestamp: testTime({ milliseconds: 2500 }),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop', usage: { output: 125 } } },
  ].map(record => JSON.stringify(record)).join('\n');
  const harness = await createHarness(createConfig({ workingDirectory: tempDir }));
  harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
  try {
    const eventsPromise = collect(harness.session.execute(createRequest()).events);
    await harness.whenRequest('prompt');
    await fs.writeFile(sessionFile, content);
    harness.processes[0].emit({ type: 'agent_start' });
    harness.processes[0].emit({ type: 'agent_end' });
    harness.processes[0].emit({ type: 'agent_settled' });
    expect((await eventsPromise).at(-1)).toMatchObject({ type: 'turn_completed',
      turnStats: { outputTokens: 125, durationMs: 2500 } });

    const answerCursor = harness.session.getSnapshot().providerState?.leafEntryId;
    expect(answerCursor).toBe('a');

    // A command consumed by an extension must not reuse the preceding answer's identity, checkpoint, or stats.
    harness.responses.set('prompt', { disposition: 'handled' });
    const handledEvents = await collect(harness.session.execute(createRequest()).events);
    expect(handledEvents.at(-1)).toMatchObject({
      type: 'turn_completed', nativeUserMessageId: undefined, nativeAssistantId: undefined,
    });
    expect(handledEvents.at(-1)).not.toHaveProperty('turnStats');
    expect(handledEvents.at(-1)).not.toHaveProperty('nativeCheckpointId');
    // The session cursor still tracks the native leaf for the next turn.
    expect(harness.session.getSnapshot().providerState?.leafEntryId).toBe(answerCursor);
  } finally {
    await harness.session.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

it.each([
  [true, false], [false, false], [true, true],
])('advances the Pi assistant checkpoint (stored leaf: %s, ends on tool results: %s)', async (storedLeaf, endsOnTools) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-review-'));
  const sessionFile = path.join(tempDir, 'session.jsonl');
  const records = [
    { type: 'session', version: 3, id: 'pi-session-1', cwd: tempDir },
    { type: 'message', id: 'user-1', parentId: null, message: { role: 'user', content: 'First' } },
    { type: 'message', id: 'assistant-1', parentId: 'user-1', message: { role: 'assistant', content: 'First answer' } },
  ];
  await fs.writeFile(sessionFile, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const harness = await createHarness(createConfig({
    workingDirectory: tempDir,
    resumeSeed: { providerSessionId: 'pi-session-1', providerState: {
      sessionId: 'pi-session-1', sessionFile, ...(storedLeaf ? { leafEntryId: 'assistant-1' } : {}),
    } },
  }));
  // Pi's documented get_state has sessionId/sessionFile, but no leafEntryId.
  harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
  try {
    const eventsPromise = collect(harness.session.execute(createRequest()).events);
    await harness.whenRequest('prompt');
    await fs.appendFile(sessionFile, [
      { type: 'message', id: 'user-2', parentId: 'assistant-1', message: { role: 'user', content: 'Second' } },
      ...(endsOnTools ? [
        // A terminating tool batch ends the run without another assistant message.
        { type: 'message', id: 'assistant-2', parentId: 'user-2', message: { role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'one.md' } },
          { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'two.md' } },
        ] } },
        { type: 'message', id: 'result-1', parentId: 'assistant-2', message: { role: 'toolResult', toolCallId: 'c1', content: 'one' } },
        { type: 'message', id: 'result-2', parentId: 'result-1', message: { role: 'toolResult', toolCallId: 'c2', content: 'two' } },
      ] : [
        { type: 'message', id: 'assistant-2', parentId: 'user-2', message: { role: 'assistant', content: 'Second answer' } },
      ]),
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    harness.processes[0].emit({ type: 'agent_start' });
    harness.processes[0].emit({ type: 'agent_end' });
    harness.processes[0].emit({ type: 'agent_settled' });
    const events = await eventsPromise;
    const checkpoint = endsOnTools ? 'result-2' : 'assistant-2';
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed', nativeAssistantId: checkpoint, nativeCheckpointId: checkpoint,
    });
    expect(harness.session.getSnapshot().providerState).toMatchObject({ leafEntryId: checkpoint });
  } finally {
    await harness.session.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

// The resume proof is the first request a new process answers, so its deadline must cover startup
// (a cold WSL launch can outlast the 10s deadline of control requests after a turn).
it.each(['answers late', 'never answers'] as const)('gives the resume proof of a starting process the startup deadline (Pi %s)', async outcome => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-resume-startup-'));
  const sessionFile = path.join(tempDir, 'session.jsonl');
  await fs.writeFile(sessionFile, JSON.stringify({ type: 'session', version: 3, id: 'pi-session-1', cwd: tempDir }) + '\n');
  let releaseProof!: () => void;
  const proof = new Promise<void>(resolve => { releaseProof = resolve; });
  let proofRequested = false;
  const harness = await createHarness(createConfig({
    workingDirectory: tempDir,
    resumeSeed: { providerSessionId: 'pi-session-1', providerState: { sessionId: 'pi-session-1', sessionFile } },
  }), undefined, async <T>(type: string) => {
    if (type === 'get_state' && !proofRequested) {
      proofRequested = true;
      await proof;
    }
    return harness.responses.get(type) as T;
  });
  harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
  vi.useFakeTimers({ toNotFake: ['setImmediate', 'nextTick'] });
  const events: ProviderExecutionEvent[] = [];
  const collecting = collect(harness.session.execute(createRequest()).events, event => events.push(event));
  try {
    await harness.whenRequest('get_state');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(events.filter(event => event.type === 'execution_error')).toEqual([]);
    const answers = outcome === 'answers late';
    if (answers) {
      releaseProof();
      await harness.whenRequest('prompt');
      completeTurn(harness.processes[0]);
    } else {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect((await collecting).at(-1)).toMatchObject(answers
      ? { type: 'turn_completed', reason: 'completed' }
      : { type: 'execution_error', message: 'Request timeout: get_state (30000ms)' });
    expect(getPromptMessages(harness.processes[0])).toEqual(answers ? ['Hello Pi'] : []);
    expect(harness.processes).toHaveLength(1);
  } finally {
    releaseProof();
    vi.useRealTimers();
    await harness.session.dispose();
    await collecting;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

it('stops only the turn: Pi aborts it in place and keeps its process, and extension work, for the next send', async () => {
  const harness = await createHarness();
  try {
    const run = harness.session.execute(createRequest());
    const streaming = eventSignal(event => event.type === 'text_delta');
    const eventsPromise = collect(run.events, streaming.observe);
    await harness.whenRequest('prompt');
    const native = harness.processes[0];
    native.emit({ type: 'agent_start' });
    native.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
    await streaming.seen;
    run.cancel();
    expect((await eventsPromise).at(-1)).toMatchObject({ type: 'cancelled' });
    await native.whenRequest('abort');

    const next = harness.session.execute(createRequest({ input: [{ text: 'Again', type: 'text' }] }));
    const nextEvents = collect(next.events);
    await native.whenRequest('prompt', 2);
    completeTurn(native);
    expect((await nextEvents).at(-1)).toMatchObject({ type: 'turn_completed' });
    // Shutting Pi down would also end extension work such as running Peeps subagents.
    expect(harness.processes).toHaveLength(1);
    expect(native.child.exitCode).toBeNull();
    expect(getPromptMessages(native)).toEqual(['Hello Pi', 'Again']);
  } finally {
    await harness.session.dispose();
  }
});

it('shuts Pi down after a Stop it does not settle in time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const harness = await createHarness();
  try {
    const run = harness.session.execute(createRequest());
    const streaming = eventSignal(event => event.type === 'text_delta');
    const eventsPromise = collect(run.events, streaming.observe);
    await harness.whenRequest('prompt');
    const native = harness.processes[0];
    native.holdAbort();
    native.emit({ type: 'agent_start' });
    native.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
    await streaming.seen;
    run.cancel();
    expect((await eventsPromise).at(-1)).toMatchObject({ type: 'cancelled' });
    await native.whenRequest('abort');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(native.child.exitCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(native.child.exitCode).not.toBeNull());
  } finally {
    vi.useRealTimers();
    await harness.session.dispose();
  }
});

/** A completed turn whose `peeps_spawn` started a child run that is still working. */
async function spawnWorkingPeep(harness: Awaited<ReturnType<typeof createHarness>>): Promise<PiNativeProcess> {
  const run = harness.session.execute(createRequest());
  const eventsPromise = collect(run.events);
  await harness.whenRequest('prompt');
  const native = harness.processes[0];
  native.emit({ type: 'agent_start' });
  native.emit({ type: 'tool_execution_start', toolCallId: 'spawn-1', toolName: 'peeps_spawn', args: { label: 'probe', task: 'Work' } });
  native.emit(peepsRun('starting'));
  native.emit({ type: 'tool_execution_end', toolCallId: 'spawn-1', toolName: 'peeps_spawn', isError: false,
    result: { content: [{ type: 'text', text: 'started' }], details: { id: 'run-1', label: 'probe', status: 'starting' } } });
  native.emit(peepsRun('working'));
  native.emit({ type: 'agent_end' });
  native.emit({ type: 'agent_settled' });
  expect((await eventsPromise).at(-1)).toMatchObject({ type: 'turn_completed' });
  return native;
}

/** Peeps records each run state change as a session entry, also while the parent is idle. */
function peepsRun(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'entry_appended', entry: { type: 'custom', customType: 'peeps/run',
    data: { version: 1, run: { id: 'run-1', label: 'probe', status, ...extra } } } };
}

it('holds idle release while a Peeps child works, until it goes idle', async () => {
  const harness = await createHarness();
  try {
    const native = await spawnWorkingPeep(harness);
    // Idle release would end Pi's process, and the child with it.
    expect(harness.session.blocksIdleRelease?.()).toBe(true);
    // `/peeps interrupt` idles the child without a result message.
    native.emit(peepsRun('idle'));
    await vi.waitFor(() => expect(harness.session.blocksIdleRelease?.()).toBe(false));
  } finally {
    await harness.session.dispose();
  }
});

it('lists a working Peeps child on its card and stops it with Peeps\'s interrupt command', async () => {
  const harness = await createHarness();
  const updates: SubagentInfo[] = [];
  let changes = 0;
  harness.session.onEvent(event => {
    if (event.type === 'subagent_updated') updates.push(event.subagent);
    if (event.type === 'background_tasks_changed') changes++;
  });
  try {
    const native = await spawnWorkingPeep(harness);
    expect(harness.session.getBackgroundTasks?.()).toEqual([{ id: 'run-1', kind: 'agent', agentId: 'run-1', description: 'probe', toolCallId: 'spawn-1', since: expect.any(Number) }]);
    expect(changes).toBeGreaterThan(0);
    // Pi 0.71 + Peeps: the extension command is handled even while the parent streams, and reports nothing back.
    harness.responses.set('prompt', { disposition: 'handled' });
    await harness.session.stopBackgroundTask?.('run-1');
    expect(native.requests.at(-1)).toEqual({ type: 'prompt', payload: { message: '/peeps interrupt run-1' } });
    // interrupt-mid.jsonl: Peeps then records the run idle, marked interrupted only in its activity.
    native.emit(peepsRun('idle', { activity: 'Idle · interrupted' }));
    await vi.waitFor(() => expect(harness.session.getBackgroundTasks?.()).toEqual([]));
    expect(updates.at(-1)).toMatchObject({ id: 'spawn-1', status: 'cancelled', result: 'Interrupted' });
  } finally {
    await harness.session.dispose();
  }
});

it('times a resumed Peeps child from the entry that resumed it', async () => {
  const harness = await createHarness();
  try {
    const native = await spawnWorkingPeep(harness);
    native.emit(peepsRun('idle', { activity: 'Idle' }));
    await vi.waitFor(() => expect(harness.session.getBackgroundTasks?.()).toEqual([]));
    // A later `peeps_send` resumes the child; its row counts from then, not from creation.
    const resumedAt = testTime({ hours: 1 });
    native.emit({ ...peepsRun('working'), entry: { ...(peepsRun('working').entry as Record<string, unknown>), timestamp: resumedAt } });
    await vi.waitFor(() => expect(harness.session.getBackgroundTasks?.()).toMatchObject([{ id: 'run-1', since: Date.parse(resumedAt) }]));
  } finally {
    await harness.session.dispose();
  }
});

it('refuses to stop a Peeps child that is still starting, which Peeps would ignore', async () => {
  const harness = await createHarness();
  try {
    const native = await spawnWorkingPeep(harness);
    native.emit(peepsRun('starting'));
    await vi.waitFor(() => expect(harness.session.getBackgroundTasks?.()).toHaveLength(1));
    const prompts = native.requests.filter(request => request.type === 'prompt').length;
    await expect(harness.session.stopBackgroundTask?.('run-1')).rejects.toThrow();
    expect(native.requests.filter(request => request.type === 'prompt')).toHaveLength(prompts);
  } finally {
    await harness.session.dispose();
  }
});

it('reports a Peeps interrupt that Pi did not handle', async () => {
  const harness = await createHarness();
  try {
    await spawnWorkingPeep(harness);
    harness.responses.set('prompt', { disposition: 'started' });
    await expect(harness.session.stopBackgroundTask?.('run-1')).rejects.toThrow();
    expect(harness.session.getBackgroundTasks?.()).toHaveLength(1);
  } finally {
    await harness.session.dispose();
  }
});

it('ends a working Peeps child\'s card when Pi exits, and releases the idle hold', async () => {
  const harness = await createHarness();
  const updates: SubagentInfo[] = [];
  harness.session.onEvent(event => { if (event.type === 'subagent_updated') updates.push(event.subagent); });
  try {
    const native = await spawnWorkingPeep(harness);
    expect(updates.at(-1)).toMatchObject({ id: 'spawn-1', status: 'running' });
    native.close();
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ id: 'spawn-1', status: 'error' }));
    expect(harness.session.blocksIdleRelease?.()).toBe(false);
  } finally {
    await harness.session.dispose();
  }
});

it.each([
  ['Pi aborts it in place', 'in-place'],
  // A queued prompt survives an abort and would join the next prompt.
  ['Pi queued the prompt behind other work, so the process is fenced', 'fenced'],
  ['the conversation closes mid-turn', 'closed'],
] as const)('persists a stopped turn so reload replays its prompt and interrupted reply (%s)', async (_label, teardown) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-stop-'));
  const sessionFile = path.join(tempDir, 'session.jsonl');
  const records = [
    { type: 'session', version: 3, id: 'pi-session-1', cwd: tempDir },
    { type: 'message', id: 'user-1', parentId: null, message: { role: 'user', content: 'First' } },
    { type: 'message', id: 'assistant-1', parentId: 'user-1', message: { role: 'assistant', content: 'First answer' } },
  ];
  await fs.writeFile(sessionFile, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const harness = await createHarness(createConfig({
    workingDirectory: tempDir,
    resumeSeed: { providerSessionId: 'pi-session-1', providerState: {
      sessionId: 'pi-session-1', sessionFile, leafEntryId: 'assistant-1',
    } },
  }));
  harness.responses.set('get_state', { sessionId: 'pi-session-1', sessionFile });
  if (teardown === 'fenced') harness.responses.set('prompt', { disposition: 'queued' });
  const sessionEvents: ProviderSessionEvent[] = [];
  let publishCursor!: () => void;
  const cursorPublished = new Promise<void>(resolve => { publishCursor = resolve; });
  harness.session.onEvent(event => {
    sessionEvents.push(event);
    if (event.type === 'session_state_changed' && event.snapshot.providerState?.leafEntryId === 'assistant-2') publishCursor();
  });
  try {
    const run = harness.session.execute(createRequest());
    const streaming = eventSignal(event => event.type === 'text_delta');
    const eventsPromise = collect(run.events, streaming.observe);
    await harness.whenRequest('prompt');
    const native = harness.processes[0];
    native.emit({ type: 'agent_start' });
    await fs.appendFile(sessionFile, [
      { type: 'message', id: 'user-2', parentId: 'assistant-1', message: { role: 'user', content: 'Second' } },
      { type: 'message', id: 'assistant-2', parentId: 'user-2', message: {
        role: 'assistant', content: 'Partial', stopReason: 'aborted', errorMessage: 'Request was aborted',
      } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    native.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
    await streaming.seen;
    if (teardown === 'closed') {
      await harness.session.dispose();
    } else {
      run.cancel();
    }
    expect((await eventsPromise).at(-1)).toMatchObject({ type: 'cancelled' });

    // Reload from the state announced for persistence, not the live session.
    const announced = () => sessionEvents.find(event => event.type === 'session_state_changed'
      && event.snapshot.providerState?.leafEntryId === 'assistant-2');
    await cursorPublished;
    // The fence follows the stopped turn only once the process has exited.
    expect(native.child.exitCode === null).toBe(teardown === 'in-place');
    const settled = announced()!;
    const conversation = {
      id: 'conversation-1', providerId: 'pi', title: 'Stopped', createdAt: 1, lastActivityAt: 1,
      sessionId: 'pi-session-1', messages: [],
      providerState: settled.type === 'session_state_changed' ? settled.snapshot.providerState : undefined,
    } as Conversation;
    const reloaded = await new PiConversationHistoryService().hydrateConversationHistory(conversation, tempDir);
    expect(reloaded.messages?.map(message => [message.content, message.isInterrupt === true])).toEqual([
      ['First', false], ['First answer', false], ['Second', false], ['Partial', true],
    ]);
  } finally {
    await harness.session.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

it('normalizes an acknowledged persistent turn and refreshes native state', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest({
    input: [
      { text: 'Hello Pi', type: 'text' },
      {
        image: {
          data: 'base64-data',
          id: 'image-1',
          mediaType: 'image/png',
          name: 'diagram.png',
          size: 11,
          source: 'file',
        },
        type: 'image',
      },
    ],
  }));
  const eventsPromise = collect(run.events);
  await harness.whenRequest('prompt');

  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    assistantMessageEvent: { text_delta: 'Hello' },
    type: 'message_update',
  });
  kernel.emit({
    toolCall: { arguments: { path: 'note.md' }, id: 'tool-1', name: 'read' },
    type: 'tool_execution_start',
  });
  kernel.emit({
    id: 'tool-1',
    result: { content: 'note' },
    type: 'tool_execution_end',
  });
  kernel.emit({ type: 'agent_end' });
  kernel.emit({ type: 'agent_settled' });

  const events = await eventsPromise;
  expect(events.map(event => event.type)).toEqual([
    'session_state_changed',
    'turn_started',
    'user_message_started',
    'assistant_message_started',
    'text_delta',
    'tool_started',
    'tool_completed',
    'usage_updated',
    'session_state_changed',
    'turn_completed',
  ]);
  expect(kernel.requests).toContainEqual({
    payload: {
      images: [{ data: 'base64-data', mimeType: 'image/png', type: 'image' }],
      message: 'Hello Pi',
      streamingBehavior: 'followUp',
    },
    type: 'prompt',
  });
  expect(harness.session.getSnapshot()).toMatchObject({
    providerId: 'pi',
    providerSessionId: 'pi-session-1',
    providerState: {
      leafEntryId: 'assistant-1',
      parentSession: 'parent-session',
      sessionFile: path.resolve('/tmp/pi-session.jsonl'),
      sessionId: 'pi-session-1',
    },
    status: 'idle',
  });
  expect(harness.session.getSnapshot().providerStateDeletes).toBeUndefined();
  expect(new Set(events.map(event => event.scope.sequence)).size).toBe(events.length);
});

it('completes extension-handled prompts without waiting for a model run', async () => {
  const harness = await createHarness();
  harness.responses.set('prompt', { disposition: 'handled' });
  harness.responses.set('get_state', { sessionId: 'pi-session-1' });
  const events: ProviderExecutionEvent[] = [];
  const run = harness.session.execute(createRequest());
  const consumption = (async () => {
    for await (const event of run.events) events.push(event);
  })();
  try {
    await consumption;
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    expect(events.some(event => event.type === 'assistant_message_started')).toBe(false);
    expect(harness.session.getSnapshot().status).toBe('idle');
  } finally {
    run.cancel();
    await consumption;
    await harness.session.dispose();
  }
});

it('keeps a handled command open for the run its extension starts', async () => {
  const harness: Awaited<ReturnType<typeof createHarness>> = await createHarness(createConfig(), undefined, async <T>(type: string) => {
    if (type === 'prompt') {
      const kernel = harness.processes[0];
      // A command calling sendUserMessage reports handled before its run starts.
      queueMicrotask(() => {
        kernel.emit({ type: 'agent_start' });
        kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Extension answer' } });
      });
      return { disposition: 'handled' } as T;
    }
    return harness.responses.get(type) as T;
  });
  harness.responses.set('get_state', { sessionId: 'pi-session-1' });
  const answer = eventSignal(event => event.type === 'text_delta' && event.text === 'Extension answer');
  const events: ProviderExecutionEvent[] = [];
  const run = harness.session.execute(createRequest({ input: [{ text: '/ask Question', type: 'text' }] }));
  const consumption = (async () => {
    for await (const event of run.events) { events.push(event); answer.observe(event); }
  })();
  try {
    await answer.seen;
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Extension answer' }));
    expect(events.some(event => event.type === 'turn_completed')).toBe(false);
    expect(harness.session.getSnapshot().status).not.toBe('idle');

    harness.processes[0].emit({ type: 'agent_end', messages: [], willRetry: false });
    harness.processes[0].emit({ type: 'agent_settled' });
    await consumption;
    expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
  } finally {
    run.cancel();
    await consumption;
    await harness.session.dispose();
  }
});

it.each(['started', 'queued'])('waits for settlement with prompt disposition %s', async disposition => {
  const harness = await createHarness();
  harness.responses.set('prompt', { disposition });
  harness.responses.set('get_state', { sessionId: 'pi-session-1' });
  const answer = eventSignal(event => event.type === 'text_delta' && event.text === 'Continued answer');
  const events: ProviderExecutionEvent[] = [];
  const run = harness.session.execute(createRequest());
  const consumption = (async () => {
    for await (const event of run.events) { events.push(event); answer.observe(event); }
  })();
  try {
    await harness.whenRequest('prompt');
    const kernel = harness.processes[0];
    kernel.emit({ type: 'agent_start' });
    kernel.emit({ type: 'agent_end', messages: [], willRetry: false });

    // Pi may continue queued input after a low-level run ends without retrying.
    kernel.emit({ type: 'agent_start' });
    kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Continued answer' } });
    await answer.seen;
    expect(events.some(event => event.type === 'turn_completed')).toBe(false);
    kernel.emit({ type: 'agent_end', messages: [], willRetry: false });
    kernel.emit({ type: 'agent_settled' });
    await consumption;
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Continued answer' }));
    expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
  } finally {
    run.cancel();
    await consumption;
    await harness.session.dispose();
  }
});

it('settles pre-1.0 Pi runs on the final agent_end', async () => {
  const harness = await createHarness();
  harness.responses.set('prompt', {});
  const answer = eventSignal(event => event.type === 'text_delta' && event.text === 'Legacy answer');
  const events: ProviderExecutionEvent[] = [];
  const run = harness.session.execute(createRequest());
  const consumption = (async () => {
    for await (const event of run.events) { events.push(event); answer.observe(event); }
  })();
  try {
    await harness.whenRequest('prompt');
    const kernel = harness.processes[0];
    kernel.emit({ type: 'agent_start' });
    kernel.emit({ type: 'agent_end', messages: [], willRetry: true });

    kernel.emit({ type: 'agent_start' });
    kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Legacy answer' } });
    await answer.seen;
    expect(events.some(event => event.type === 'turn_completed')).toBe(false);
    kernel.emit({ type: 'agent_end', messages: [], willRetry: false });
    await consumption;
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Legacy answer' }));
  } finally {
    run.cancel();
    await consumption;
    await harness.session.dispose();
  }
});

it('keeps one execution open across native Pi retries and commits the recovered answer', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest());
  let retryCount = 0;
  const isRetry = (event: ProviderExecutionEvent) => event.type === 'notice' && event.message.startsWith('Pi is retrying the turn');
  const retries = [1, 2].map(count => eventSignal(event => isRetry(event) && retryCount === count));
  const eventsPromise = collect(run.events, event => {
    if (isRetry(event)) retryCount += 1;
    retries.forEach(signal => signal.observe(event));
  });
  let settled = false;
  void eventsPromise.then(() => {
    settled = true;
  });
  await harness.whenRequest('prompt');

  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    message: {
      content: [],
      errorMessage: 'OpenRouter rate limit (attempt 1)',
      role: 'assistant',
      stopReason: 'error',
    },
    type: 'message_end',
  });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: true });
  kernel.emit({ attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'OpenRouter rate limit (attempt 1)', type: 'auto_retry_start' });
  await retries[0].seen;
  expect(settled).toBe(false);

  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    message: {
      content: [],
      errorMessage: 'OpenRouter rate limit (attempt 2)',
      role: 'assistant',
      stopReason: 'error',
    },
    type: 'message_end',
  });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: true });
  // Pi before the retry fields reported only the attempt.
  kernel.emit({ attempt: 2, type: 'auto_retry_start' });
  await retries[1].seen;
  expect(settled).toBe(false);

  harness.responses.set('get_state', {
    leafEntryId: 'assistant-recovered',
    parentSession: 'parent-session',
    sessionFile: '/tmp/pi-session.jsonl',
    sessionId: 'pi-session-1',
  });
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    assistantMessageEvent: { text_delta: 'Recovered answer' },
    type: 'message_update',
  });
  kernel.emit({
    message: {
      content: [{ text: 'Recovered answer', type: 'text' }],
      role: 'assistant',
      stopReason: 'stop',
    },
    type: 'message_end',
  });
  kernel.emit({ attempt: 2, success: true, type: 'auto_retry_end' });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: false });
  kernel.emit({ type: 'agent_settled' });

  const events = await eventsPromise;
  expect(events.filter(event => event.type === 'text_delta')).toEqual([
    expect.objectContaining({ text: 'Recovered answer' }),
  ]);
  expect(events.filter(event => event.type === 'notice')).toEqual([
    expect.objectContaining({ message: 'Pi is retrying the turn (attempt 1 of 3). OpenRouter rate limit (attempt 1)' }),
    expect.objectContaining({ message: 'Pi is retrying the turn.' }),
    expect.objectContaining({ message: 'Pi retry finished.' }),
  ]);
  expect(events).not.toContainEqual(expect.objectContaining({
    type: 'execution_error',
  }));
  expect(events.at(-1)).toMatchObject({
    nativeAssistantId: 'assistant-recovered',
    nativeCheckpointId: 'assistant-recovered',
    type: 'turn_completed',
  });
});

it('reports a failed final retry once, without a finished notice', async () => {
  const harness = await createHarness();
  const eventsPromise = collect(harness.session.execute(createRequest()).events);
  await harness.whenRequest('prompt');
  const kernel = harness.processes[0];
  const failed = (attempt: number) => ({ type: 'message_end', message: {
    content: [], errorMessage: `529 overloaded (attempt ${attempt})`, role: 'assistant', stopReason: 'error',
  } });
  kernel.emit({ type: 'agent_start' });
  kernel.emit(failed(1));
  kernel.emit({ messages: [], type: 'agent_end', willRetry: true });
  kernel.emit({ attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: '529 overloaded (attempt 1)', type: 'auto_retry_start' });
  kernel.emit({ type: 'agent_start' });
  kernel.emit(failed(2));
  kernel.emit({ attempt: 1, success: false, finalError: '529 overloaded (attempt 2)', type: 'auto_retry_end' });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: false });
  kernel.emit({ type: 'agent_settled' });
  const events = await eventsPromise;

  expect(events.filter(event => event.type === 'notice').map(event => event.message)).toEqual([
    'Pi is retrying the turn (attempt 1 of 1). 529 overloaded (attempt 1)',
  ]);
  expect(events.filter(event => event.type === 'execution_error')).toEqual([
    expect.objectContaining({ message: '529 overloaded (attempt 2)' }),
  ]);
  await harness.session.dispose();
});

const compacting = { type: 'notice', message: 'Pi is compacting the conversation context.', level: 'info' };
it.each([
  { label: 'successful', reason: 'threshold', outcome: { aborted: false, result: { summary: 'Summary', firstKeptEntryId: 'entry', tokensBefore: 1000 } }, boundaries: 1, notices: [compacting] },
  { label: 'legacy successful', reason: 'threshold', outcome: {}, boundaries: 1, notices: [compacting] },
  { label: 'cancelled', reason: 'overflow', outcome: { aborted: true, result: undefined }, boundaries: 0, notices: [compacting] },
  { label: 'failed', reason: 'threshold', outcome: { aborted: false, result: undefined, errorMessage: 'Auto-compaction failed: provider unavailable.' }, boundaries: 0,
    notices: [compacting, { type: 'notice', message: 'Auto-compaction failed: provider unavailable.', level: 'warning' }] },
  // The user asked for a manual compaction, so it needs no progress notice.
  { label: 'manual', reason: 'manual', outcome: { aborted: false, result: { summary: 'Summary', firstKeptEntryId: 'entry', tokensBefore: 1000 } }, boundaries: 1, notices: [] },
])('reports $label native compaction without inventing a successful boundary', async ({ reason, outcome, boundaries, notices }) => {
  const harness = await createHarness();
  const eventsPromise = collect(harness.session.execute(createRequest()).events);
  await harness.whenRequest('prompt');
  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({ type: 'compaction_start', reason });
  kernel.emit({ type: 'compaction_end', reason, willRetry: false, ...outcome });
  kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'The ordinary reply continues.' } });
  kernel.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  kernel.emit({ type: 'agent_end', messages: [], willRetry: false });
  kernel.emit({ type: 'agent_settled' });
  const events = await eventsPromise;
  expect(events.filter(event => event.type === 'context_compacted')).toHaveLength(boundaries);
  expect(events.filter(event => event.type === 'notice').map(({ type, message, level }) => ({ type, message, level }))).toEqual(notices);
  expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'The ordinary reply continues.' }));
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(harness.session.getSnapshot().status).toBe('idle');
  await harness.session.dispose();
});

it('completes a recovered context overflow after compaction starts another run', async () => {
  const harness = await createHarness();
  const eventsPromise = collect(harness.session.execute(createRequest()).events);
  await harness.whenRequest('prompt');
  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'error', errorMessage: 'Context window exceeded',
  } });
  // Pi treats context overflow separately from its rate-limit/server-error retry policy.
  kernel.emit({ type: 'agent_end', messages: [], willRetry: false });
  kernel.emit({ type: 'compaction_start', reason: 'overflow' });
  kernel.emit({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true });
  kernel.emit({ type: 'agent_start' });
  kernel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Recovered' } });
  kernel.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  kernel.emit({ type: 'agent_end', messages: [], willRetry: false });
  kernel.emit({ type: 'agent_settled' });
  const events = await eventsPromise;
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'execution_error' }));
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
  await harness.session.dispose();
});

it('surfaces a native Pi terminal error after settlement', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest());
  const eventsPromise = collect(run.events);
  await harness.whenRequest('prompt');

  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    message: {
      content: [],
      errorMessage: 'OpenRouter retry budget exhausted',
      role: 'assistant',
      stopReason: 'error',
    },
    type: 'message_end',
  });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: false });
  kernel.emit({ type: 'agent_settled' });

  const events = await eventsPromise;
  expect(events.at(-1)).toMatchObject({
    message: 'OpenRouter retry budget exhausted',
    type: 'execution_error',
  });
  expect(events).not.toContainEqual(expect.objectContaining({
    type: 'turn_completed',
  }));
  const retry = collect(harness.session.execute(createRequest()).events);
  await kernel.whenRequest('prompt', 2);
  completeTurn(kernel);
  expect((await retry).at(-1)).toMatchObject({ type: 'turn_completed' });
  expect(harness.processes).toHaveLength(1);
  expect(kernel.child.exitCode).toBeNull();
  await harness.session.dispose();
});

it('preserves a pending native Pi error when the process exits before agent end', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest());
  const eventsPromise = collect(run.events);
  await harness.whenRequest('prompt');

  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    message: {
      content: [],
      errorMessage: 'OpenRouter quota exceeded',
      role: 'assistant',
      stopReason: 'error',
    },
    type: 'message_end',
  });
  kernel.close();

  const events = await eventsPromise;
  expect(events.at(-1)).toMatchObject({
    category: 'process-exited',
    message: 'OpenRouter quota exceeded',
    type: 'execution_error',
  });
  expect(events).not.toContainEqual(expect.objectContaining({
    type: 'turn_completed',
  }));
});

it('can cancel while native Pi is waiting to retry and fences later events', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest());
  let retryCount = 0;
  const retries = [1, 2].map(count => eventSignal(event => event.type === 'notice' && event.message === 'Pi is retrying the turn.' && retryCount === count));
  const eventsPromise = collect(run.events, event => {
    if (event.type === 'notice' && event.message === 'Pi is retrying the turn.') retryCount += 1;
    retries.forEach(signal => signal.observe(event));
  });
  let settled = false;
  void eventsPromise.then(() => {
    settled = true;
  });
  await harness.whenRequest('prompt');

  const kernel = harness.processes[0];
  kernel.emit({ type: 'agent_start' });
  kernel.emit({
    message: {
      content: [],
      errorMessage: 'OpenRouter rate limit',
      role: 'assistant',
      stopReason: 'error',
    },
    type: 'message_end',
  });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: true });
  kernel.emit({ attempt: 1, type: 'auto_retry_start' });
  await retries[0].seen;
  expect(settled).toBe(false);

  run.cancel();
  kernel.emit({
    assistantMessageEvent: { text_delta: 'late recovered answer' },
    type: 'message_update',
  });
  kernel.emit({ messages: [], type: 'agent_end', willRetry: false });
  kernel.emit({ type: 'agent_settled' });

  const events = await eventsPromise;
  expect(events.filter(event => (
    event.type === 'cancelled'
    || event.type === 'execution_error'
    || event.type === 'turn_completed'
  ))).toEqual([expect.objectContaining({ type: 'cancelled' })]);
  expect(events).not.toContainEqual(expect.objectContaining({
    text: 'late recovered answer',
    type: 'text_delta',
  }));
});

it.each([
  { text: '/review', context: undefined, expected: '/review' },
  {
    text: '/review', context: { linkedContent: { path: 'note.md' } },
    expected: '/review \n\n<linked_content path="note.md" />',
  },
  {
    text: '/review', context: capturedSelections,
    expected: '/review \n\n' + capturedSelectionPrompt,
  },
  {
    text: '/review task', context: { linkedContent: { path: 'note.md' } },
    expected: '/review task\n\n<linked_content path="note.md" />',
  },
  {
    text: '/review\nuser arguments', context: { linkedContent: { path: 'note.md' } },
    expected: '/review\nuser arguments\n\n<linked_content path="note.md" />',
  },
  { text: '/skill:review', context: undefined, expected: '/skill:review' },
  {
    text: '/skill:review', context: { linkedContent: { path: 'note.md' } },
    expected: '/skill:review \n\n<linked_content path="note.md" />',
  },
  {
    text: '/skill:review', context: capturedSelections,
    expected: '/skill:review \n\n' + capturedSelectionPrompt,
  },
  {
    text: '/skill:review',
    context: { sessionReferences: [{ id: 'ref', title: 'Review', providerId: 'pi', updatedAt: 'updated' }] },
    expected: '/skill:review \n\n<context_sessions>\n<context_session title="Review" id="ref" provider="pi" updated="updated" />\n</context_sessions>',
  },
  {
    text: '/skill:review task', context: { linkedContent: { path: 'note.md' } },
    expected: '/skill:review task\n\n<linked_content path="note.md" />',
  },
  {
    text: 'Please /skill:review', context: { linkedContent: { path: 'note.md' } },
    expected: 'Please /skill:review\n\n<linked_content path="note.md" />',
  },
  {
    text: '/skill:review\nuser arguments', context: { linkedContent: { path: 'note.md' } },
    expected: '/skill:review\nuser arguments\n\n<linked_content path="note.md" />',
  },
])('preserves Pi slash command syntax when attaching context to prompts and steers: $text', async ({ text, context, expected }) => {
  const { session, processes, whenRequest } = await createHarness();
  if (!isSteerableExecutionSession(session)) throw new Error('Pi must expose steering');
  const request = createRequest({ input: [{ type: 'text', text }], context });
  const run = session.execute(request);
  const events = collect(run.events);
  try {
    await whenRequest('prompt');
    expect(await session.steer(request)).toBe(true);
    completeTurn(processes[0]);
    await events;
    expect(processes[0].requests.filter(request => request.type === 'prompt' || request.type === 'steer')
      .map(({ type, payload }) => ({ type, message: payload.message }))).toEqual([
      { type: 'prompt', message: expected },
      { type: 'steer', message: expected },
    ]);
  } finally {
    run.cancel();
    await events;
    await session.dispose();
  }
});

it('encodes path-only Linked content without changing the Vault-root process CWD', async () => {
  const harness = await createHarness();
  const run = harness.session.execute(createRequest({
    context: { ...capturedSelections, sessionReferences: [{ id: 'conv-1-ref', title: 'Review', providerId: 'codex', updatedAt: 'updated' }], linkedContent: { path: 'Projects/Research' } },
    input: [{ text: 'Inspect linked content', type: 'text' }],
  }));
  const eventsPromise = collect(run.events);
  await harness.whenRequest('prompt');
  completeTurn(harness.processes[0]);
  await eventsPromise;

  expect(harness.processes[0].launchSpec.cwd).toBe('/vault');
  expect(getPromptMessages(harness.processes[0])).toEqual([
    'Inspect linked content\n\n<linked_content path="Projects/Research" />\n\n' + capturedSelectionPrompt + '\n\n<context_sessions>\n<context_session title="Review" id="conv-1-ref" provider="codex" updated="updated" />\n</context_sessions>',
  ]);
  expect(getPromptMessages(harness.processes[0])[0]).not.toMatch(
    /<(?:linked_note|current_note)\b/,
  );
});
