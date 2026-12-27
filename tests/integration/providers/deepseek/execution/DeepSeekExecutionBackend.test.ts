/**
 * @vitest-environment jsdom
 * @vitest-environment-options {"customExportConditions":["node","node-addons"]}
 */

import { ASYNC_WAIT_TIMEOUT_MS, deferred } from '@test/helpers/async';
import { createHarness as createCoordinator } from '@test/helpers/ChatExecutionHarness';
import { createFixture } from '@test/helpers/ChatInputHarness';
import { nativeDefaults } from '@test/helpers/deepseek/NativeDefaults';
import { jobsOf, NATIVE_RESET, NativePeer, type NativePeerHostOptions, type NativePeerLifecycle, rootFollow } from '@test/helpers/deepseek/NativePeer';
import { nativeRequest } from '@test/helpers/deepseek/NativeRequest';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testDate } from '@test/helpers/testClock';
import type { Mock } from 'vitest';

import { isSteerableExecutionSession, type ProviderExecutionEvent, type ProviderExecutionRequest, type ProviderExecutionSession, type ProviderInteractionPort, type ProviderSessionConfig, type ProviderSessionEvent } from '@/core/execution';
import { createExecutionPathMapper } from '@/core/process/execution-target/WSLPathMapper';
import type { ChatSettings } from '@/core/providers/ChatSettings';
import { getProviderConfig, setProviderConfig } from '@/core/providers/providerConfig';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ImageAttachment } from '@/core/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { DeepSeekExecutionBackend } from '@/providers/deepseek/execution/DeepSeekExecutionBackend';
import { DeepSeekConversationHistoryService } from '@/providers/deepseek/history/DeepSeekConversationHistoryService';
import { deepseekProviderRegistration } from '@/providers/deepseek/registration';
import { getDeepSeekHome } from '@/providers/deepseek/runtime/DeepSeekHome';
import type { DeepSeekHost } from '@/providers/deepseek/runtime/DeepSeekHost';
import { isRecord } from '@/utils/plainData';

registerProviderModules([claudeProviderRegistration, deepseekProviderRegistration]);

let peer: NativePeer;
let deepseek: DeepSeekHost;
let lifecycle: NativePeerLifecycle;
let session: ProviderExecutionSession;
let sessionEvents: ProviderSessionEvent[];
let permission: string;
let inbox: Array<{ id: string; source: { kind: string; rpcId?: string; senderSessionId?: string }; content: Array<{ type: string; text: string }> }>;
let seq: number;
let nativeTurn: number;
/** The native root whose follow stream receives `event` frames. */
let followed: string;
let port: ProviderInteractionPort;
const time = testDate().getTime();
let host: ProviderHost;

function request(text = 'requested'): ProviderExecutionRequest {
  return { input: [{ type: 'text', text }], configuration: { systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'literal {prompt}' }, permissionMode: 'normal' }, toolPolicy: { kind: 'provider-default' }, signal: new AbortController().signal };
}
/** Appends one durable event to the claimed root's follow stream; subagent streams are driven separately. */
function event(type: string, data: unknown): void {
  peer.send('session/follow', { type: 'event', event: { type, seq: ++seq, time, data } }, rootFollow(followed));
}
function begin(rpcId?: string, source = 'tool-jobs'): void {
  nativeTurn++;
  event('turn/start', { turn: nativeTurn });
  if (rpcId) event('user/message', { id: `user-${nativeTurn}`, content: [{ type: 'text', text: 'requested' }], source: { kind: 'user', rpcId } });
  else event('user/message', { id: `notice-${nativeTurn}`, content: [{ type: 'text', text: 'job finished' }], source: { kind: source } });
}
function answer(text: string, step = 0): void {
  event('assistant/message', { turn: nativeTurn, step, message: { content: [{ type: 'text', text }] } });
  event('turn/end', { turn: nativeTurn, reason: { kind: 'completed' } });
}
async function collect(events: AsyncIterable<ProviderExecutionEvent>, into: ProviderExecutionEvent[]): Promise<void> { for await (const event of events) into.push(event); }

beforeEach(async () => {
  ({ host } = await createProviderHostFixture({ settings: { locale: 'en', providerConfigs: { deepseek: { enabled: true, visibleModels: ['deepseek:native/model'], discoveredModels: [{ encodedId: 'deepseek:native/model', provider: 'native', id: 'model', label: 'Model', reasoning: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }] } } } }));
  permission = 'workspace-write'; inbox = []; seq = 3; nativeTurn = 0; followed = 'root'; sessionEvents = [];
  port = { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() };
  peer = new NativePeer();
  const native = nativeDefaults({
    seq: () => seq, roster: () => ['root'], permission: () => permission, setPermission: (_id, value) => { permission = value; },
    commands: [{ name: 'permission' }, { name: 'compact', description: 'Compact history' }, { name: 'goal' }],
    skills: [{ name: 'review', description: 'Review changes', modelInvocable: true }],
    projections: () => ({ inbox: { 'next-turn': inbox } }),
  });
  peer.onCall = (method, args) => {
    // Native reuses a named session only while no turn has started; the saved root these tests resume has history.
    if (method === 'session/create') return { sessionId: nativeRequest(args).sessionId ? 'minted' : 'root', agentPreset: 'claudian' };
    if (method === 'session/updateQueue') {
      inbox = inbox.filter((item) => item.id !== nativeRequest(args).itemId);
      peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
      return { accepted: true };
    }
    if (method === 'session/cancel') { event('turn/end', { turn: nativeTurn, reason: { kind: 'cancelled' } }); return {}; }
    return native.call(method, args);
  };
  peer.onOpen = native.open;
  await peer.open();
  ({ deepseek, lifecycle } = peer.host());
});
afterEach(async () => { vi.useRealTimers(); await session?.dispose(); await deepseek.dispose(); await peer.close(); });

function savedState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 1, home: getDeepSeekHome(process.env, process.cwd()), profile: 'web', preset: 'claudian', ...overrides };
}
function create(resume: boolean | NonNullable<ProviderSessionConfig['resumeSeed']> = false, lifecycle: ProviderSessionConfig['lifecycle'] = 'persistent'): void {
  const resumeSeed = resume === true ? { providerSessionId: 'root', providerState: savedState() } : resume || undefined;
  session = new DeepSeekExecutionBackend(host.getRuntimeHost('deepseek'), () => deepseek).createSession({
    lifecycle, nativePersistence: lifecycle === 'ephemeral' ? 'disabled-if-supported' : 'enabled', workingDirectory: '/vault', interactionPort: port,
    ...(resumeSeed ? { resumeSeed } : {}),
  });
  session.onEvent(event => sessionEvents.push(event));
}
/** Binds the session through one requested turn that native claims and completes. */
async function completeRequest(text = 'requested'): Promise<void> {
  const run = session.execute(request(text)); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId! === run.executionId));
  begin(run.executionId); answer(`${text} done`); await done;
  expect(events.at(-1)?.type).toBe('turn_completed');
}

it.each([
  { running: 'desktop' as const, saved: undefined, expected: 'desktop' },
  { running: 'desktop' as const, saved: 'web', expected: 'web' },
  { running: 'web' as const, saved: 'desktop', expected: 'desktop' },
])('binds new chats to $running and resumes $saved chats from the same store', async ({ running, saved, expected }) => {
  await deepseek.dispose();
  ({ deepseek, lifecycle } = peer.host({ profile: running }));
  create(saved ? { providerSessionId: 'root', providerState: savedState({ profile: saved }) } : false);
  await completeRequest();
  expect(session.getSnapshot().providerState).toMatchObject({ profile: expected, home: getDeepSeekHome(process.env, process.cwd()), preset: 'claudian' });
});
/** Announces a native subagent of root through the catalog, its descriptor and the roster. */
function announceChild(mode: 'continuable' | 'one-shot', running: boolean): void {
  peer.send('session/control', { type: 'projection', sessionId: 'root', changes: [{ key: 'subagentCatalog', val: [{ id: 'child', mode, label: 'child task' }] }] });
  peer.send('session/control', { type: 'projection', sessionId: 'child', changes: [{ key: 'subagent', val: { mode, label: 'child task', seq: 0 } }] });
  peer.send('$events', { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'child', parentSessionId: 'root', origin: 'subagent', agentAvailable: true, running }] });
}

it.each(['tool-jobs', 'subagent-settled'])('attributes only the matched native user turn to the requested stream after %s', async source => {
  create();
  const run = session.execute(request());
  const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  const prompt = nativeRequest(peer.calls.find(c => c.method === 'session/prompt')!.args);
  expect(prompt).toMatchObject({ requestId: run.executionId, mode: 'queue' });
  expect(events.some(e => e.type === 'turn_started')).toBe(false);
  begin(undefined, source); answer('automatic answer');
  nativeTurn++; event('turn/start', { turn: nativeTurn });
  event('user/message', { source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }, content: [{ type: 'text', text: 'runtime context' }] });
  event('user/message', { id: `user-${nativeTurn}`, source: { kind: 'user', rpcId: run.executionId }, content: [{ type: 'text', text: 'requested' }] });
  answer('requested answer');
  await done;
  expect(events.filter(e => e.type === 'text_delta')).toMatchObject([{ text: 'requested answer' }]);
  expect(events.some(e => e.type === 'task_notification')).toBe(false);
  expect(sessionEvents.filter(e => e.type === 'task_notification')).toMatchObject([{ content: 'job finished' }]);
  expect(events.filter(e => e.type === 'turn_started')).toMatchObject([{ accepted: true, nativeUserMessageId: 'user-2' }]);
  expect(events.filter(e => ['turn_completed', 'cancelled', 'execution_error'].includes(e.type))).toHaveLength(1);
  expect(sessionEvents.filter(e => e.type === 'text_delta')).toMatchObject([{ text: 'automatic answer', scope: { kind: 'background' } }]);
  expect(sessionEvents.filter(e => e.type === 'background_turn_started')).toHaveLength(1);
  expect(sessionEvents.filter(e => e.type === 'background_turn_completed')).toHaveLength(1);
  expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'root', providerState: { checkpointSeq: seq } });
});

/** Steers the bound session; the request's own signal stands for the caller's Stop. */
function steer(text: string, signal = new AbortController().signal, inputId?: string): Promise<boolean> {
  if (!isSteerableExecutionSession(session)) throw new Error('DeepSeek session is not steerable.');
  return session.steer({ ...request(text), signal, inputId });
}
const steerCalls = () => peer.calls.filter(c => c.method === 'session/prompt' && nativeRequest(c.args).mode === 'steer');
/** Starts a requested run whose native turn is claimed and still running. */
async function runningTurn(): Promise<{ run: ReturnType<ProviderExecutionSession['execute']>; events: ProviderExecutionEvent[]; done: Promise<void> }> {
  create();
  const run = session.execute(request());
  const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId! === run.executionId));
  begin(run.executionId);
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'working' }] } });
  await until(() => events.some(e => e.type === 'turn_started'));
  return { run, events, done };
}
/** Native's inbox projection with the given steered items still waiting for the next step boundary. */
function pendingSteers(items: Array<{ id: string; rpcId: string; text: string }>): void {
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: {
    'next-turn': [], 'next-step': items.map(item => ({ id: item.id, role: 'user', source: { kind: 'user', rpcId: item.rpcId }, content: [{ type: 'text', text: item.text }] })),
  } }] });
}

it('joins steered input to the running requested turn once native claims it at a step boundary', async () => {
  const client = await clientSteps();
  const { events, done } = await runningTurn();
  let settled: boolean | undefined;
  const steering = steer('also cover tests').then(value => { settled = value; return value; });
  await client.answered('session/prompt', 2);
  const sent = nativeRequest(steerCalls()[0].args);
  expect(sent).toMatchObject({ sessionId: 'root', mode: 'steer', content: [{ type: 'text', text: 'also cover tests' }] });
  expect(sent.requestId).toEqual(expect.any(String));
  // Native acknowledged the inbox entry, but only the step boundary that claims it makes it part of the turn.
  expect(settled).toBeUndefined();
  event('step/start', { turn: nativeTurn, step: 1 });
  event('user/message', { id: 'user-steer', content: [{ type: 'text', text: 'also cover tests' }], source: { kind: 'user', rpcId: sent.requestId } });
  expect(await steering).toBe(true);
  answer('covered', 1); await done;
  expect(events.filter(e => e.type === 'user_message_started')).toEqual([
    expect.objectContaining({ content: 'requested', nativeUserMessageId: 'user-1' }),
    expect.objectContaining({ content: 'also cover tests', nativeUserMessageId: 'user-steer' }),
  ]);
  const order = events.map(e => e.type === 'text_delta' ? `text:${e.text}` : e.type).filter(type => type.startsWith('text:') || type === 'user_message_started');
  expect(order).toEqual(['user_message_started', 'text:working', 'user_message_started', 'text:covered']);
  expect(events.filter(e => ['turn_completed', 'cancelled', 'execution_error'].includes(e.type))).toMatchObject([{ type: 'turn_completed' }]);
});

function journalChecks() {
  const history = new DeepSeekConversationHistoryService(async () => deepseek);
  const input = { sessionId: 'root', providerState: savedState(), messages: [] };
  const cut = async () => (await history.readNativeHistoryRevision(input, '/vault'))!;
  const records: Array<{ type: string; event: { seq: number; type: string; time: number; data: unknown } }> = [];
  const append = (type: string, data: unknown = {}) => records.push({ type: 'event', event: { seq: ++seq, type, time, data } });
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/events') return ordinary(method, args);
    const through = nativeRequest(args).throughSeq!;
    return { records: records.filter(row => row.event.seq <= through), hasMore: false };
  };
  const classify = async (from: string, to: string) => {
    const check = session.beginNativeHistoryCheck!();
    try { return await check.classify(from, to, { kind: 'automatic' }); } finally { check.dispose(); }
  };
  return { append, cut, classify };
}

it('tracks jobs and children of an automatic reply and settles foreground calls without waiting for a notice', async () => {
  const { done } = await runningTurn();
  const job = { jobId: 'shell', owner: 'root', toolCall: { callId: 'tool' } };
  event('job/registered', job);
  answer('started');
  await done;

  const { append, cut, classify } = journalChecks();
  const before = await cut();
  append('job/settled', job);
  append('turn/start', { turn: 2 });
  append('user/message', { source: { kind: 'tool-jobs' } });
  const foreground = { jobId: 'foreground', toolCall: { callId: 'sync' } };
  append('job/registered', foreground);
  append('job/settled', foreground);
  append('tool/result', { turn: 2, message: { toolCallId: 'sync' } });
  const next = { jobId: 'next', toolCall: { callId: 'another' } };
  append('job/registered', next);
  append('tool/result', { turn: 2, message: { toolCallId: 'another' } });
  append('subagent/catalog', { childId: 'child', mode: 'continuable' });
  append('assistant/message', { turn: 2 });
  append('turn/end', { turn: 2 });
  const automatic = await cut();
  expect(await classify(before, automatic)).toBe('local');
  append('job/settled', next);
  const finished = await cut();
  expect(await classify(automatic, finished)).toBe('pending');
  append('turn/start', { turn: 3 });
  append('user/message', { source: { kind: 'tool-jobs' } });
  append('user/message', { source: { kind: 'subagent-settled', senderSessionId: 'child' } });
  append('turn/end', { turn: 3 });
  expect(await classify(automatic, await cut())).toBe('local');
});

it('a foreground job settles with its own tool result', async () => {
  const { run, done } = await runningTurn();
  const job = { jobId: 'shell', owner: 'root', toolCall: { callId: 'tool' } };
  event('job/registered', job);
  event('job/settled', job);
  answer('finished');
  await done;
  const { append, cut, classify } = journalChecks();
  const foreground = await cut();
  append('turn/start', { turn: 1 });
  append('user/message', { source: { kind: 'user', rpcId: run.executionId } });
  append('job/registered', job);
  append('job/settled', job);
  append('tool/result', { turn: 1, message: { toolCallId: 'tool' } });
  append('turn/end', { turn: 1 });
  expect(await classify(foreground, await cut())).toBe('local');
});

it('attributes fixed-cut history by submitted RPC and job identities including a late title and overlapping clients', async () => {
  const { run, done } = await runningTurn();
  const steering = steer('queued');
  await until(() => steerCalls().length > 0);
  const steerId = nativeRequest(steerCalls()[0].args).requestId;
  const job = { jobId: 'shell', owner: 'root', toolCall: { callId: 'tool' } };
  event('user/message', { id: 'steer', source: { kind: 'user', rpcId: steerId }, content: [] });
  expect(await steering).toBe(true);
  event('job/registered', job);
  answer('started');
  await done;

  const { append, cut, classify } = journalChecks();
  const previous = await cut();
  append('turn/start', { turn: 1 });
  append('user/message', { source: { kind: 'user', rpcId: run.executionId } });
  append('user/message', { source: { kind: 'user', rpcId: steerId } });
  append('job/registered', job);
  append('tool/result', { turn: 1, message: { toolCallId: 'tool' } });
  append('turn/end', { turn: 1 });
  const launched = await cut();
  append('session/title');
  const titled = await cut();
  append('job/settled', job);
  const settled = await cut();
  append('turn/start', { turn: 2 });
  append('user/message', { source: { kind: 'tool-jobs' } });
  append('assistant/message', { turn: 2 });
  append('turn/end', { turn: 2 });
  const automatic = await cut();
  expect(await classify(titled, automatic)).toBe('local');
  append('unknown/event');
  append('turn/start', { turn: 3 });
  append('user/message', { source: { kind: 'user', rpcId: 'peer' } });
  const foreign = { jobId: 'foreign', toolCall: { callId: 'unrelated' } };
  append('job/registered', foreign);
  const midTurn = await cut();
  append('assistant/message', { turn: 3 });
  append('turn/end', { turn: 3 });
  append('turn/start', { turn: 4 });
  append('user/message', { source: { kind: 'user', rpcId: run.executionId } });
  append('turn/end', { turn: 4 });
  const mixed = await cut();
  expect(await classify(previous, launched)).toBe('local');
  expect(await classify(launched, titled)).toBe('local');
  expect(await classify(titled, settled)).toBe('pending');
  expect(await classify(previous, mixed)).toBe('external');
  expect(await classify(midTurn, mixed)).toBe('external');
  expect(await classify(mixed, launched)).toBe('external');
  append('job/settled', foreign);
  expect(await classify(mixed, await cut())).toBe('external');
  const mismatch = await cut();
  append('job/settled', { ...job, toolCall: { callId: 'other' } });
  expect(await classify(mismatch, await cut())).toBe('external');
  const gap = await cut();
  seq++;
  append('session/title');
  expect(await classify(gap, await cut())).toBe('unknown');
  expect(await classify(automatic, await cut())).toBe('external');
  seq += 5000;
  expect(await classify(automatic, await cut())).toBe('unknown');
});

it('steers only into a claimed, running requested turn', async () => {
  create();
  expect(await steer('nothing running')).toBe(false);
  const run = session.execute(request());
  const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  // Admitted but not yet started by native: a steer would start a turn of its own.
  expect(await steer('too early')).toBe(false);
  begin(run.executionId); answer('done'); await done;
  expect(await steer('too late')).toBe(false);
  expect(steerCalls()).toEqual([]);
});

it.each([
  ['Stop', 'cancel'], ['an abandoned steer', 'abort'],
] as const)('withdraws a steer native has not claimed after %s and returns it as unsent', async (_case, trigger) => {
  const { run, events, done } = await runningTurn();
  const stop = new AbortController();
  const steering = steer('wait, not that', stop.signal);
  await until(() => steerCalls().length === 1);
  const rpcId = nativeRequest(steerCalls()[0].args).requestId!;
  pendingSteers([{ id: 'steer-item', rpcId, text: 'wait, not that' }]);
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/updateQueue') { pendingSteers([]); return { accepted: true }; }
    return ordinary(method, args);
  };
  if (trigger === 'cancel') run.cancel(); else stop.abort();
  expect(await steering).toBe(false);
  const removal = peer.calls.findIndex(c => c.method === 'session/updateQueue');
  expect(nativeRequest(peer.calls[removal].args)).toEqual({ sessionId: 'root', itemId: 'steer-item', action: { kind: 'remove' } });
  // An abandoned steer leaves the turn running; Stop cancels it only after the steer left native's inbox, so the steer
  // can never prefix a later prompt.
  if (trigger === 'abort') answer('carried on', 1);
  await done;
  const cancelAt = peer.calls.findIndex(c => c.method === 'session/cancel');
  expect({ cancel: cancelAt === -1 ? 'none' : cancelAt > removal ? 'after removal' : 'before removal', terminal: events.at(-1)?.type })
    .toEqual(trigger === 'cancel' ? { cancel: 'after removal', terminal: 'cancelled' } : { cancel: 'none', terminal: 'turn_completed' });
  expect(events.filter(e => e.type === 'user_message_started')).toHaveLength(1);
});

it('reports a steer native refused as unsent and an unconfirmed one as unknown', async () => {
  const { done } = await runningTurn();
  const ordinary = peer.onCall;
  let failure: Error = Object.assign(new Error('image too large'), { code: 'session/attachment-invalid' });
  peer.onCall = (method, args) => {
    if (method === 'session/prompt' && nativeRequest(args).mode === 'steer') throw failure;
    return ordinary(method, args);
  };
  expect(await steer('with a huge image')).toBe(false);
  // Without a native verdict the steer may sit in native's inbox; the caller keeps it for reconciliation.
  failure = new Error('socket hang up');
  await expect(steer('lost on the wire')).rejects.toThrow();
  peer.onCall = ordinary;
  answer('done', 1); await done;
});

it.each(['claims it', 'Stop withdraws it'] as const)('keeps tracking a steer whose admission was ambiguous until native %s', async outcome => {
  const { run, events, done } = await runningTurn();
  const ordinary = peer.onCall;
  let rpcId = '';
  peer.onCall = (method, args) => {
    if (method === 'session/prompt' && nativeRequest(args).mode === 'steer') {
      // Native admitted the steer, but its acknowledgement never arrived intact.
      rpcId = nativeRequest(args).requestId!;
      pendingSteers([{ id: 'steer-item', rpcId, text: 'add a summary' }]);
      throw new Error('socket hang up');
    }
    if (method === 'session/updateQueue') { pendingSteers([]); return { accepted: true }; }
    return ordinary(method, args);
  };
  await expect(steer('add a summary')).rejects.toThrow();
  if (outcome === 'claims it') {
    event('user/message', { id: 'user-late', content: [{ type: 'text', text: 'add a summary' }], source: { kind: 'user', rpcId } });
    answer('summarised', 1);
  } else run.cancel();
  await done;
  // A claimed steer still shows in the transcript; a withdrawn one leaves native's inbox before the turn is cancelled.
  expect({
    echoes: events.filter(e => e.type === 'user_message_started').map(e => (e as { content?: string }).content),
    removedBeforeCancel: peer.calls.findIndex(c => c.method === 'session/updateQueue') !== -1
      && peer.calls.findIndex(c => c.method === 'session/updateQueue') < peer.calls.findIndex(c => c.method === 'session/cancel'),
    terminal: events.at(-1)?.type,
  }).toEqual(outcome === 'claims it'
    ? { echoes: ['requested', 'add a summary'], removedBeforeCancel: false, terminal: 'turn_completed' }
    : { echoes: ['requested'], removedBeforeCancel: true, terminal: 'cancelled' });
});

it('gives back a steer its turn ended without claiming, before any later Stop', async () => {
  const { events, done } = await runningTurn();
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/updateQueue') { pendingSteers([]); return { accepted: true }; }
    return ordinary(method, args);
  };
  const steering = steer('and then deploy');
  await until(() => steerCalls().length === 1);
  pendingSteers([{ id: 'steer-item', rpcId: nativeRequest(steerCalls()[0].args).requestId!, text: 'and then deploy' }]);
  // The model request fails, so native ends the turn before any step boundary claims the steer.
  event('turn/end', { turn: nativeTurn, reason: { kind: 'error', error: { message: 'model unavailable' } } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
  expect(await steering).toBe(false);
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toEqual([
    { method: 'session/updateQueue', args: { request: { sessionId: 'root', itemId: 'steer-item', action: { kind: 'remove' } } } },
  ]);
  // Stop finds nothing left to remove for it.
  session.cancel();
  await until(() => session.getSnapshot().status === 'idle');
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
});

// rc.2 claims next-step input before `agent/pre-step`; a prompt hook's rejection then discards it without an echo.
it('gives back a steer native claimed but discarded when a prompt hook blocked its step', async () => {
  const { events, done } = await runningTurn();
  const steering = steer('and then deploy');
  await until(() => steerCalls().length === 1);
  const rpcId = nativeRequest(steerCalls()[0].args).requestId!;
  event('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [{ id: 'steer-item', source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'and then deploy' }] }] });
  pendingSteers([{ id: 'steer-item', rpcId, text: 'and then deploy' }]);
  event('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] });
  pendingSteers([]);
  event('turn/end', { turn: nativeTurn, reason: { kind: 'blocked' } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', recoverable: true });
  expect(await steering).toBe(false);
  expect(peer.calls.some(c => c.method === 'session/updateQueue')).toBe(false);
  expect(sessionEvents.some(e => e.type === 'session_error')).toBe(false);
  await until(() => session.getSnapshot().status === 'idle');
});

it('treats a removal native did not confirm as unknown, not as a steer it gave back', async () => {
  const { run, done } = await runningTurn();
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => method === 'session/updateQueue' ? { unexpected: true } : ordinary(method, args);
  const stop = new AbortController();
  const steering = steer('maybe not', stop.signal);
  await until(() => steerCalls().length === 1);
  pendingSteers([{ id: 'steer-item', rpcId: nativeRequest(steerCalls()[0].args).requestId!, text: 'maybe not' }]);
  stop.abort();
  await expect(steering).rejects.toThrow();
  peer.onCall = ordinary;
  answer('done', 1); await done;
  expect(run.executionId).toEqual(expect.any(String));
});

it('never lets a Stop delayed by its steer withdrawal cancel a newer turn', async () => {
  const { run, events, done } = await runningTurn();
  const ordinary = peer.onCall;
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
  peer.onCall = async (method, args) => {
    // Native removes the steer at once, but its acknowledgement arrives late.
    if (method === 'session/updateQueue') { pendingSteers([]); await acknowledged; return { accepted: true }; }
    return ordinary(method, args);
  };
  try {
  const client = await clientSteps();
  const steering = steer('wait');
  await until(() => steerCalls().length === 1);
  pendingSteers([{ id: 'steer-item', rpcId: nativeRequest(steerCalls()[0].args).requestId!, text: 'wait' }]);
  run.cancel();
  await until(() => peer.calls.some(c => c.method === 'session/updateQueue'));
  // Meanwhile the stopped turn finishes on its own and the user sends again.
  answer('finished anyway', 1); await done;
  expect(events.at(-1)?.type).toMatch(/turn_completed|cancelled/);
  const next = session.execute(request('next'));
  const nextEvents: ProviderExecutionEvent[] = [];
  const nextDone = collect(next.events, nextEvents);
  await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId! === next.executionId));
  begin(next.executionId);
  await until(() => nextEvents.some(e => e.type === 'turn_started'));
  acknowledge();
  expect(await steering).toBe(false);
  await client.answered('session/updateQueue');
  answer('next answer'); await nextDone;
  expect(nextEvents.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
  } finally { acknowledge(); }
});

it('withdraws an abandoned steer even when its admission acknowledgement failed', async () => {
  const { done } = await runningTurn();
  const ordinary = peer.onCall;
  const stop = new AbortController();
  peer.onCall = (method, args) => {
    if (method === 'session/prompt' && nativeRequest(args).mode === 'steer') {
      // Native queued it; the caller gave up while the acknowledgement was pending, and then the acknowledgement failed.
      pendingSteers([{ id: 'steer-item', rpcId: nativeRequest(args).requestId!, text: 'never mind' }]);
      stop.abort();
      throw new Error('socket hang up');
    }
    if (method === 'session/updateQueue') { pendingSteers([]); return { accepted: true }; }
    return ordinary(method, args);
  };
  // Unknown or, once native confirms the removal first, definitely unsent: never accepted.
  expect([false, 'unknown']).toContain(await steer('never mind', stop.signal).catch(() => 'unknown'));
  await until(() => peer.calls.some(c => c.method === 'session/updateQueue'));
  expect(nativeRequest(peer.calls.find(c => c.method === 'session/updateQueue')?.args)).toEqual({ sessionId: 'root', itemId: 'steer-item', action: { kind: 'remove' } });
  peer.onCall = ordinary;
  answer('carried on', 1); await done;
});

it.each([false, true])('confirms a late steer in a background turn with preceding output=%s', async precedingOutput => {
  const { run, events, done } = await runningTurn();
  const steering = steer('one more thing', undefined, 'late-input');
  await until(() => steerCalls().length === 1);
  const rpcId = nativeRequest(steerCalls()[0].args).requestId!;
  // The turn ended before native's step boundary: native starts a new turn with the steered input.
  answer('done', 1); await done;
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
  nativeTurn++; event('turn/start', { turn: nativeTurn });
  if (precedingOutput) {
    event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work before steering' }] } });
  }
  event('user/message', { id: 'user-late', content: [{ type: 'text', text: 'one more thing' }], source: { kind: 'user', rpcId } });
  expect(await steering).toBe(true);
  answer('late answer', precedingOutput ? 1 : 0);
  await until(() => sessionEvents.some(e => e.type === 'background_turn_completed'));
  expect(events.filter(e => e.type === 'user_message_started')).toHaveLength(1);
  expect(run.executionId).not.toBe(rpcId);
  expect(sessionEvents).toEqual(expect.arrayContaining([expect.objectContaining({
    type: 'user_message_started', inputId: 'late-input', content: 'one more thing', nativeUserMessageId: 'user-late', scope: expect.objectContaining({ kind: 'background' }),
  })]));
  expect(sessionEvents.filter(event => event.type === 'text_delta' || event.type === 'user_message_started')).toMatchObject([
    ...(precedingOutput ? [{ type: 'text_delta', text: 'automatic work before steering' }] : []),
    { type: 'user_message_started', content: 'one more thing', inputId: 'late-input' },
    { type: 'text_delta', text: 'late answer' },
  ]);
});

it.each(['before', 'after'])('routes an old steer claimed %s a newer requested input through that turn', async order => {
  const { done } = await runningTurn();
  const steering = steer('late steer', undefined, 'late-input');
  await until(() => steerCalls().length === 1);
  const rpcId = nativeRequest(steerCalls()[0].args).requestId!;
  answer('first answer', 1); await done;
  const next = session.execute(request('new request'));
  const events: ProviderExecutionEvent[] = [];
  const completed = collect(next.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId! === next.executionId));
  nativeTurn++; event('turn/start', { turn: nativeTurn });
  const late = () => event('user/message', { id: 'late-user', content: [{ type: 'text', text: 'late steer' }], source: { kind: 'user', rpcId } });
  if (order === 'before') late();
  event('user/message', { id: 'next-user', content: [{ type: 'text', text: 'new request' }], source: { kind: 'user', rpcId: next.executionId } });
  if (order === 'after') late();
  answer('shared answer');
  expect(await steering).toBe(true);
  await completed;
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
  // The core contract echoes a requested turn's submitted input first, then the steers claimed with it.
  expect(events.filter(e => e.type === 'user_message_started').map(e => e.nativeUserMessageId))
    .toEqual(['next-user', 'late-user']);
  expect(events.find(e => e.type === 'user_message_started' && e.nativeUserMessageId === 'late-user'))
    .toMatchObject({ inputId: 'late-input' });
  expect(sessionEvents.filter(e => e.type === 'background_turn_started' || e.type === 'user_message_started')).toEqual([]);
});

it('fails a pending steer as unknown when the Host is lost before native claims it', async () => {
  await runningTurn();
  const steering = steer('mid-flight');
  await until(() => steerCalls().length === 1);
  lifecycle.exit();
  await expect(steering).rejects.toThrow();
});

it('admits the next request sent from the previous request\'s terminal event', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    begin(nativeRequest(args).requestId!); answer(`answer ${peer.calls.filter(c => c.method === 'session/prompt').length}`);
    return { accepted: true };
  };
  create();
  const first = session.execute(request('first'));
  let next: ReturnType<ProviderExecutionSession['execute']> | undefined;
  let refused: unknown;
  for await (const e of first.events) {
    if (e.type !== 'turn_completed') continue;
    try { next = session.execute(request('second')); } catch (error) { refused = error; }
  }
  expect(refused).toBeUndefined();
  const events: ProviderExecutionEvent[] = [];
  await collect(next!.events, events);
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/prompt').map(c => nativeRequest(c.args).requestId!)).toEqual([first.executionId, next!.executionId]);
  await until(() => session.getSnapshot().status === 'idle');
});

it('removes only a cancelled queued request and preserves the automatic turn', async () => {
  create(); const run = session.execute(request());
  const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin();
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'working' }] } });
  inbox = [{ id: 'ours', source: { kind: 'user', rpcId: run.executionId }, content: [{ type: 'text', text: 'requested' }] }];
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
  run.cancel(); await done;
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toMatchObject([{ args: { request: { itemId: 'ours' } } }]);
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
  expect(events.at(-1)?.type).toBe('cancelled');
  expect(session.hasBackgroundWork?.()).toBe(true);
  answer('still automatic', 1);
  await until(() => !session.hasBackgroundWork?.());
  expect(sessionEvents.filter(e => e.type === 'background_turn_completed')).toHaveLength(1);
});

it('preserves restored user work and rejects a new send with recoverable Stop guidance', async () => {
  inbox = [{ id: 'old', source: { kind: 'user', rpcId: 'old-request' }, content: [{ type: 'text', text: 'old pending task' }] }];
  create(true); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  await collect(run.events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', recoverable: true, message: expect.stringMatching(/1 pending.*old pending task.*Stop/) });
  expect(peer.calls.some(c => c.method === 'session/prompt' || c.method === 'session/updateQueue')).toBe(false);
  expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'root', status: 'idle' });
  expect(session.hasBackgroundWork?.()).toBe(true);
  session.cancel();
  await until(() => !session.hasBackgroundWork?.());
  expect(inbox).toEqual([]);
});

it('stops owned jobs after a requested turn and drains their automatic wakeup', async () => {
  let jobs: unknown[] = [];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'job/kill') {
      begin();
      jobs = [{ id: 'job', owner: 'root', status: 'killed' }, { id: 'foreign', status: 'running' }];
      peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
      return { status: 'requested' };
    }
    return ordinaryCall(method, args);
  };
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  jobs = [{ id: 'job', owner: 'root', status: 'running' }, { id: 'foreign', status: 'running' }];
  peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
  answer('job started'); await done;
  expect(session.hasBackgroundWork?.()).toBe(true);
  session.cancel();
  await until(() => !session.hasBackgroundWork?.());
  expect(peer.calls.filter(c => c.method === 'job/kill')).toEqual([{ method: 'job/kill', args: { request: { sessionId: 'root', jobId: 'job' } } }]);
  expect(peer.calls.filter(c => c.method === 'session/cancel')).toHaveLength(1);
  expect(sessionEvents.filter(e => e.type === 'background_turn_completed')).toHaveLength(1);
  expect(session.getSnapshot().status).toBe('idle');
});

it('routes automatic questions under their background turn and fences late answers', async () => {
  let reply!: (value: Awaited<ReturnType<typeof port.askUserQuestion>>) => void;
  port.askUserQuestion = vi.fn<typeof port.askUserQuestion>(() => new Promise(resolve => { reply = resolve; }));
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId); answer('requested done'); await done;
  begin();
  peer.send('$events', { type: 'waterfall', eventId: 'question', event: 'user-questions/request', agentId: 'root', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
  await until(() => !!reply);
  const started = sessionEvents.find(e => e.type === 'background_turn_started')!;
  expect(port.askUserQuestion).toHaveBeenCalledWith(expect.objectContaining({ turnId: started.scope.kind === 'background' ? started.scope.turnId : undefined }), expect.any(AbortSignal));
  peer.send('$events', { type: 'cancel', eventId: 'question' });
  await until(() => (port.dismissInteraction as Mock).mock.calls.length > 0);
  reply({ interactionId: 'question', answers: { q: 'Yes' } });
  answer('cancelled question');
  await until(() => !session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === '$events/result')).toBe(false);
  expect(port.dismissInteraction).toHaveBeenCalledTimes(1);
});

it('buffers an early child question until its native turn is observed while the root is idle', async () => {
  let reply!: (value: Awaited<ReturnType<typeof port.askUserQuestion>>) => void;
  port.askUserQuestion = vi.fn<typeof port.askUserQuestion>(() => new Promise(resolve => { reply = resolve; }));
  const ordinaryOpen = peer.onOpen;
  let childFollow!: (value: unknown) => void;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId); answer('root done'); await done;
  peer.send('$events', { type: 'waterfall', eventId: 'child-question', event: 'user-questions/request', agentId: 'child', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
  announceChild('continuable', true);
  await until(() => !!childFollow);
  expect(port.askUserQuestion).not.toHaveBeenCalled();
  childFollow({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
  await until(() => !!reply);
  const started = sessionEvents.find(e => e.type === 'background_turn_started')!;
  expect(port.askUserQuestion).toHaveBeenCalledWith(expect.objectContaining({ turnId: started.scope.kind === 'background' ? started.scope.turnId : undefined }), expect.any(AbortSignal));
  reply({ interactionId: 'child-question', answers: { q: 'Yes' } });
  await until(() => peer.calls.some(c => c.method === '$events/result'));
  const samePermission = session.blocksSessionMessage?.('normal');
  const changedPermission = session.blocksSessionMessage?.('yolo');
  childFollow({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'completed' } } } });
  await until(() => !session.hasBackgroundWork?.());
  expect(session.getSnapshot().status).toBe('idle');
  expect(started).toMatchObject({ subagentId: 'child' });
  expect(samePermission).toBe(false);
  expect(changedPermission).toBe(true);
  expect(session.blocksSessionMessage?.('yolo')).toBe(false);
  expect(sessionEvents.filter(e => e.type === 'background_turn_completed')).toHaveLength(1);
});

it.each(['error', 'blocked'])('keeps native jobs and the Host alive after a requested %s turn', async kind => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  event('turn/end', { turn: nativeTurn, reason: { kind, ...(kind === 'error' ? { error: { message: 'Model authentication failed', code: 'AUTH' } } : {}) } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'provider', recoverable: true });
  expect(events.some(e => e.type === 'turn_completed')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
  expect(session.hasBackgroundWork?.()).toBe(true);
  const retry = session.execute(request('retry')); const retried: ProviderExecutionEvent[] = [];
  const retryDone = collect(retry.events, retried);
  await until(() => peer.calls.filter(c => c.method === 'session/prompt').length === 2);
  begin(retry.executionId); answer('recovered'); await retryDone;
  expect(retried.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
  expect(lifecycle.disposed).toBe(0);
});

function enqueue(rpcId: string): void {
  inbox = [...inbox, { id: `item-${rpcId}`, source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'requested' }] }];
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
}
function failAutomatic(): void {
  event('turn/end', { turn: nativeTurn, reason: { kind: 'error', error: { message: 'Temporary model failure' } } });
}
async function queueBehindFailedAutomaticTurn(): Promise<{ run: ReturnType<ProviderExecutionSession['execute']>; events: ProviderExecutionEvent[]; done: Promise<void> }> {
  create();
  const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin();
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work' }] } });
  enqueue(run.executionId);
  await until(() => sessionEvents.some(e => e.type === 'background_turn_started'));
  return { run, events, done };
}

// rc.2 keeps the inbox after these endings, including another client's Stop of the automatic turn.
it.each(['error', 'blocked', 'aborted'])('withdraws a queued request retained after an automatic %s turn and keeps the binding', async kind => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  const { events, done } = await queueBehindFailedAutomaticTurn();
  event('turn/end', { turn: nativeTurn, reason: { kind, ...(kind === 'error' ? { error: { message: 'Temporary model failure' } } : {}) } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', recoverable: true, message: expect.stringContaining('not sent') });
  expect(events.some(e => e.type === 'turn_started')).toBe(false);
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
  expect(inbox).toEqual([]);
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  // A stopped automatic turn ends interrupted, as its history replays it.
  expect(sessionEvents.filter(e => e.type === 'background_turn_completed'))
    .toMatchObject([{ reason: kind === 'aborted' ? 'interrupted' : 'provider-ended' }]);
  await until(() => session.getSnapshot().status === 'idle');
  expect(session.hasBackgroundWork?.()).toBe(true);
  const retry = session.execute(request('retry')); const retried: ProviderExecutionEvent[] = [];
  const retryDone = collect(retry.events, retried);
  await until(() => peer.calls.filter(c => c.method === 'session/prompt').length === 2);
  begin(retry.executionId); answer('recovered'); await retryDone;
  expect(retried.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
  expect(lifecycle.disposed).toBe(0);
});

// rc.2 claims queued input before `agent/pre-step`; a prompt hook's rejection or a pre-step failure then ends the turn
// without echoing it, and the journal's uncancelled splice is the only record of the claim.
it.each([
  { kind: 'blocked', message: 'declined your message' },
  { kind: 'error', message: 'Hook runner failed' },
])('returns a request native claimed but ended unechoed in a $kind turn', async ({ kind, message }) => {
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'item', source: { kind: 'user', rpcId: run.executionId }, content: [{ type: 'text', text: 'requested' }] }] });
  enqueue(run.executionId);
  nativeTurn++; event('turn/start', { turn: nativeTurn });
  event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  inbox = []; peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
  event('turn/end', { turn: nativeTurn, reason: { kind, ...(kind === 'error' ? { error: { message: 'Hook runner failed' } } : {}) } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', recoverable: true, message: expect.stringContaining(message) });
  expect(events.some(e => e.type === 'turn_started')).toBe(false);
  expect(sessionEvents.some(e => e.type === 'background_turn_started' || e.type === 'session_error')).toBe(false);
  expect(peer.calls.some(c => c.method === 'session/updateQueue' || c.method === 'session/cancel')).toBe(false);
  await until(() => session.getSnapshot().status === 'idle');
  await completeRequest('retry');
  expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
});

// Native claimed the item before removal, but delivers the claim frame after rejecting the removal.
async function claimDuringRecovery() {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/updateQueue') return ordinary(method, args);
    throw Object.assign(new Error('Queue item not found.'), { code: 'session/queue-item-not-found' });
  };
  const queued = await queueBehindFailedAutomaticTurn();
  const client = await clientSteps();
  failAutomatic();
  await expect(client.answered('session/updateQueue')).rejects.toMatchObject({ code: 'session/queue-item-not-found' });
  const itemId = nativeRequest(peer.calls.find(call => call.method === 'session/updateQueue')!.args).itemId!;
  inbox = inbox.filter(item => item.id !== itemId);
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
  begin(itemId.slice('item-'.length));
  return queued;
}

it('lets a request claimed during recovery run, then stops it on a later Stop', async () => {
  const { run, events, done } = await claimDuringRecovery();
  await until(() => events.some(e => e.type === 'turn_started'));
  // Recovery resumes on the applied claim frame; output from a later frame proves it yielded without ending the run.
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'claimed output' }] } });
  await until(() => events.some(e => e.type === 'text_delta'));
  expect(events.some(e => e.type === 'execution_error' || e.type === 'cancelled')).toBe(false);
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
  run.cancel();
  await until(() => peer.calls.some(c => c.method === 'session/cancel'));
  await done;
  expect(events.at(-1)?.type).toBe('cancelled');
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
  expect(session.getSnapshot().status).toBe('idle');
});

it('completes a request claimed during recovery when Stop was not requested', async () => {
  const { events, done } = await claimDuringRecovery();
  await until(() => events.some(e => e.type === 'turn_started'));
  answer('claimed answer'); await done;
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(events.filter(e => e.type === 'text_delta')).toMatchObject([{ text: 'claimed answer' }]);
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
});

it('shares one native removal between recovery and a concurrent Stop', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ordinary = peer.onCall;
  peer.onCall = async (method, args) => {
    if (method === 'session/updateQueue') await gate;
    return ordinary(method, args);
  };
  const { run, events, done } = await queueBehindFailedAutomaticTurn();
  failAutomatic();
  await until(() => peer.calls.some(c => c.method === 'session/updateQueue'));
  run.cancel();
  release(); await done;
  expect(events.at(-1)?.type).toBe('cancelled');
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
});

it.each([
  undefined,
  { selections: [], sessionReferences: [], editorSelection: null, canvasSelection: null, browserSelection: null },
  { selections: [], editorSelection: { notePath: 'note.md', mode: 'selection' as const, selectedText: 'superseded' } },
])('publishes native commands and executes compact with empty effective context %j', async context => {
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => method === 'commands/execute' && args.line === '/compact'
    ? { result: { kind: 'success', text: 'No compactable history yet.' } } : ordinaryCall(method, args);
  create(); const run = session.execute({ ...request('/compact'), context }); const events: ProviderExecutionEvent[] = [];
  // The composer dropdown re-reads the snapshot only on this signal.
  const published: Array<string[] | undefined> = [];
  session.onEvent(event => { if (event.type === 'commands_changed') published.push(session.getCommandSnapshot?.()?.map(c => c.name)); });
  const done = collect(run.events, events);
  await until(() => events.some(e => e.type === 'turn_completed'));
  await done;
  expect(peer.calls.filter(c => c.method === 'commands/execute')).toMatchObject([{ args: { agentId: 'root', line: '/compact', submittedAttachments: [] } }]);
  expect(session.getCommandSnapshot?.()?.map(c => c.name)).toEqual(['compact', 'review']);
  expect(events.filter(e => e.type === 'text_delta')).toMatchObject([{ text: 'No compactable history yet.' }]);
  expect(peer.calls.some(c => c.method === 'session/prompt')).toBe(false);
  expect(published).toEqual([['compact', 'review']]);
  await session.dispose();
  expect(published).toEqual([['compact', 'review'], undefined]);
});

it.each(['completes', 'stops'])('keeps a native compaction slower than the RPC deadline valid until it %s', async outcome => {
  let respond: ((value: unknown) => void) | undefined;
  const invoked = deferred<void>();
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => method === 'commands/execute' && args.line === '/compact'
    ? new Promise(resolve => { respond = resolve; invoked.resolve(); }) : ordinary(method, args);
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  let done: Promise<void>;
  const events: ProviderExecutionEvent[] = [];
  try {
    create();
    const run = session.execute(request('/compact'));
    done = collect(run.events, events);
    await invoked.promise;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(events.some(e => ['turn_completed', 'cancelled', 'execution_error'].includes(e.type))).toBe(false);
    if (outcome === 'completes') respond!({ result: { kind: 'success', text: 'Compacted.' } });
    else run.cancel();
  } finally { vi.useRealTimers(); }
  await done!;
  expect(events.at(-1)?.type).toBe(outcome === 'completes' ? 'turn_completed' : 'cancelled');
  expect(events.filter(e => e.type === 'text_delta').map(e => e.text)).toEqual(outcome === 'completes' ? ['Compacted.'] : []);
  // Stop aborts the native HTTP request, which is native's cancellation for the command.
  await until(() => outcome === 'completes' || peer.abandoned.includes('commands/execute'));
  expect(peer.abandoned.includes('commands/execute')).toBe(outcome === 'stops');
  expect(session.getSnapshot().status).not.toBe('invalidated');
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  const next = session.execute(request('after compaction')); const nextEvents: ProviderExecutionEvent[] = [];
  const nextDone = collect(next.events, nextEvents);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(next.executionId); answer('still bound'); await nextDone;
  expect(nextEvents.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
});

it('reads missed durable records beyond a reconnect snapshot without replaying input', async () => {
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  peer.send('session/follow', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'attempt', revision: 1, turn: nativeTurn, step: 0 } }, rootFollow('root'));
  peer.send('session/follow', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: 'Hel' } } }, rootFollow('root'));
  await until(() => events.some(e => e.type === 'text_delta'));
  const commit = { type: 'event', event: { seq: 7, time, type: 'assistant/message', data: { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'Hello' }] } } } };
  // The snapshot window starts at the open turn, whose records the session already recorded, and ends before its cursor.
  const opened = [
    { type: 'event', event: { seq: 4, time, type: 'turn/start', data: { turn: nativeTurn } } },
    { type: 'event', event: { seq: 5, time, type: 'user/message', data: { id: `user-${nativeTurn}`, content: [{ type: 'text', text: 'requested' }], source: { kind: 'user', rpcId: run.executionId } } } },
  ];
  const end = { type: 'event', event: { seq: 8, time, type: 'turn/end', data: { turn: nativeTurn, reason: { kind: 'completed' } } } };
  const ordinaryCall = peer.onCall; const ordinaryOpen = peer.onOpen;
  peer.onCall = (method, args) => method === 'session/events' && nativeRequest(args).throughSeq === 7
    ? { records: [commit], hasMore: false } : ordinaryCall(method, args);
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint !== 'session/follow') return ordinaryOpen(endpoint, args, send);
    send({ type: 'snapshot', cursor: 7, records: opened }); send(end);
  };
  for (const stream of peer.streams.values()) stream.socket.terminate();
  await done;
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(events.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Hello');
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
});

/** Answers every job stream with the current rows; other streams keep their ordinary handling. */
function serveJobs(rows: () => readonly unknown[]): void {
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs: rows() }) : ordinaryOpen(endpoint, args, send);
}

/** Waits on an actual client state change; real time only bounds a missing event. */
function observed(subscribe: (listener: () => void) => () => void, predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(ASYNC_WAIT_TIMEOUT_MS);
    const missing = () => { off(); reject(new Error('Client state change was not observed.')); };
    const check = () => {
      if (!predicate()) return;
      off(); deadline.removeEventListener('abort', missing); resolve();
    };
    const off = subscribe(check);
    deadline.addEventListener('abort', missing, { once: true });
    check();
  });
}

/** Hold the native rebaseline response so fake-clock advances cannot outrun socket recovery. */
async function holdRecovery() {
  const lease = await deepseek.attach();
  onTestFinished(() => lease.release());
  const gate = deferred<void>();
  const ordinary = peer.onCall;
  const nextList = peer.calls.filter(call => call.method === 'session/list').length + 1;
  peer.onCall = async (method, args) => {
    if (method === 'session/list') await gate.promise;
    return ordinary(method, args);
  };
  const recovering = observed(listener => lease.roster.onChange(listener), () => lease.roster.recovering);
  for (const stream of peer.streams.values()) stream.socket.terminate();
  await recovering;
  await peer.waitForCall('session/list', nextList);
  return async () => {
    gate.resolve();
    await observed(listener => lease.roster.onChange(listener), () => lease.roster.ready);
  };
}

it('fails a conversation whose reconnect replay read fails without stopping the native work the live process keeps', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  const ordinaryCall = peer.onCall; const ordinaryOpen = peer.onOpen;
  const cursor = seq + 5;
  peer.onCall = (method, args) => method === 'session/events' && nativeRequest(args).throughSeq === cursor ? NATIVE_RESET : ordinaryCall(method, args);
  peer.onOpen = (endpoint, args, send) => endpoint === 'session/follow' ? send({ type: 'snapshot', cursor, records: [] })
    : endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  for (const stream of peer.streams.values()) stream.socket.terminate();
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'transport', recoverable: true, message: 'DeepSeek HTTP transport failed.' });
  // The failed conversation retains its binding, so the work it keeps stays visible and stoppable.
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
});

it('keeps native work when withdrawing a request queued behind a failed automatic turn fails on the transport', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => method === 'session/updateQueue' ? NATIVE_RESET : ordinaryCall(method, args);
  const { events, done } = await queueBehindFailedAutomaticTurn();
  failAutomatic();
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'transport', recoverable: true, message: 'DeepSeek HTTP transport failed.' });
  // The failed conversation retains its binding, so the work it keeps stays visible and stoppable.
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  // Only the withdrawal itself reached native; no cleanup removed queued input, cancelled or killed anything.
  expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
});

it('keeps native work when withdrawing after a failed automatic turn outwaits Host recovery', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  create();
  const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin();
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work' }] } });
  await until(() => sessionEvents.some(e => e.type === 'background_turn_started'));
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  try {
    // The automatic turn fails just before native's heartbeat drops the client, so the withdrawal waits on recovery.
    failAutomatic();
    await observed(listener => session.onEvent(listener), () => sessionEvents.some(event => event.type === 'background_turn_completed'));
    const recover = await holdRecovery();
    await vi.advanceTimersByTimeAsync(11_000);
    await recover();
    // The withdrawal's deadline resumes with the transport and then expires; native never shows the queued input.
    await vi.advanceTimersByTimeAsync(14_000);
    await done;
  } finally { vi.useRealTimers(); }
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', recoverable: true });
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill' || c.method === 'session/updateQueue')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
});

it('finishes a Stop requested before its prompt fails on the transport', async () => {
  let jobs: unknown[] = [];
  serveJobs(() => jobs);
  let reset!: () => void;
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/prompt') return new Promise(resolve => { reset = () => resolve(NATIVE_RESET); });
    if (method === 'job/kill') { jobs = []; peer.send('job/list', { type: 'rows', jobs }, jobsOf('root')); return { status: 'requested' }; }
    return ordinaryCall(method, args);
  };
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => !!reset);
  // Native starts the submitted turn and its job before acknowledging the prompt or echoing the message.
  nativeTurn++;
  event('turn/start', { turn: nativeTurn });
  jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
  await until(() => !!session.hasBackgroundWork?.());
  run.cancel();
  reset();
  await done;
  await until(() => session.getSnapshot().status === 'invalidated' && !session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(true);
  expect(peer.calls.some(c => c.method === 'job/kill')).toBe(true);
  expect(jobs).toEqual([]);
});

it.each([false, true])('rebinds a send after a retained transport failure without cancelling it (Host lost before rebinding: %s)', async hostLost => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  let resets = 0;
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => method === '$events/result' && !resets++ ? NATIVE_RESET : ordinaryCall(method, args);
  port.askUserQuestion = vi.fn<typeof port.askUserQuestion>(async () => ({ interactionId: 'question', answers: { q: 'Yes' } }));
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  peer.send('$events', { type: 'waterfall', eventId: 'question', event: 'user-questions/request', agentId: 'root', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
  await done;
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  const retry = session.execute(request('retry')); const retried: ProviderExecutionEvent[] = [];
  // The retained binding's process ends after the send is requested but before it rebinds.
  if (hostLost) lifecycle.exit();
  const retryDone = collect(retry.events, retried);
  await until(() => peer.calls.filter(c => c.method === 'session/prompt').length === 2);
  begin(retry.executionId); answer('resent'); await retryDone;
  expect(retried.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
});

it('fails a send whose initial control baseline never arrives instead of waiting forever', async () => {
  const ordinaryOpen = peer.onOpen;
  // A healthy socket that never baselines native control state; no Host recovery is in progress.
  peer.onOpen = (endpoint, args, send) => { if (endpoint !== 'session/control') ordinaryOpen(endpoint, args, send); };
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const events: ProviderExecutionEvent[] = [];
  try {
    create(); const run = session.execute(request());
    const done = collect(run.events, events);
    await observed(listener => session.onEvent(listener), () => session.getSnapshot().providerSessionId === 'root');
    await vi.advanceTimersByTimeAsync(30_001);
    await done;
  } finally { vi.useRealTimers(); }
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', recoverable: true });
  expect(peer.calls.some(c => c.method === 'session/prompt')).toBe(false);
});

it('holds a message sent during a long Host recovery until the transport returns, keeping earlier native work', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  create(); await completeRequest();
  expect(session.hasBackgroundWork?.()).toBe(true);
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const events: ProviderExecutionEvent[] = [];
  const prompts = (): number => peer.calls.filter(c => c.method === 'session/prompt').length;
  let run!: ReturnType<ProviderExecutionSession['execute']>;
  let done!: Promise<void>;
  try {
    const recover = await holdRecovery();
    run = session.execute(request('during recovery'));
    done = collect(run.events, events);
    // Longer than admission's readiness deadline: recovery pauses it.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events.some(e => e.type === 'execution_error')).toBe(false);
    expect(prompts()).toBe(1);
    await recover();
    await peer.waitForCall('session/prompt', 2);
  } finally { vi.useRealTimers(); }
  begin(run.executionId); answer('after recovery'); await done;
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
});

it('finishes a background Stop once a Host recovery longer than its deadline completes', async () => {
  let jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'job/kill') { jobs = []; peer.send('job/list', { type: 'rows', jobs }, jobsOf('root')); return { status: 'requested' }; }
    return ordinaryCall(method, args);
  };
  create(); await completeRequest();
  expect(session.hasBackgroundWork?.()).toBe(true);
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const kills = (): number => peer.calls.filter(c => c.method === 'job/kill').length;
  try {
    const recover = await holdRecovery();
    session.cancel();
    // Twice Stop's own deadline: recovery pauses it rather than abandoning the job.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kills()).toBe(0);
    await recover();
    await peer.waitForCall('job/kill');
  } finally { vi.useRealTimers(); }
  await observed(listener => session.onEvent(listener), () => kills() === 1 && !session.hasBackgroundWork?.());
  expect(jobs).toEqual([]);
  expect(session.getSnapshot().status).toBe('idle');
  expect(lifecycle.disposed).toBe(0);
});

it('keeps background work when a request cancelled before sending still holds its slot', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  let acknowledge: (() => void) | undefined;
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/prompt' && !acknowledge) return new Promise(resolve => { acknowledge = () => resolve({ accepted: true }); });
    if (method === '$events/result') return NATIVE_RESET;
    return ordinaryCall(method, args);
  };
  create();
  const first = session.execute(request()); const firstEvents: ProviderExecutionEvent[] = [];
  const firstDone = collect(first.events, firstEvents);
  await until(() => !!acknowledge);
  // Native runs the turn before acknowledging its prompt, so the finished request keeps the slot.
  begin(first.executionId); answer('first done'); await firstDone;
  const second = session.execute(request('second')); const secondEvents: ProviderExecutionEvent[] = [];
  const secondDone = collect(second.events, secondEvents);
  second.cancel(); await secondDone;
  expect(secondEvents.at(-1)?.type).toBe('cancelled');
  // A subagent's approval is declined without the user; the transport fails that background answer.
  announceChild('continuable', true);
  peer.send('$events', { type: 'waterfall', eventId: 'approval', event: 'approval/request', agentId: 'child', request: {} });
  // The failed conversation retains its binding, so the work it keeps stays visible and stoppable.
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === '$events/result')).toBe(true);
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'subagents/interruptByUser' || c.method === 'job/kill')).toBe(false);
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
  acknowledge!();
});

it('finishes an explicit Stop whose job cleanup the transport interrupted', async () => {
  let jobs: unknown[] = [];
  let kills = 0;
  serveJobs(() => jobs);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'job/kill') return ordinaryCall(method, args);
    if (kills++ === 0) return NATIVE_RESET;
    jobs = [{ id: 'job', owner: 'root', status: 'killed' }];
    peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
    return { status: 'requested' };
  };
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
  answer('job started'); await done;
  expect(session.hasBackgroundWork?.()).toBe(true);
  session.cancel();
  await until(() => kills === 2 && !session.hasBackgroundWork?.());
  expect(jobs).toEqual([{ id: 'job', owner: 'root', status: 'killed' }]);
  expect(session.getSnapshot().status).toBe('invalidated');
  expect(lifecycle.disposed).toBe(0);
});

it('fails the conversation on a transport failure without stopping the native work the live process keeps, until it closes', async () => {
  let jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === '$events/result') return NATIVE_RESET;
    if (method === 'job/kill') { jobs = []; peer.send('job/list', { type: 'rows', jobs }, jobsOf('root')); return { status: 'requested' }; }
    return ordinaryCall(method, args);
  };
  port.askUserQuestion = vi.fn<typeof port.askUserQuestion>(async () => ({ interactionId: 'question', answers: { q: 'Yes' } }));
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  peer.send('$events', { type: 'waterfall', eventId: 'question', event: 'user-questions/request', agentId: 'root', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'transport', recoverable: true, message: 'DeepSeek HTTP transport failed.' });
  // The failed conversation retains its binding, so the work it keeps stays visible and stoppable.
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill')).toBe(false);
  expect(lifecycle.disposed).toBe(0);
  // Closing the failed conversation still stops the work it retained.
  await session.dispose();
  expect(peer.calls.filter(c => c.method === 'job/kill')).toEqual([{ method: 'job/kill', args: { request: { sessionId: 'root', jobId: 'job' } } }]);
  expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(true);
});

it('stops the native work of a failed conversation closed while its binding is being retained', async () => {
  let jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  serveJobs(() => jobs);
  const ordinaryCall = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === '$events/result') return NATIVE_RESET;
    if (method === 'job/kill') { jobs = []; peer.send('job/list', { type: 'rows', jobs }, jobsOf('root')); return { status: 'requested' }; }
    return ordinaryCall(method, args);
  };
  port.askUserQuestion = vi.fn<typeof port.askUserQuestion>(async () => ({ interactionId: 'question', answers: { q: 'Yes' } }));
  create();
  let closed: Promise<void> | undefined;
  // A consumer closes the conversation as soon as it observes the failure, while the failure is still detaching.
  session.onEvent(event => {
    if (!closed && event.type === 'session_state_changed' && event.snapshot.status === 'invalidated') closed = session.dispose();
  });
  const run = session.execute(request());
  const done = collect(run.events, []);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  peer.send('$events', { type: 'waterfall', eventId: 'question', event: 'user-questions/request', agentId: 'root', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
  await done;
  await until(() => !!closed);
  await closed;

  expect(peer.calls.filter(c => c.method === 'job/kill')).toEqual([{ method: 'job/kill', args: { request: { sessionId: 'root', jobId: 'job' } } }]);
  expect(session.hasBackgroundWork?.()).toBe(false);
});

it('resolves native tool image references inside the owning session', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => method === 'session/attachment'
    ? { attachment: { attachmentId: nativeRequest(args).attachmentId, mediaType: 'image/png' }, data: 'aW1hZ2U=' } : ordinary(method, args);
  create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  event('tool/call', { callId: 'image', name: 'read_image', arguments: '{"path":"pixel.png"}' });
  event('tool/result', { message: { toolCallId: 'image', content: [{ type: 'image', attachment: { attachmentId: 'image-data' } }] } });
  answer('seen'); await done;
  expect(events.find(e => e.type === 'tool_completed')).toMatchObject({ resultDetails: { resultImages: [{ kind: 'data', mediaType: 'image/png', data: 'aW1hZ2U=' }] } });
  expect(peer.calls.find(c => c.method === 'session/attachment')?.args).toEqual({ request: { sessionId: 'root', attachmentId: 'image-data', attachment: { attachmentId: 'image-data' } } });
});

it('recovers the saved native preset before resuming an unbound conversation', async () => {
  const ordinary = peer.onCall;
  peer.onCall = async (method, args) => {
    const value = await ordinary(method, args) as import('@/providers/deepseek/history/DeepSeekJournal').DeepSeekProjection;
    return method === 'session/projections' ? { ...value, values: { ...value.values, agentPreset: 'claudian-code' } } : value;
  };
  session = new DeepSeekExecutionBackend(host.getRuntimeHost('deepseek'), () => deepseek).createSession({
    lifecycle: 'persistent', nativePersistence: 'enabled', workingDirectory: '/vault', interactionPort: port, resumeSeed: { providerSessionId: 'root' },
  });
  const run = session.execute(request()); const events: ProviderExecutionEvent[] = []; const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  expect(nativeRequest(peer.calls.find(c => c.method === 'session/prompt')?.args).sessionId).toBe('root');
  // Claudian archive state is authoritative: a resumed conversation is never left gated by a native archive.
  const methods = peer.calls.map(c => c.method);
  expect(peer.calls.filter(c => c.method === 'workspace/unarchiveSession')).toEqual([{ method: 'workspace/unarchiveSession', args: { request: { sessionId: 'root' } } }]);
  expect(methods.indexOf('workspace/unarchiveSession')).toBeLessThan(methods.indexOf('session/prompt'));
  begin(run.executionId); answer('resumed'); await done;
  expect(session.getSnapshot().providerState).toMatchObject({ preset: 'claudian-code' });
  // The legacy code-mode preset is an alias of the chat preset: it follows the live preference like any conversation.
  expect(lifecycle.codeModes).toEqual([{ enabled: false, promptsSent: 0 }]);
});

it.each([
  { reasoning: undefined, saved: undefined, sent: 'high' },
  { reasoning: undefined, saved: 'low', sent: 'low' },
  // A stale saved preference is not a supported default; omitted reasoning falls back to High.
  { reasoning: undefined, saved: 'max', sent: 'high' },
  { reasoning: null, saved: 'low', sent: undefined },
  { reasoning: 'low', saved: 'high', sent: 'low' },
])('honors reasoning semantics for $reasoning with saved preference $saved', async ({ reasoning, saved, sent }) => {
  const config = getProviderConfig(host.settings, 'deepseek');
  config.preferredReasoningByModel = saved ? { 'deepseek:native/model': saved } : {};
  setProviderConfig(host.settings, 'deepseek', config);
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'models/catalog') return { groups: [{ id: 'native', models: [{ id: 'model', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }] };
    if (method === 'session/selectModel') return { selected: { provider: 'native', model: 'model', ...(nativeRequest(args).reasoningEffort ? { reasoningEffort: nativeRequest(args).reasoningEffort } : {}) } };
    return ordinary(method, args);
  };
  try {
    create(); const input = request();
    const run = session.execute({ ...input, configuration: { ...input.configuration, model: 'deepseek:native/model', reasoning } });
    const events: ProviderExecutionEvent[] = []; const done = collect(run.events, events);
    await until(() => peer.calls.some(c => c.method === 'session/prompt'));
    expect(nativeRequest(peer.calls.find(c => c.method === 'session/selectModel')?.args).reasoningEffort).toBe(sent);
    begin(run.executionId); answer('model selected'); await done;
  } finally { delete config.preferredReasoningByModel; setProviderConfig(host.settings, 'deepseek', config); }
});

it('cancels admission during shared Host startup without binding a native session', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await deepseek.dispose();
  ({ deepseek, lifecycle } = peer.host({ beforeStart: () => gate }));
  create();
  const run = session.execute(request()); const events: ProviderExecutionEvent[] = []; const done = collect(run.events, events);
  await until(() => lifecycle.starts === 1);
  run.cancel(); await done;
  expect(events.at(-1)?.type).toBe('cancelled');
  await until(() => session.getSnapshot().status === 'idle');
  release();
  const retry = session.execute(request('replacement')); const retried: ProviderExecutionEvent[] = []; const retryDone = collect(retry.events, retried);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(retry.executionId); answer('bound once'); await retryDone;
  expect(lifecycle.starts).toBe(1);
  expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
});

it('reports a failed shared Host startup as a request error and keeps the session bindable', async () => {
  await deepseek.dispose();
  const start = vi.fn(async () => {}).mockRejectedValueOnce(new Error('DeepSeek Harness CLI was not found.'));
  ({ deepseek, lifecycle } = peer.host({ beforeStart: start }));
  create();
  const sessionEvents: string[] = [];
  session.onEvent(event => sessionEvents.push(event.type));
  const events: ProviderExecutionEvent[] = [];
  await collect(session.execute(request()).events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', message: 'DeepSeek Harness CLI was not found.' });
  await until(() => session.getSnapshot().status === 'idle');
  expect(sessionEvents).not.toContain('session_error');
  const retry = session.execute(request('replacement')); const retried: ProviderExecutionEvent[] = []; const retryDone = collect(retry.events, retried);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(retry.executionId); answer('bound after repair'); await retryDone;
  expect(retried.at(-1)?.type).toBe('turn_completed');
});

it('rejects an explicit model removed from the enabled selection', async () => {
  create(); const input = request(); const events: ProviderExecutionEvent[] = [];
  const run = session.execute({ ...input, configuration: { ...input.configuration, model: 'deepseek:native/removed', reasoning: null } });
  const done = collect(run.events, events);
  await until(() => events.some(e => e.type === 'execution_error'));
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', message: expect.stringContaining('unavailable') });
  expect(peer.calls.some(c => c.method === 'session/selectModel' || c.method === 'session/prompt')).toBe(false);
});

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + ASYNC_WAIT_TIMEOUT_MS;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Native execution fixture timed out.'); await new Promise(resolve => setTimeout(resolve, 5)); }
}

it('checks the permission boundary after reading native permission state', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ordinary = peer.onCall;
  peer.onCall = async (method, args) => {
    if (method === 'session/projections') await gate;
    return ordinary(method, args);
  };
  create();
  const input = request();
  const elevated = { ...input, configuration: { ...input.configuration, permissionMode: 'yolo' } };
  const events: ProviderExecutionEvent[] = [];
  const done = collect(session.execute(elevated).events, events);
  await until(() => peer.calls.some(c => c.method === 'session/projections'));
  begin();
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work' }] } });
  await until(() => sessionEvents.some(e => e.type === 'background_turn_started'));
  release();
  await until(() => events.some(e => e.type === 'execution_error') || peer.calls.some(c => c.method === 'commands/execute'));
  expect(peer.calls.some(c => c.method === 'commands/execute')).toBe(false);
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', recoverable: true, message: expect.stringContaining('Stop') });
  expect(permission).toBe('workspace-write');
  answer('background remains live');
});

async function createMainChat(options: Omit<NativePeerHostOptions, 'beforeStart'> = {}, settings: Partial<ChatSettings> = {}) {
  const start = vi.fn(async (_signal: AbortSignal) => {});
  await deepseek.dispose();
  ({ deepseek, lifecycle } = peer.host({ ...options, beforeStart: start }));
  const coordinator = createCoordinator({
    resolveBackend: () => new DeepSeekExecutionBackend(host.getRuntimeHost('deepseek'), () => deepseek),
    onRequestedEvent: event => fixture.controller.handleExecutionEvent(event),
  });
  const image: ImageAttachment = { id: 'image', name: 'pixel.png', mediaType: 'image/png', data: 'aW1hZ2U=', size: 5, source: 'paste' };
  const fixture = await createFixture({
    getTabProviderId: () => 'deepseek',
    getSettings: () => ({ model: '', reasoning: null, permissionMode: 'normal', serviceTier: 'default', ...settings }),
    getExecutionCoordinator: () => coordinator.coordinator,
  });
  fixture.plugin.getConversationMetadata.mockReturnValue({ ...fixture.plugin.getConversationMetadata('conversation-1')!, providerId: 'deepseek' });
  await coordinator.coordinator.bindConversation({ conversationId: 'conversation-1', providerId: 'deepseek' });
  return { fixture, start, image, coordinator: coordinator.coordinator, sessionEvents: coordinator.sessionEvents, interactionPort: coordinator.interactionPort, getImages: () => fixture.images.getAttachedImages(), clearImages: () => fixture.images.clearImages(), attachImage: () => fixture.images.setImages([image]),
    dispose: async () => { await coordinator.coordinator.dispose(); await coordinator.registry.dispose(); },
  };
}

it.each([true, false])('executes compact from main chat independently of the native list (listed: %s)', async listed => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'commands/list' && !listed) return [];
    if (method === 'session/prompt') throw new Error('Compaction must not become a prompt');
    if (method === 'commands/execute' && args.line === '/compact') return { result: { kind: 'success', text: 'Compacted.' } };
    return ordinary(method, args);
  };
  const chat = await createMainChat();
  try {
    chat.fixture.input.value = '/compact';
    await chat.fixture.controller.sendMessage();
    expect(peer.calls.filter(c => c.method === 'commands/execute')).toMatchObject([{ args: { line: '/compact' } }]);
    expect(peer.calls.some(c => c.method === 'session/prompt')).toBe(false);
    expect(chat.fixture.input.value).toBe('');
    expect(chat.fixture.state.activity?.kind).not.toBe('error');
  } finally { await chat.dispose(); }
});

it('restores text and images after definite native rejection and retries on the same binding', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    if (nativeRequest(args).content!.some(block => isRecord(block) && block.type === 'image')) {
      throw Object.assign(new Error('This model does not support image input.'), { code: 'session/attachment-invalid' });
    }
    begin(nativeRequest(args).requestId!); answer('retry accepted');
    return { accepted: true };
  };
  const chat = await createMainChat();
  try {
    chat.attachImage(); chat.fixture.input.value = 'inspect this';
    await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('inspect this');
    expect(chat.getImages()).toEqual([chat.image]);
    expect(chat.fixture.state.messages).toEqual([]);
    expect(chat.fixture.state.activity?.kind).not.toBe('error');
    chat.clearImages();
    await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('');
    expect(chat.fixture.state.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
    expect(chat.start).toHaveBeenCalledTimes(1);
    expect(chat.fixture.state.activity?.kind).not.toBe('error');
  } finally { await chat.dispose(); }
});

it('restores the draft after a definite model rejection and keeps the binding and its running job', async () => {
  const jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  let reject = false;
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/selectModel') {
      if (reject) throw Object.assign(new Error('Reasoning effort "max" is not supported by native/model.'), { code: 'session/model-unavailable' });
      return { selected: { provider: 'native', model: 'model', reasoningEffort: nativeRequest(args).reasoningEffort } };
    }
    if (method === 'session/prompt') { begin(nativeRequest(args).requestId!); answer('accepted'); return { accepted: true }; }
    return ordinary(method, args);
  };
  const chat = await createMainChat({}, { model: 'deepseek:native/model', reasoning: 'high', permissionMode: 'normal' });
  try {
    chat.fixture.input.value = 'start job'; await chat.fixture.controller.sendMessage();
    expect(chat.coordinator.hasBackgroundWork).toBe(true);
    reject = true;
    chat.fixture.input.value = 'rejected model'; await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('rejected model');
    expect(chat.fixture.state.messages.filter(m => m.role === 'user')).toHaveLength(1);
    // A failed binding reports its session error before the rejected run ends; its asynchronous stop is checked after the retry.
    expect(chat.sessionEvents.some(e => e.type === 'session_error')).toBe(false);
    expect(chat.coordinator.hasBackgroundWork).toBe(true);
    reject = false;
    await chat.fixture.controller.sendMessage();
    expect(chat.sessionEvents.some(e => e.type === 'session_error')).toBe(false);
    expect(chat.coordinator.hasBackgroundWork).toBe(true);
    expect(chat.fixture.input.value).toBe('');
    expect(chat.fixture.state.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
    expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(2);
    expect(peer.calls.some(c => c.method === 'job/kill' || c.method === 'session/cancel')).toBe(false);
    expect(lifecycle.disposed).toBe(0);
  } finally { await chat.dispose(); }
});

it('restores a queued draft withdrawn after a failed automatic turn and retries on the same binding', async () => {
  const ordinary = peer.onCall;
  let fail = true;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    if (fail) {
      begin();
      event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work' }] } });
      enqueue(nativeRequest(args).requestId!); failAutomatic();
    }
    else { begin(nativeRequest(args).requestId!); answer('retry accepted'); }
    return { accepted: true };
  };
  const chat = await createMainChat();
  try {
    chat.fixture.input.value = 'queued behind failure'; await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('queued behind failure');
    expect(chat.fixture.state.messages).toEqual([]);
    expect(peer.calls.filter(c => c.method === 'session/updateQueue')).toHaveLength(1);
    fail = false;
    await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('');
    expect(chat.fixture.state.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(peer.calls.filter(c => c.method === 'session/create')).toHaveLength(1);
    expect(peer.calls.some(c => c.method === 'session/cancel')).toBe(false);
  } finally { await chat.dispose(); }
});

it('keeps an unknown prompt failure ambiguous and invalidates the session', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/prompt') throw new Error('Connection ended after possible admission.');
    return ordinary(method, args);
  };
  create(); const events: ProviderExecutionEvent[] = [];
  await collect(session.execute(request()).events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'transport' });
  expect(session.getSnapshot().status).toBe('invalidated');
});

it.each<Partial<ProviderExecutionRequest>>([
  { context: { linkedContent: { path: 'note.md' } } },
  { context: { sessionReferences: [{ id: 'other', title: 'Other', providerId: 'deepseek', updatedAt: testDate().toISOString() }] } },
  { context: { selections: [{ kind: 'editor', selection: { notePath: 'note.md', mode: 'selection', selectedText: 'selected' } }] } },
  { input: [{ type: 'text', text: '/compact' }, { type: 'image', image: { id: 'i', name: 'i.png', mediaType: 'image/png', data: 'aW1hZ2U=', size: 5, source: 'paste' } }] },
])('keeps real context and images out of native compact commands: %j', async attachments => {
  create(); const events: ProviderExecutionEvent[] = [];
  await collect(session.execute({ ...request('/compact'), ...attachments }).events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', message: expect.stringContaining('attachments') });
  expect(peer.calls.some(c => c.method === 'commands/execute' || c.method === 'session/prompt')).toBe(false);
});

it('restores the draft and retries a corrected startup on the same chat binding', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    begin(nativeRequest(args).requestId!); answer('started after repair'); return { accepted: true };
  };
  const chat = await createMainChat();
  chat.start.mockRejectedValueOnce(new Error('DeepSeek Web profile is unavailable.'));
  try {
    chat.fixture.input.value = 'start this';
    await chat.fixture.controller.sendMessage();
    expect(chat.fixture.input.value).toBe('start this');
    expect(chat.fixture.state.messages).toEqual([]);
    await chat.fixture.controller.sendMessage();
    expect(chat.start).toHaveBeenCalledTimes(2);
    expect(chat.fixture.input.value).toBe('');
    expect(chat.fixture.state.messages.map(m => m.role)).toEqual(['user', 'assistant']);
  } finally { await chat.dispose(); }
});

it.each(['root', 'child'])('closes %s background scope on process exit and waits for teardown before retrying', async owner => {
  let release!: () => void;
  const retirement = new Promise<void>(resolve => { release = resolve; });
  const chat = await createMainChat({ onDispose: () => retirement });
  chat.interactionPort.askUserQuestion.mockImplementation(() => new Promise(() => {}));
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    begin(nativeRequest(args).requestId!); answer('answer'); return { accepted: true };
  };
  let childFollow!: (value: unknown) => void;
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  try {
    chat.fixture.input.value = 'first'; await chat.fixture.controller.sendMessage();
    if (owner === 'root') {
      begin();
      event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'background work' }] } });
    } else {
      announceChild('continuable', true);
      await until(() => !!childFollow);
      childFollow({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
      peer.send('$events', { type: 'waterfall', eventId: 'child-question', event: 'user-questions/request', agentId: 'child', request: { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }] }] } });
    }
    await until(() => chat.sessionEvents.some(e => e.type === 'background_turn_started'));
    expect(chat.coordinator.hasBackgroundWork).toBe(true);
    lifecycle.exit();
    await until(() => lifecycle.disposed === 1);
    expect(chat.sessionEvents.filter(e => e.type === 'background_turn_completed')).toMatchObject([{ reason: 'provider-ended' }]);
    const attach = vi.spyOn(deepseek, 'attach');
    chat.fixture.input.value = 'after restart'; const retry = chat.fixture.controller.sendMessage();
    // A replacement start follows an attachment request within microtasks unless the Host waits for teardown.
    await until(() => attach.mock.calls.length > 0);
    await new Promise(resolve => setImmediate(resolve));
    expect(chat.start).toHaveBeenCalledTimes(1);
    release(); await retry;
    expect(chat.start).toHaveBeenCalledTimes(2);
    await until(() => !chat.coordinator.hasBackgroundWork);
    expect(peer.calls.filter(c => c.method === 'session/create')).toMatchObject([{ args: { request: {} } }]);
    expect(peer.calls.filter(c => c.method === 'session/prompt').map(c => nativeRequest(c.args).sessionId)).toEqual(['root', 'root']);
    expect(chat.fixture.state.messages.filter(m => m.role === 'user')).toHaveLength(2);
  } finally { release(); await chat.dispose(); }
});

/** A bound root with a running job and a continuable child whose follow snapshot native still holds back. */
async function holdChildSnapshot(): Promise<{ childSnapshot: () => void; rootJobs: unknown[] }> {
  const ordinaryOpen = peer.onOpen;
  let childFollow: ((value: unknown) => void) | undefined;
  let childJobs: ((value: unknown) => void) | undefined;
  const rootJobs = [{ id: 'job', owner: 'root', status: 'running' }];
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    // Hold only the child's first jobs anchor; its turn-end rebaseline answers at once.
    if (endpoint === 'job/list' && nativeRequest(args).sessionId === 'child' && !childJobs) { childJobs = send; return; }
    if (endpoint === 'job/list') { send({ type: 'rows', jobs: nativeRequest(args).sessionId === 'root' ? rootJobs : [] }); return; }
    ordinaryOpen(endpoint, args, send);
  };
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'job/kill') {
      rootJobs.length = 0;
      peer.send('job/list', { type: 'rows', jobs: rootJobs }, jobsOf('root'));
      return {};
    }
    if (method === 'subagents/interruptByUser') {
      childFollow!({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'cancelled' } } } });
      return {};
    }
    return ordinary(method, args);
  };
  create(); await completeRequest();
  announceChild('continuable', true);
  await until(() => !!childFollow && !!childJobs);
  // The child's jobs precede the failing root frames on the shared stream, so only its snapshot remains to make it ready.
  childJobs!({ type: 'rows', jobs: [] });
  return { childSnapshot: () => childFollow!({ type: 'snapshot', cursor: 0, records: [] }), rootJobs };
}

// These peers end the child without publishing its settlement notice to the parent.
async function stopWithoutChildNotice(action: 'cancel' | 'close', releaseSnapshot?: () => void) {
  const client = await clientSteps();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const mark = client.mark();
    const stopped = action === 'close' ? session.dispose() : session.cancel();
    releaseSnapshot?.();
    await client.answered('subagents/interruptByUser');
    await client.reanchored('child', mark);
    // Closing also kills the root job. Neither action should need the readiness timeout.
    if (action === 'close') await client.answered('job/kill');
    await vi.advanceTimersByTimeAsync(999);
    if (action === 'cancel') expect(session.getSnapshot().status).toBe('cancelling');
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
  } finally {
    vi.useRealTimers();
  }
}

it('fails promptly without stopping owned work when a follow failure races a pending child snapshot', async () => {
  const { childSnapshot, rootJobs } = await holdChildSnapshot();
  // Root frame processing fails (overlapping turns) while the child's snapshot is still in flight.
  nativeTurn++; event('turn/start', { turn: nativeTurn }); event('turn/start', { turn: nativeTurn + 1 });
  await until(() => session.getSnapshot().status === 'invalidated');
  childSnapshot();
  // No Stop is in progress, so the failure releases the binding and the live process keeps the root job and child.
  await until(() => session.getSnapshot().status === 'invalidated' && !!session.hasBackgroundWork?.());
  expect(peer.calls.some(c => c.method === 'job/kill' || c.method === 'subagents/interruptByUser' || c.method === 'session/cancel')).toBe(false);
  expect(rootJobs).toHaveLength(1);
  await stopWithoutChildNotice('close');
});

it('stops owned work promptly when closing races a pending child snapshot', async () => {
  const { childSnapshot } = await holdChildSnapshot();
  await stopWithoutChildNotice('close', childSnapshot);
  expect(peer.calls.filter(c => c.method === 'job/kill')).toMatchObject([{ args: { request: { sessionId: 'root', jobId: 'job' } } }]);
  expect(peer.calls.filter(c => c.method === 'subagents/interruptByUser')).toMatchObject([{ args: { childSessionId: 'child' } }]);
});

it('completes normalized reasoning and permits the next send on the same session', async () => {
  create(); const events: ProviderExecutionEvent[] = [];
  const run = session.execute(request()); const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  const frame = (value: unknown) => peer.send('session/follow', { type: 'assistant-stream', frame: value }, rootFollow('root'));
  frame({ type: 'start', attemptId: 'attempt', revision: 1, turn: nativeTurn, step: 0 });
  frame({ type: 'chunk', attemptId: 'attempt', revision: 2, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'Example reasoning\n\n' } });
  frame({ type: 'chunk', attemptId: 'attempt', revision: 3, index: 1, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Example reasoning' } } });
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [
    { type: 'reasoning', text: 'Example reasoning' }, { type: 'text', text: 'Answer' },
  ] } });
  event('turn/end', { turn: nativeTurn, reason: { kind: 'completed' } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
  expect(events.filter(e => e.type === 'thinking_delta' || e.type === 'text_delta')).toMatchObject([
    { type: 'thinking_delta', text: 'Example reasoning' }, { type: 'text_delta', text: 'Answer' },
  ]);
  await completeRequest('next turn');
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(2);
});

it('keeps reload guidance after transcript divergence instead of rebinding or resending', async () => {
  create(); const events: ProviderExecutionEvent[] = [];
  const run = session.execute(request()); const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId);
  peer.send('session/follow', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'attempt', revision: 1, turn: nativeTurn, step: 0 } }, rootFollow('root'));
  peer.send('session/follow', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: 'Partial answer' } } }, rootFollow('root'));
  event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'Contradictory answer' }] } });
  await done;
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringMatching(/reload.*reopen/i) });
  await until(() => session.getSnapshot().status === 'invalidated');
  // The shared Host stays up for other conversations.
  expect(lifecycle.disposed).toBe(0);
  const retry: ProviderExecutionEvent[] = [];
  await collect(session.execute(request('try again')).events, retry);
  expect(retry.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', message: expect.stringMatching(/reload.*reopen/i) });
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
  expect(session.getSnapshot().status).toBe('invalidated');
});

it('verifies permission once per binding and after mode changes rather than reading history on every turn', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method !== 'session/prompt') return ordinary(method, args);
    begin(nativeRequest(args).requestId!); answer('done'); return { accepted: true };
  };
  create();
  const execute = async (mode: string) => {
    const input = request(); const events: ProviderExecutionEvent[] = [];
    await collect(session.execute({ ...input, configuration: { ...input.configuration, permissionMode: mode } }).events, events);
    expect(events.at(-1)?.type).toBe('turn_completed');
    await until(() => !session.hasBackgroundWork?.());
    return events;
  };
  await execute('normal');
  const initialPages = peer.calls.filter(c => c.method === 'session/events').length;
  expect(initialPages).toBeGreaterThan(0);
  await execute('normal');
  expect(peer.calls.filter(c => c.method === 'session/events')).toHaveLength(initialPages);
  const applied = await execute('yolo');
  // The mode Claudian applied is not a native change: reporting it could overwrite a newer pick made meanwhile.
  expect(applied).not.toContainEqual(expect.objectContaining({ type: 'permission_mode_changed' }));
  const changedPages = peer.calls.filter(c => c.method === 'session/events').length;
  expect(changedPages).toBeGreaterThan(initialPages);
  expect(peer.calls.filter(c => c.method === 'commands/execute')).toMatchObject([{ args: { line: '/permission danger-full-access' } }]);
  await execute('yolo');
  expect(peer.calls.filter(c => c.method === 'session/events')).toHaveLength(changedPages);
  // Native policy changes invalidate the cached proof even within this binding.
  permission = 'workspace-write';
  event('sandbox/mode', { mode: permission }); event('approval/policy', { policy: 'ask' });
  const policySeq = seq;
  // A later automatic turn on the same stream proves the policy events were applied before the next admission.
  begin(); answer('policy observed');
  await until(() => sessionEvents.some(e => e.type === 'background_turn_completed'));
  await execute('yolo');
  expect(peer.calls.filter(c => c.method === 'commands/execute')).toHaveLength(2);
  expect(peer.calls.filter(c => c.method === 'session/events').some(c => nativeRequest(c.args).throughSeq! >= policySeq)).toBe(true);
});

const nativeError = (code: string, message: string): Error => Object.assign(new Error(message), { code });
/** Native sends that would start model work: requested prompts and compaction commands. */
const nativeSends = (): number => peer.calls.filter(c => c.method === 'session/prompt' || (c.method === 'commands/execute' && c.args.line === '/compact')).length;

interface AdmissionCase {
  readonly name: string;
  readonly resume?: NonNullable<ProviderSessionConfig['resumeSeed']>;
  /** Native overrides; each receives the ordinary fixture handler. */
  readonly native?: Record<string, (args: Record<string, unknown>, ordinary: () => unknown) => unknown>;
  /** Runs on the created session before the rejected request. */
  readonly prepare?: () => Promise<void>;
  readonly input: (input: ProviderExecutionRequest) => ProviderExecutionRequest;
  readonly error: Record<string, unknown>;
  /** Native sends made by the rejected request itself. */
  readonly sends: number;
  readonly status: 'idle' | 'invalidated';
}
const withConfiguration = (configuration: Partial<ProviderExecutionRequest['configuration']>) => (input: ProviderExecutionRequest): ProviderExecutionRequest =>
  ({ ...input, configuration: { ...input.configuration, ...configuration } });
const resumedProjection = (values: Record<string, unknown>) => (_args: Record<string, unknown>, ordinary: () => unknown) =>
  Promise.resolve(ordinary()).then(value => {
    const projection = value as import('@/providers/deepseek/history/DeepSeekJournal').DeepSeekProjection;
    return { ...projection, values: { ...projection.values, ...values } };
  });

it.each<AdmissionCase>([
  { name: 'an unsupported permission mode', input: withConfiguration({ permissionMode: 'plan' }),
    error: { category: 'configuration', message: expect.stringContaining('Unsupported DeepSeek permission mode') }, sends: 0, status: 'idle' },
  { name: 'reasoning without a model', input: withConfiguration({ reasoning: 'high' }),
    error: { category: 'configuration', message: expect.stringContaining('Select a DeepSeek model') }, sends: 0, status: 'idle' },
  { name: 'a model selection native did not honor', input: withConfiguration({ model: 'deepseek:native/model', reasoning: 'high' }),
    native: { 'session/selectModel': () => ({ selected: { provider: 'native', model: 'fallback', reasoningEffort: 'high' } }) },
    error: { category: 'configuration', message: expect.stringContaining('could not honor') }, sends: 0, status: 'idle' },
  { name: 'a tool policy change within the session', prepare: () => completeRequest(), input: input => ({ ...input, toolPolicy: { kind: 'read-only' } }),
    error: { category: 'configuration', message: expect.stringContaining('cannot change within a session') }, sends: 0, status: 'idle' },
  { name: 'compaction while a background turn runs', input: input => ({ ...input, input: [{ type: 'text', text: '/compact' }] }),
    prepare: async () => {
      await completeRequest();
      begin(); event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'automatic work' }] } });
      await until(() => sessionEvents.some(e => e.type === 'background_turn_started'));
    },
    error: { category: 'configuration', message: expect.stringContaining('Use Stop before compacting') }, sends: 0, status: 'idle' },
  { name: 'a compaction native reports as failed', input: input => ({ ...input, input: [{ type: 'text', text: '/compact' }] }),
    native: { 'commands/execute': (args, ordinary) => args.line === '/compact' ? { result: { kind: 'error', text: 'Nothing to compact.' } } : ordinary() },
    error: { category: 'provider', message: 'Nothing to compact.' }, sends: 1, status: 'idle' },
  { name: 'a resume from a different native store', resume: { providerSessionId: 'root', providerState: savedState({ home: '/elsewhere/.deepseek' }) }, input: input => input,
    error: { category: 'configuration', message: expect.stringContaining('different store') }, sends: 0, status: 'idle' },
  { name: 'a resumed session without a native preset', resume: { providerSessionId: 'root', providerState: savedState() }, input: input => input,
    native: { 'session/projections': resumedProjection({ agentPreset: undefined }) },
    error: { category: 'configuration', message: expect.stringContaining('preset is missing') }, sends: 0, status: 'invalidated' },
  { name: 'a native preset that differs from the saved binding', resume: { providerSessionId: 'root', providerState: savedState({ preset: 'claudian-code' }) }, input: input => input,
    error: { category: 'configuration', message: expect.stringContaining('differs from the saved conversation binding') }, sends: 0, status: 'invalidated' },
  { name: 'a native tool policy that differs from the request', resume: { providerSessionId: 'root', providerState: savedState({ preset: 'claudian-passive' }) }, input: input => input,
    native: { 'session/projections': resumedProjection({ agentPreset: 'claudian-passive' }) },
    error: { category: 'configuration', message: expect.stringContaining('tool policy differs') }, sends: 0, status: 'invalidated' },
  { name: 'a resumed native session that no longer exists', resume: { providerSessionId: 'root', providerState: savedState() }, input: input => input,
    native: { 'session/projections': () => null },
    error: { category: 'provider-session-missing' }, sends: 0, status: 'invalidated' },
  { name: 'a resumed native session removed before activation', resume: { providerSessionId: 'root', providerState: savedState() }, input: input => input,
    native: { 'commands/list': () => { throw nativeError('session/not-found', 'session "root" not found'); } },
    error: { category: 'provider-session-missing' }, sends: 0, status: 'invalidated' },
  { name: 'a resumed native session from another directory', resume: { providerSessionId: 'root', providerState: savedState() }, input: input => input,
    native: { 'session/list': (_args, ordinary) => ({ items: (ordinary() as { items: Array<Record<string, unknown>> }).items.map((row) => ({ ...row, cwd: '/copied-from' })) }) },
    error: { category: 'configuration', message: expect.stringContaining('another directory (/copied-from)') }, sends: 0, status: 'idle' },
  { name: 'a prompt native did not acknowledge', input: input => input, native: { 'session/prompt': () => ({ accepted: false }) },
    error: { category: 'transport', message: expect.stringContaining('did not acknowledge') }, sends: 1, status: 'invalidated' },
])('rejects $name with its recoverable error and no unintended native send', async ({ resume, native = {}, prepare, input, error, sends, status }) => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    const override = native[method];
    if (override) return override(args, () => ordinary(method, args));
    // A request that slips past its guard completes normally, so the fault surfaces as a wrong result rather than a hang.
    if (method === 'session/prompt') { begin(nativeRequest(args).requestId!); answer('sent'); return { accepted: true }; }
    return ordinary(method, args);
  };
  create(resume ?? false);
  await prepare?.();
  const before = nativeSends();
  const events: ProviderExecutionEvent[] = [];
  await collect(session.execute(input(request())).events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', recoverable: true, ...error });
  expect(nativeSends() - before).toBe(sends);
  await until(() => session.getSnapshot().status === status);
  // A failed resume never drops the conversation's native binding.
  expect(resume && session.getSnapshot().providerSessionId).toBe(resume?.providerSessionId);
});

it('refuses a second requested execution while the first is admitting', async () => {
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/prompt') { begin(nativeRequest(args).requestId!); answer('first only'); return { accepted: true }; }
    return ordinary(method, args);
  };
  create();
  const first = session.execute(request('first')); const events: ProviderExecutionEvent[] = [];
  expect(() => session.execute(request('second'))).toThrow('DeepSeek already has a requested execution.');
  await collect(first.events, events);
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/prompt').map(c => nativeRequest(c.args).requestId!)).toEqual([first.executionId]);
});

it('rejects a send while background Stop is running and admits after Stop settles', async () => {
  let jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  let release!: () => void;
  const killing = new Promise<void>(resolve => { release = resolve; });
  const ordinary = peer.onCall;
  peer.onCall = async (method, args) => {
    if (method === 'job/kill') {
      await killing;
      jobs = [{ id: 'job', owner: 'root', status: 'killed' }];
      peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
      return { status: 'requested' };
    }
    if (method === 'session/prompt') {
      begin(nativeRequest(args).requestId!); answer('sent');
      // Native streams are ordered independently of RPC replies: the turn can end before its prompt is acknowledged.
      if (nativeRequest(args).requestId! === first?.executionId) await acknowledged;
      return { accepted: true };
    }
    return ordinary(method, args);
  };
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
  create();
  const first = session.execute(request('first'));
  // Stop pressed once the turn has ended but before its prompt is acknowledged still stops the job it started.
  for await (const e of first.events) if (e.type === 'turn_completed') session.cancel();
  acknowledge();
  await until(() => peer.calls.some(c => c.method === 'job/kill'));
  await until(() => session.getSnapshot().status !== 'executing');
  expect(session.getSnapshot().status).toBe('cancelling');
  const events: ProviderExecutionEvent[] = [];
  const blockedDuringStop = session.blocksSessionMessage?.('normal');
  await collect(session.execute(request('during stop')).events, events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration', recoverable: true, message: expect.stringContaining('Wait for Stop to finish') });
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
  expect(session.getSnapshot().status).toBe('cancelling');
  release();
  await until(() => !session.hasBackgroundWork?.());
  expect(blockedDuringStop).toBe(true);
  expect(session.blocksSessionMessage?.('normal')).toBe(false);
  await completeRequest('after stop');
  expect(peer.calls.filter(c => c.method === 'session/prompt')).toHaveLength(2);
});

it.each([
  ['persistent', true], ['ephemeral', true], ['ephemeral', false],
] as const)('forks a saved checkpoint on first send as a %s session (plugin ready %s) and binds the fork without resuming its source', async (lifecycleKind, ready) => {
  if (!ready) { await deepseek.dispose(); ({ deepseek, lifecycle } = peer.host({ ephemeralReady: false })); }
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'session/fork') return { sessionId: 'fork' };
    if (method === 'models/catalog') return { groups: [{ id: 'native', models: [{ id: 'model' }] }] };
    if (method === 'session/selectModel') return { selected: { provider: 'native', model: 'model' } };
    if (method === 'session/projections') return resumedProjection({ agentPreset: 'claudian-code' })(args, () => ordinary(method, args));
    if (method === 'session/list') return { items: [{ sessionId: 'root', agentAvailable: true, running: false }, { sessionId: 'fork', agentAvailable: true, running: false }] };
    return ordinary(method, args);
  };
  create({ providerState: savedState({ preset: 'claudian-code', pendingFork: { sessionId: 'root', atSeq: 2 } }) }, lifecycleKind);
  followed = 'fork';
  const input = request();
  const run = session.execute({ ...input, configuration: { ...input.configuration, model: 'deepseek:native/model' } }); const events: ProviderExecutionEvent[] = []; const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt'));
  begin(run.executionId); answer('forked answer'); await done;
  expect(events.at(-1)?.type).toBe('turn_completed');
  expect(peer.calls.filter(c => c.method === 'session/fork')).toEqual([{ method: 'session/fork', args: { request: { sessionId: 'root', atSeq: 2 } } }]);
  // A side chat's fork holds the ephemeral token for exactly its own native fork call; a durable fork never does.
  // Without the plugin a side chat falls back to an ordinary stored fork instead of failing.
  expect(lifecycle.ephemeralForks).toEqual(lifecycleKind === 'ephemeral' && ready ? [{ parent: 'root', atSeq: 2, forksAtOffer: 0, forksAtWithdraw: 1 }] : []);
  expect(peer.calls.some(c => c.method === 'session/create')).toBe(false);
  // A fork is an independent native root; unarchiving its source would change another conversation.
  expect(peer.calls.some(c => c.method === 'workspace/unarchiveSession')).toBe(false);
  expect(nativeRequest(peer.calls.find(c => c.method === 'session/prompt')?.args).sessionId).toBe('fork');
  // A native fork starts on native's default model; its first prompt already runs on the conversation's model.
  const selection = peer.calls.findIndex(c => c.method === 'session/selectModel');
  expect(nativeRequest(peer.calls[selection]?.args)).toMatchObject({ sessionId: 'fork', provider: 'native', model: 'model' });
  expect(selection).toBeLessThan(peer.calls.findIndex(c => c.method === 'session/prompt'));
  const snapshot = session.getSnapshot();
  expect(snapshot).toMatchObject({ providerSessionId: 'fork', providerState: { preset: 'claudian-code' } });
  expect(snapshot.providerState).not.toHaveProperty('pendingFork');
});

it.each(['continuable', 'one-shot'] as const)('stops a running %s child through the native owner of its lifetime', async mode => {
  let childFollow: ((value: unknown) => void) | undefined;
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  const endChild = (): void => childFollow!({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'cancelled' } } } });
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'subagents/interruptByUser') { endChild(); return {}; }
    // Cancelling the parent turn also ends the one-shot children it is waiting on.
    if (method === 'session/cancel') endChild();
    return ordinary(method, args);
  };
  create(); await completeRequest();
  // A one-shot child runs inside its parent's turn; a continuable child outlives it.
  if (mode === 'one-shot') {
    begin(); event('assistant/message', { turn: nativeTurn, step: 0, message: { content: [{ type: 'text', text: 'delegating' }] } });
    await until(() => sessionEvents.some(e => e.type === 'background_turn_started'));
  }
  announceChild(mode, true);
  await until(() => !!childFollow);
  childFollow!({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
  if (mode === 'continuable') await stopWithoutChildNotice('cancel');
  else session.cancel();
  await until(() => !session.hasBackgroundWork?.());
  expect(peer.calls.filter(c => c.method === 'subagents/interruptByUser')).toEqual(mode === 'continuable'
    ? [{ method: 'subagents/interruptByUser', args: { childSessionId: 'child' } }] : []);
  expect(peer.calls.filter(c => c.method === 'session/cancel')).toHaveLength(mode === 'one-shot' ? 1 : 0);
  expect(session.getSnapshot().status).toBe('idle');
});

/**
 * Observes the shared Host client's steps. `answered` resolves once the client received native's answer to its
 * `count`th `method` call; `reanchored` once it applied the first jobs frame of a `job/list` subscription for
 * `sessionId` opened after `mark()`, which the observer re-opens when that session's turn ends and needs before Stop can
 * see no work. Each then yields a macrotask, giving a Stop that wrongly finished there a real chance to settle.
 */
async function clientSteps() {
  const lease = await deepseek.attach();
  onTestFinished(() => lease.release());
  const calls = vi.spyOn(lease.client, 'call');
  onTestFinished(() => calls.mockRestore());
  const subscribe = lease.client.subscribe.bind(lease.client);
  const jobs: Array<{ sessionId: string; applied: boolean }> = [];
  const applied = new EventTarget();
  const subscriptions = vi.spyOn(lease.client, 'subscribe').mockImplementation((endpoint, args, value, error) => {
    if (endpoint !== 'job/list') return subscribe(endpoint, args, value, error);
    const entry = { sessionId: nativeRequest(args).sessionId!, applied: false };
    jobs.push(entry);
    return subscribe(endpoint, args, frame => { value(frame); entry.applied = true; applied.dispatchEvent(new Event('applied')); }, error);
  });
  onTestFinished(() => subscriptions.mockRestore());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    mark: () => jobs.length,
    async answered(method: string, count = 1): Promise<void> {
      await peer.waitForCall(method, count);
      const index = calls.mock.calls.flatMap(([name], i) => name === method ? [i] : [])[count - 1];
      await calls.mock.results[index].value;
      await settle();
    },
    async reanchored(sessionId: string, mark: number): Promise<void> {
      const done = () => jobs.slice(mark).some(entry => entry.sessionId === sessionId && entry.applied);
      if (!done()) await observed(listener => { applied.addEventListener('applied', listener); return () => applied.removeEventListener('applied', listener); }, done);
      await settle();
    },
  };
}

it.each([false, true])('stops the turn an interrupted child\'s notice starts in its parent after the child ends (child message queued: %s)', async messageQueued => {
  let childFollow: ((value: unknown) => void) | undefined;
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  const ordinary = peer.onCall;
  peer.onCall = (method, args) => {
    if (method === 'subagents/interruptByUser') {
      childFollow!({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'aborted', reason: { kind: 'user' } } } } });
      return {};
    }
    return ordinary(method, args);
  };
  create(); await completeRequest();
  announceChild('continuable', true);
  await until(() => !!childFollow);
  childFollow!({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
  const client = await clientSteps();
  const mark = client.mark();

  // Hold the notice deadline while the real client processes the parent's wake.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  session.cancel();
  await client.answered('subagents/interruptByUser');
  await client.reanchored('child', mark);
  if (messageQueued) {
    // A message the child sent its parent while Stop waits names the same sender as its notice.
    inbox = [{ id: 'message', content: [{ type: 'text', text: 'Progress so far.' }], source: { kind: 'agent-message', senderSessionId: 'child' } }];
    peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
    await client.answered('session/updateQueue');
  }
  // The child has ended, but Stop still waits for the notice native queues for its parent (dsh 0.13: ~17 ms later).
  expect(session.getSnapshot().status).toBe('cancelling');
  inbox = [{ id: 'notice', content: [{ type: 'text', text: 'Background subagent agent-1 was stopped before it finished.' }],
    source: { kind: 'subagent-settled', senderSessionId: 'child' } }];
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
  event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: inbox });
  inbox = [];
  begin(undefined, 'subagent-settled');
  peer.send('session/control', { type: 'projection', sessionId: 'root', seq: ++seq, changes: [{ key: 'inbox', val: { 'next-turn': inbox } }] });
  await observed(listener => session.onEvent(listener), () => session.getSnapshot().status === 'idle' && !session.hasBackgroundWork?.());

  // The parent's turn started after Stop interrupted the child; Stop cancels it rather than letting it run tools.
  expect(peer.calls.filter(c => c.method === 'session/cancel')).toHaveLength(1);
});

it('waits for the interrupted child\'s own notice when another wake starts its parent first', async () => {
  let childFollow: ((value: unknown) => void) | undefined;
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address!.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  const ordinary = peer.onCall;
  let cancels = 0;
  peer.onCall = (method, args) => {
    if (method === 'subagents/interruptByUser') {
      childFollow!({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'aborted', reason: { kind: 'user' } } } } });
      // A shell's completion wakes the parent before the child's notice does.
      begin(undefined, 'tool-jobs');
      return {};
    }
    if (method === 'session/cancel') cancels++;
    return ordinary(method, args);
  };
  create(); await completeRequest();
  announceChild('continuable', true);
  await until(() => !!childFollow);
  childFollow!({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
  const client = await clientSteps();
  const mark = client.mark();

  // Hold the notice deadline while the real client processes the parent's wake.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  session.cancel();
  await client.answered('session/cancel');
  await client.reanchored('root', mark);
  // Stop cancelled the wake but still waits for the child's own notice (dsh 0.13: ~17 ms after its end).
  expect(session.getSnapshot().status).toBe('cancelling');
  event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'notice', role: 'user',
    content: [{ type: 'text', text: 'Background subagent agent-1 was stopped before it finished.' }],
    source: { kind: 'subagent-settled', senderSessionId: 'child' } }] });
  begin(undefined, 'subagent-settled');
  await client.answered('session/cancel', 2);
  await observed(listener => session.onEvent(listener), () => session.getSnapshot().status === 'idle' && !session.hasBackgroundWork?.());

  // Stop cancels both the independent wake and the turn the child's notice starts.
  expect(cancels).toBe(2);
});

it('fails the session recoverably when background Stop does not settle before its deadline', async () => {
  let jobs = [{ id: 'job', owner: 'root', status: 'running' }];
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
  const ordinary = peer.onCall;
  // Native accepts the kill but the job never reports an ending.
  peer.onCall = (method, args) => method === 'job/kill' ? { status: 'requested' } : ordinary(method, args);
  create(); await completeRequest();
  expect(session.hasBackgroundWork?.()).toBe(true);
  const lease = await deepseek.attach();
  onTestFinished(() => lease.release());
  const calls = vi.spyOn(lease.client, 'call');
  onTestFinished(() => calls.mockRestore());
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  try {
    session.cancel();
    await peer.waitForCall('job/kill');
    const kill = calls.mock.calls.findIndex(([method]) => method === 'job/kill');
    await calls.mock.results[kill].value;
    await vi.advanceTimersByTimeAsync(9_000);
    expect(session.getSnapshot().status).toBe('cancelling');
    await vi.advanceTimersByTimeAsync(1_001);
    await observed(listener => session.onEvent(listener), () => session.getSnapshot().status === 'invalidated');
    expect(session.getSnapshot().status).toBe('invalidated');
    expect(sessionEvents.filter(e => e.type === 'session_error')).toMatchObject([{ category: 'transport', recoverable: true, message: expect.stringContaining('did not settle') }]);
    // The job ends natively; the failed binding's own stop then settles and releases the Host.
    jobs = [{ id: 'job', owner: 'root', status: 'killed' }];
    peer.send('job/list', { type: 'rows', jobs }, jobsOf('root'));
    await observed(listener => session.onEvent(listener), () => !session.hasBackgroundWork?.());
    expect(session.hasBackgroundWork?.()).toBe(false);
  } finally { vi.useRealTimers(); }
  expect(peer.calls.filter(c => c.method === 'job/kill').length).toBeGreaterThanOrEqual(1);
  expect(lifecycle.disposed).toBe(0);
});

/** Replaces the shared Host with one whose generation resolved a WSL execution context for `C:\Vault`. */
async function useWSLHost(targetHome = '/home/alice/.dsh') {
  await deepseek.dispose();
  const target = { method: 'wsl' as const, distroName: 'Ubuntu', platformFamily: 'unix' as const, platformOs: 'linux' as const };
  const pathMapper = createExecutionPathMapper(target);
  const home = pathMapper.toHostPath(targetHome)!;
  ({ deepseek, lifecycle } = peer.host({ execution: { target, pathMapper, targetCwd: '/mnt/c/Vault', targetHome, home, forwardEnvironment: [] } }));
  return { pathMapper };
}

it('creates and resumes against the Linux cwd while keeping Linux store comparisons case-sensitive', async () => {
  const { pathMapper } = await useWSLHost();
  const nativeCall = peer.onCall;
  peer.onCall = (method, args) => method === 'session/list'
    ? { items: [{ sessionId: 'root', agentAvailable: true, running: false, cwd: '/mnt/c/Vault' }] }
    : nativeCall(method, args);
  create();
  await completeRequest();
  expect(nativeRequest(peer.calls.find(call => call.method === 'session/create')!.args).cwd).toBe('/mnt/c/Vault');
  const saved = session.getSnapshot().providerState;
  await session.dispose();
  create({ providerSessionId: 'root', providerState: saved });
  await completeRequest('resume');
  expect(peer.calls.filter(call => call.method === 'session/create')).toHaveLength(1);
  expect(lifecycle.starts).toBe(1);
  await session.dispose();
  create({ providerSessionId: 'root', providerState: { ...saved, home: pathMapper.toHostPath('/home/Alice/.dsh')! } });
  const failure: ProviderExecutionEvent[] = [];
  await collect(session.execute(request()).events, failure);
  expect(failure).toContainEqual(expect.objectContaining({ type: 'execution_error', message: expect.stringMatching(/different store/) }));
});

it('refuses a case-variant drive-mounted Linux store on Windows, where native stores would compare case-insensitively', async () => {
  await useWSLHost('/mnt/c/DeepSeek');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    create({ providerSessionId: 'root', providerState: savedState({ home: 'C:\\deepseek' }) });
    const failure: ProviderExecutionEvent[] = [];
    await collect(session.execute(request()).events, failure);
    expect(failure).toContainEqual(expect.objectContaining({ type: 'execution_error', message: expect.stringMatching(/different store/) }));
    expect(peer.calls.some(call => call.method === 'session/prompt')).toBe(false);
  } finally { Object.defineProperty(process, 'platform', platform); }
});

it('projects live Linux tool paths and subagent tool paths to host paths before chat consumers see them', async () => {
  await useWSLHost();
  let childFollow: ((value: unknown) => void) | undefined;
  const ordinaryOpen = peer.onOpen;
  peer.onOpen = (endpoint, args, send) => {
    if (endpoint === 'session/follow' && nativeRequest(args).address?.childSessionId === 'child') { childFollow = send; return; }
    ordinaryOpen(endpoint, args, send);
  };
  create();
  await completeRequest();
  const run = session.execute(request('edit')); const events: ProviderExecutionEvent[] = [];
  const done = collect(run.events, events);
  await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId === run.executionId));
  begin(run.executionId);
  event('tool/call', { callId: 'edit', name: 'edit', arguments: { path: 'notes/a.md' } });
  event('tool/call', { callId: 'spawn', name: 'subagent', arguments: { description: 'Review', prompt: 'check notes' } });
  event('tool/result', { message: { toolCallId: 'spawn', content: [{ type: 'text', text: 'started subagent child' }] } });
  answer('edited'); await done;
  expect(events.find(e => e.type === 'tool_started')).toMatchObject({ input: { file_path: 'C:\\Vault\\notes\\a.md' } });
  announceChild('continuable', true);
  await until(() => !!childFollow);
  childFollow!({ type: 'snapshot', cursor: 0, records: [
    { type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } },
    { type: 'event', event: { type: 'tool/call', seq: 1, time, data: { callId: 'read', name: 'read', arguments: { path: '/home/alice/notes.md' } } } },
  ] });
  await until(() => sessionEvents.some(e => e.type === 'subagent_updated' && e.subagent.toolCalls.length > 0));
  const updates = sessionEvents.flatMap(e => e.type === 'subagent_updated' ? e.subagent.toolCalls : []);
  expect(updates.at(-1)).toMatchObject({ input: { file_path: '\\\\wsl$\\Ubuntu\\home\\alice\\notes.md' } });
});

describe('background tasks', () => {
  function serveJobs(): { set(jobs: unknown[]): void } {
    let jobs: unknown[] = [];
    const ordinaryOpen = peer.onOpen;
    peer.onOpen = (endpoint, args, send) => endpoint === 'job/list' ? send({ type: 'rows', jobs }) : ordinaryOpen(endpoint, args, send);
    return { set(next) { jobs = next; peer.send('job/list', { type: 'rows', jobs }, jobsOf('root')); } };
  }
  const shellJob = { id: 'bash-1', owner: 'root', kind: 'bash', label: 'sleep 6; echo bg-done', status: 'running', startedAt: time };

  it.each([
    ['direct', { callId: 'bg', rootCallId: 'bg' }],
    ['code-mode', { callId: 'bg:ptc:1', rootCallId: 'bg' }],
  ] as const)('lists a %s background job once its launching call returns, and stops it', async (_label, toolCall) => {
    const jobs = serveJobs();
    const ordinaryCall = peer.onCall;
    peer.onCall = (method, args) => {
      if (method === 'job/kill') { jobs.set([{ ...shellJob, status: 'killed' }]); return { status: 'requested' }; }
      return ordinaryCall(method, args);
    };
    create(); const run = session.execute(request()); const events: ProviderExecutionEvent[] = [];
    const done = collect(run.events, events);
    await until(() => peer.calls.some(c => c.method === 'session/prompt'));
    begin(run.executionId);
    const sub = toolCall.callId !== 'bg';
    event('tool/call', { turn: nativeTurn, step: 1, callId: 'bg', name: sub ? 'run_code' : 'bash', arguments: '{}' });
    if (sub) event('tool/ptc-dispatch-start', { rootCallId: 'bg', parentCallId: 'bg', subCallId: toolCall.callId, name: 'bash' });
    event('job/registered', { jobId: 'bash-1', owner: 'root', kind: 'bash', label: shellJob.label, startedAt: time, toolCall });
    jobs.set([shellJob]);
    await until(() => session.hasBackgroundWork?.() === true);
    // The launching call still waits on it: this turn's work, not a background task.
    expect(session.getBackgroundTasks?.()).toEqual([]);
    if (sub) event('tool/ptc-dispatch', { rootCallId: 'bg', parentCallId: 'bg', subCallId: toolCall.callId, name: 'bash', content: [] });
    event('tool/result', { message: { toolCallId: 'bg', content: [{ type: 'text', text: 'started' }] } });
    answer('job started'); await done;
    await until(() => (session.getBackgroundTasks?.().length ?? 0) > 0);
    expect(session.getBackgroundTasks?.()).toEqual([{ id: 'bash-1', kind: 'shell', description: 'sleep 6; echo bg-done', since: time }]);
    expect(sessionEvents.some(e => e.type === 'background_tasks_changed')).toBe(true);
    await session.stopBackgroundTask?.('bash-1');
    expect(peer.calls.filter(c => c.method === 'job/kill')).toEqual([{ method: 'job/kill', args: { request: { sessionId: 'root', jobId: 'bash-1' } } }]);
    await until(() => session.getBackgroundTasks?.().length === 0);
  });

  it.each([false, true])('lists a running continuable child on its spawn card and stops only that child (result before catalog: %s)', async resultFirst => {
    let childFollow: ((value: unknown) => void) | undefined;
    const ordinaryOpen = peer.onOpen;
    peer.onOpen = (endpoint, args, send) => {
      if (endpoint === 'session/follow' && nativeRequest(args).address?.childSessionId === 'child') { childFollow = send; return; }
      ordinaryOpen(endpoint, args, send);
    };
    const ordinaryCall = peer.onCall;
    peer.onCall = (method, args) => {
      if (method === 'subagents/interruptByUser') {
        childFollow!({ type: 'event', event: { type: 'turn/end', seq: 1, time, data: { turn: 0, reason: { kind: 'aborted', reason: { kind: 'user' } } } } });
        return {};
      }
      return ordinaryCall(method, args);
    };
    create();
    const run = session.execute(request('delegate')); const events: ProviderExecutionEvent[] = [];
    const done = collect(run.events, events);
    await until(() => peer.calls.some(c => c.method === 'session/prompt' && nativeRequest(c.args).requestId === run.executionId));
    begin(run.executionId);
    // Two spawns share a description, so only the result's name (sub2.jsonl: `agent-1`) tells them apart.
    for (const id of ['spawn', 'other']) event('tool/call', { callId: id, name: 'subagent', arguments: { description: 'child task', prompt: 'review', mode: 'continuable' } });
    const catalog = (): void => event('subagent/catalog', { version: 3, childId: 'child', childCreatedAt: time, mode: 'continuable', label: 'child task', name: 'agent-1' });
    if (!resultFirst) catalog();
    event('tool/result', { message: { toolCallId: 'spawn', content: [{ type: 'text', text: 'started subagent agent-1' }] } });
    if (resultFirst) catalog();
    event('tool/result', { message: { toolCallId: 'other', content: [{ type: 'text', text: 'started subagent agent-2' }] } });
    answer('delegated'); await done;
    announceChild('continuable', true);
    await until(() => !!childFollow);
    childFollow!({ type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time, data: { turn: 0 } } }] });
    await until(() => (session.getBackgroundTasks?.().length ?? 0) > 0);
    expect(session.getBackgroundTasks?.()).toEqual([expect.objectContaining({ id: 'child', kind: 'agent', agentId: 'child', description: 'child task', toolCallId: 'spawn' })]);
    // A continuable child's timer counts its current round, which native can report after the row appears.
    peer.send('session/control', { type: 'projection', sessionId: 'child', changes: [{ key: 'subagentTiming', val: { settledMs: 0, active: { since: time + 60_000, through: time + 60_000 } } }] });
    await until(() => session.getBackgroundTasks?.()[0]?.since === time + 60_000);
    await session.stopBackgroundTask?.('child');
    expect(peer.calls.filter(c => c.method === 'subagents/interruptByUser')).toEqual([{ method: 'subagents/interruptByUser', args: { childSessionId: 'child' } }]);
    expect(peer.calls.filter(c => c.method === 'session/cancel')).toHaveLength(0);
    await until(() => session.getBackgroundTasks?.().length === 0);
  });
});
