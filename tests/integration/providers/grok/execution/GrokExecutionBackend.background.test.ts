import { appendFile } from 'node:fs/promises';
import * as path from 'node:path';

import backgroundWork from '@test/fixtures/providers/grok/runtime/background-work.json';
import unifiedBackgroundWork from '@test/fixtures/providers/grok/runtime/background-work-unified.json';
import subagentActivity from '@test/fixtures/providers/grok/runtime/subagent-activity-unified.json';
import { collect } from '@test/helpers/async';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { GrokNativeProcess } from '@test/helpers/providers/grok/GrokNativeProcess';
import { legacyGrokCLIBuild } from '@test/helpers/providers/grok/GrokVersionRunner';
import { writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import spawn from 'cross-spawn';

import type { ProviderExecutionEvent, ProviderExecutionRequest, ProviderExecutionSession,
  ProviderInteractionPort, ProviderSessionConfig, ProviderSessionEvent } from '@/core/execution';
import { isSteerableExecutionSession } from '@/core/execution';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { SubagentInfo } from '@/core/types';
import type { ACPSessionNotification } from '@/providers/acp';
import { GrokExecutionBackend } from '@/providers/grok/execution/GrokExecutionBackend';
import { readGrokHistoryRevision, resolveGrokReplayPromptIndex } from '@/providers/grok/history/GrokHistoryStore';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

const sessions: ProviderExecutionSession[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  vi.mocked(spawn).mockReset();
  vi.clearAllMocks();
});

async function createSession(native: GrokNativeProcess, config: Partial<ProviderSessionConfig> = {}): Promise<ProviderExecutionSession> {
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'grok' },
    settings: { model: 'grok/grok-4', providerConfigs: { grok: { enabled: true, visibleModels: ['grok-4'] } } },
  });
  writeGrokCatalog(host.settings, { defaultModelId: 'grok-4', fingerprint: 'fixture', refreshedAt: 1,
    models: [{ rawId: 'grok-4', displayName: 'grok-4', supportsReasoning: true, reasoningEfforts: [] }] });
  vi.mocked(spawn).mockImplementation(() => native.child);
  const session = new GrokExecutionBackend((host as ProviderHost).getRuntimeHost('grok'), { cliBuild: legacyGrokCLIBuild() }).createSession({
    interactionPort,
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    resumeSeed: { providerSessionId: 'session-existing', providerState: { sessionDirectory: '/tmp/grok-session' } },
    workingDirectory: path.resolve('/tmp/vault'),
    ...config,
  });
  sessions.push(session);
  return session;
}

const interactionPort: ProviderInteractionPort = {
  askUserQuestion: vi.fn(),
  dismissInteraction: vi.fn(),
  requestApproval: vi.fn(),
};

function request(text = 'Start the work', permissionMode = 'normal'): ProviderExecutionRequest {
  return {
    configuration: { permissionMode, model: 'grok/grok-4', reasoning: 'high',
      systemInstructions: { kind: 'main-agent', instructions: 'Be exact.' } },
    input: [{ text, type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  };
}

type Frame = { method: string; params: unknown };

/** The id Grok gave the captured launch prompt; the replay swaps in the id Claudian sent. */
const CAPTURED_PROMPT_ID = '114a5e86-bd68-42d3-a6f6-a60d059b5143';

/** Replays captured frames under the session the test resumes. */
function replay(native: GrokNativeProcess, frames: readonly Frame[], promptId = CAPTURED_PROMPT_ID): void {
  for (const frame of frames) {
    native.notify(frame.method, JSON.parse(JSON.stringify(frame.params)
      .replaceAll('session-fixture', 'session-existing').replaceAll(CAPTURED_PROMPT_ID, promptId)));
  }
}

/** The prompt id Claudian sent with its latest prompt; Grok adopts it for that prompt's updates. */
function sentPromptId(native: GrokNativeProcess): string {
  const meta = native.promptRequests.at(-1)?._meta as { promptId?: unknown } | undefined;
  return typeof meta?.promptId === 'string' ? meta.promptId : CAPTURED_PROMPT_ID;
}

/** A turn that leaves a background shell, a monitor and a subagent running, as captured from Grok. */
async function launchBackgroundWork(native: GrokNativeProcess, session: ProviderExecutionSession, permissionMode?: string): Promise<void> {
  native.promptImplementation = async () => {
    replay(native, backgroundWork.launch, sentPromptId(native));
    return { stopReason: 'end_turn' };
  };
  const events = await collect(session.execute(request(undefined, permissionMode)).events);
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
}

/** Background-scoped events the session publishes. `reached` resolves once `count` events of `type` arrived. */
function backgroundEvents(session: ProviderExecutionSession) {
  const events: ProviderSessionEvent[] = [];
  const waiters: Array<{ count: number; resolve: () => void; type: ProviderSessionEvent['type'] }> = [];
  const countOf = (type: ProviderSessionEvent['type']) => events.filter(event => event.type === type).length;
  session.onEvent(event => {
    if (event.scope.kind !== 'background') return;
    events.push(event);
    for (const waiter of waiters.filter(entry => countOf(entry.type) >= entry.count)) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  });
  const reached = (type: ProviderSessionEvent['type'], count = 1) => (countOf(type) >= count
    ? Promise.resolve()
    : new Promise<void>(resolve => { waiters.push({ count, resolve, type }); }));
  return { completed: reached('background_turn_completed'), countOf, events, reached };
}

function textOf(events: readonly (ProviderExecutionEvent | ProviderSessionEvent)[]): string {
  return events.flatMap(event => event.type === 'text_delta' ? [event.text] : []).join('');
}

const completions = backgroundWork.afterTurn.filter(frame => frame.params.update.sessionUpdate !== 'turn_completed'
  && !isWakeOutput(frame));
const wakeTurn = backgroundWork.afterTurn.filter(frame => isWakeOutput(frame) || frame.params.update.sessionUpdate === 'turn_completed');

/** Output of Grok's own turn after the completions, which carries its token metadata. */
function isWakeOutput(frame: { method: string; params: { _meta?: Record<string, unknown> } }): boolean {
  return frame.method === 'session/update' && typeof frame.params._meta?.totalTokens === 'number';
}

it('holds idle release while work a turn left running is alive', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  // Idle release ends Grok's process, and its shells, monitors and subagents with it.
  expect(session.blocksIdleRelease?.()).toBe(true);
  const background = backgroundEvents(session);

  replay(native, completions);
  replay(native, wakeTurn);
  await background.completed;
  expect(session.blocksIdleRelease?.()).toBe(false);
});

it('renders the turn Grok starts on its own once background work completes', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);

  // Late output on the launch turn's cards carries no prompt id and opens no turn.
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 3));
  await background.reached('tool_started');
  expect(session.getSnapshot().status).toBe('executing');
  expect(session.blocksIdleRelease?.()).toBe(true);
  replay(native, wakeTurn.slice(3));
  await background.completed;

  const types = background.events.map(event => event.type);
  expect(types.filter(type => type === 'background_turn_started')).toHaveLength(1);
  expect(types[0]).toBe('background_turn_started');
  expect(textOf(background.events)).toContain('Probe test finished.');
  expect(background.events.at(-1)).toMatchObject({ providerSessionId: 'session-existing', reason: 'completed' });
  expect(session.getSnapshot().status).toBe('idle');
  expect(session.blocksIdleRelease?.()).toBe(false);
});

it('keeps the turn Grok is replying in out of a prompt it queues behind that turn', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);
  const firstReply = wakeTurn.findIndex(frame => frame.params.update.sessionUpdate === 'agent_message_chunk');
  replay(native, wakeTurn.slice(0, firstReply + 1));
  await background.reached('text_delta');

  // Grok queues the prompt and starts it after the turn it is replying in completes.
  native.promptImplementation = async () => {
    replay(native, wakeTurn.slice(firstReply + 1));
    const promptId = sentPromptId(native);
    native.emit({ content: { text: 'Queued reply.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }, 'standard', { promptId });
    native.emit({ prompt_id: promptId, sessionUpdate: 'turn_completed' }, 'notification');
    return { stopReason: 'end_turn' };
  };
  const events = await collect(session.execute(request('Next')).events);
  await background.completed;

  expect(textOf(events)).toBe('Queued reply.');
  expect(textOf(background.events)).toContain('Probe test finished.');
  expect(textOf(background.events)).not.toContain('Queued reply.');
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
});

it('keeps the turn Grok starts on its own out of a queued prompt while a steer of that prompt is pending', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  if (!isSteerableExecutionSession(session)) throw new Error('Missing steering');
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  let releasePrompt!: () => void;
  native.promptImplementation = () => new Promise(resolve => { releasePrompt = () => resolve({ stopReason: 'end_turn' }); });
  let rejectSteer!: () => void;
  const steerSent = new Promise<void>(sent => {
    native.interjectImplementation = () => new Promise(resolve => { rejectSteer = () => resolve({}); sent(); });
  });
  const run = collect(session.execute(request('Next')).events);
  await native.whenPrompted(2);
  const steering = session.steer(request('Redirect'));
  await steerSent;

  // Grok wakes for the completed work while the prompt waits behind that turn.
  replay(native, completions);
  replay(native, wakeTurn);
  rejectSteer();
  await expect(steering).rejects.toThrow();
  const promptId = sentPromptId(native);
  native.emit({ content: { text: 'Queued reply.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }, 'standard', { promptId });
  native.emit({ prompt_id: promptId, sessionUpdate: 'turn_completed' }, 'notification');
  releasePrompt();
  const events = await run;

  expect(textOf(events)).toBe('Queued reply.');
  await background.completed;
  expect(textOf(background.events)).toContain('Probe test finished.');
});

it('stops only the turn and keeps the work earlier turns left running', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  let answerCancelled!: () => void;
  native.promptImplementation = () => new Promise(resolve => { answerCancelled = () => resolve({ stopReason: 'cancelled' }); });
  native.onCancel = () => answerCancelled();
  const background = backgroundEvents(session);
  const run = session.execute(request('Next'));
  await native.whenPrompted(2);
  run.cancel();
  const events = await collect(run.events);

  expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
  expect(native.cancelNotifications).toEqual([{ sessionId: 'session-existing' }]);
  // Ending Grok's process would end the shell, monitor and subagent the first turn started.
  expect(native.shutdownCalls).toBe(0);
  expect(session.getSnapshot().status).toBe('idle');
  expect(session.blocksIdleRelease?.()).toBe(true);
  // Grok may complete a turn of its own the Stop cancelled before it streamed anything.
  native.emit({ prompt_id: 'task-completed-cancelled', sessionUpdate: 'turn_completed', stop_reason: 'cancelled' }, 'notification');
  native.promptImplementation = async () => {
    // The work the first turn left running completes on that turn's cards, untagged.
    replay(native, completions);
    native.emit({ content: { text: 'Again.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }, 'standard', { promptId: sentPromptId(native) });
    return { stopReason: 'end_turn' };
  };
  const again = await collect(session.execute(request('Again')).events);
  expect(again.map(event => event.type).filter(type => type.startsWith('tool_'))).toEqual([]);
  expect(textOf(again)).toBe('Again.');
  expect(again.at(-1)).toMatchObject({ type: 'turn_completed' });
  expect(background.events).toEqual([]);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('stays executing when Grok starts its own turn while a Stop of the prompt settles', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  let answerCancelled!: () => void;
  native.promptImplementation = () => new Promise(resolve => { answerCancelled = () => resolve({ stopReason: 'cancelled' }); });
  const firstReply = wakeTurn.findIndex(frame => frame.params.update.sessionUpdate === 'agent_message_chunk');
  native.onCancel = () => {
    // Background work completes and Grok starts replying before it answers the cancelled prompt.
    replay(native, completions);
    replay(native, wakeTurn.slice(0, firstReply + 1));
    answerCancelled();
  };
  const run = session.execute(request('Next'));
  await native.whenPrompted(2);
  run.cancel();
  await collect(run.events);
  await background.reached('text_delta');

  expect(session.getSnapshot().status).toBe('executing');
  replay(native, wakeTurn.slice(firstReply + 1));
  await background.completed;
  expect(session.getSnapshot().status).toBe('idle');
});

it('stops the turn Grok runs on its own and keeps its late output out of a new one', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 3));
  await background.reached('tool_started');

  session.cancel();
  await background.completed;
  expect(background.events.at(-1)).toMatchObject({ reason: 'interrupted', type: 'background_turn_completed' });
  await native.whenNotified('session/cancel');
  expect(native.cancelNotifications).toEqual([{ sessionId: 'session-existing' }]);
  expect(session.getSnapshot().status).toBe('idle');

  const count = background.events.length;
  replay(native, wakeTurn.slice(3));
  native.emit({ content: { text: 'flush', type: 'text' }, sessionUpdate: 'agent_message_chunk' }, 'standard', { promptId: 'task-completed-next' });
  await background.reached('text_delta', background.countOf('text_delta') + 1);
  expect(textOf(background.events.slice(count))).toBe('flush');
});

it('asks approvals Grok needs in its own turn under the latest prompt\'s mode, in that turn', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 1));
  await background.reached('background_turn_started');
  let asked!: (turnId: string) => void;
  const askedIn = new Promise<string>(resolve => { asked = resolve; });
  vi.mocked(interactionPort.requestApproval).mockImplementationOnce(async approval => {
    asked(approval.turnId);
    return { interactionId: approval.interactionId, value: 'allow' };
  });

  const response = native.request('session/request_permission', {
    options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject_once', name: 'Reject', optionId: 'reject' }],
    sessionId: 'session-existing',
    toolCall: { kind: 'edit', rawInput: { path: '/vault/note.md' }, title: 'Edit note.md', toolCallId: 'call-edit' },
  });

  expect(await askedIn).toBe((background.events[0].scope as { turnId: string }).turnId);
  await expect(response).resolves.toMatchObject({ outcome: { optionId: 'allow', outcome: 'selected' } });
});

it('approves in Grok\'s own turn what the latest prompt\'s mode approves', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session, 'acceptEdits');
  const background = backgroundEvents(session);
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 1));
  await background.reached('background_turn_started');

  await expect(native.request('session/request_permission', {
    options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject_once', name: 'Reject', optionId: 'reject' }],
    sessionId: 'session-existing',
    toolCall: { kind: 'edit', rawInput: { path: '/vault/note.md' }, title: 'Edit note.md', toolCallId: 'call-edit' },
  })).resolves.toMatchObject({ outcome: { optionId: 'allow', outcome: 'selected' } });
  expect(interactionPort.requestApproval).not.toHaveBeenCalled();
});

it('keeps a turn Grok started before a prompt it queues out of that prompt, even before the turn streams', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);

  // Grok has started its own turn but streamed nothing yet when the prompt arrives and waits behind it.
  native.promptImplementation = async () => {
    replay(native, wakeTurn);
    const promptId = sentPromptId(native);
    native.emit({ content: { text: 'Queued reply.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }, 'standard', { promptId });
    native.emit({ prompt_id: promptId, sessionUpdate: 'turn_completed' }, 'notification');
    return { stopReason: 'end_turn' };
  };
  const events = await collect(session.execute(request('Next')).events);
  await background.completed;

  expect(textOf(events)).toBe('Queued reply.');
  expect(textOf(background.events)).toContain('Probe test finished.');
});

it('stops a prompt Grok queued behind its own turn, and that turn', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 3));
  await background.reached('tool_started');
  let answer!: (stopReason: string) => void;
  native.promptImplementation = () => new Promise(resolve => { answer = stopReason => resolve({ stopReason }); });
  // Grok 1.0.92: the cancel stops only its running turn; the queued prompt would then run.
  native.onQueueRemove = () => answer('cancelled');
  const run = session.execute(request('Next'));
  await native.whenPrompted(2);
  run.cancel();
  const events = await collect(run.events);
  await background.completed;

  expect(native.queueRemovals).toEqual([{ id: sentPromptId(native), sessionId: 'session-existing' }]);
  expect(native.cancelNotifications).toEqual([{ sessionId: 'session-existing' }]);
  expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
  expect(background.events.at(-1)).toMatchObject({ reason: 'interrupted', type: 'background_turn_completed' });
  expect(native.shutdownCalls).toBe(0);
});

it('ends the turn Grok runs on its own when its process exits', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  const background = backgroundEvents(session);
  replay(native, completions);
  replay(native, wakeTurn.slice(0, 3));
  await background.reached('tool_started');

  native.child.kill();
  await background.completed;

  expect(background.events.at(-1)).toMatchObject({ reason: 'interrupted', type: 'background_turn_completed' });
  expect(session.getSnapshot().status).not.toBe('executing');
  // Nothing outlives Grok's process.
  expect(session.blocksIdleRelease?.()).toBe(false);
});

it.each([
  ['subagents', '_x.ai/session/update', backgroundWork.launch.find(frame => frame.params.update.sessionUpdate === 'subagent_spawned')!.params],
  // Grok Build unified replays a shell's backgrounding wrapped, without its live method.
  ['shells', '_x.ai/session_notification', unifiedBackgroundWork.launch.find(frame => frame.params.update.sessionUpdate === 'task_backgrounded')!.params],
])('does not hold idle release for %s a loaded session replays', async (_label, method, params) => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  // A process that ended mid-work recorded its start and no end; Grok replays the history on load.
  native.loadImplementation = async loadRequest => {
    replay(native, [{ method, params }]);
    return { sessionId: loadRequest.sessionId };
  };

  expect((await collect(session.execute(request()).events)).at(-1)).toMatchObject({ type: 'turn_completed' });
  expect(session.getBackgroundTasks?.()).toEqual([]);
  expect(session.blocksIdleRelease?.()).toBe(false);
});

describe('background tasks', () => {
  const shell = '39979681-af17-46f2-a255-7554e0a8bb58';
  const monitor = '053e8a09-59ad-4c65-bc17-0a6a3cde3ae0';
  const launchCard = (index: number) => `call-3ca9d0fe-f771-42cb-8093-12597b0e0b13-${index}`;

  function changes(session: ProviderExecutionSession): { count: number } {
    const seen = { count: 0 };
    session.onEvent(event => { if (event.type === 'background_tasks_changed') seen.count += 1; });
    return seen;
  }

  it('lists the shells, monitors and subagents a turn left running, subagents on their spawn cards', async () => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    const changed = changes(session);
    await launchBackgroundWork(native, session);

    expect(session.getBackgroundTasks?.()).toEqual(expect.arrayContaining([
      { description: 'Start background shell probe that sleeps then echoes probe-shell-done', id: shell, kind: 'shell',
        since: Date.UTC(2026, 10, 29, 11, 22, 43, 641) },
      { description: 'probe monitor', id: monitor, kind: 'monitor', since: Date.UTC(2026, 10, 29, 11, 22, 43, 645) },
      { agentType: 'general-purpose', description: 'probe sleeper', id: 'session-child', kind: 'agent', agentId: 'session-child', since: expect.any(Number),
        toolCallId: launchCard(2) },
    ]));
    expect(session.getBackgroundTasks?.()).toHaveLength(3);
    expect(changed.count).toBeGreaterThan(0);

    const background = backgroundEvents(session);
    const before = changed.count;
    replay(native, completions);
    replay(native, wakeTurn);
    await background.completed;
    expect(session.getBackgroundTasks?.()).toEqual([]);
    expect(changed.count).toBeGreaterThan(before);
  });

  it('stops a shell or monitor with Grok\'s task kill and a subagent with its cancel', async () => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launchBackgroundWork(native, session);

    await session.stopBackgroundTask?.(shell);
    await session.stopBackgroundTask?.('session-child');

    expect(native.stopRequests).toEqual([
      { method: '_x.ai/task/kill', params: { sessionId: 'session-existing', taskId: shell } },
      { method: '_x.ai/subagent/cancel', params: { sessionId: 'session-existing', subagentId: 'session-child' } },
    ]);
  });

  it.each([
    ['completes', 'completed', { result: 'ok', status: 'completed' }],
    ['is stopped', 'cancelled', { result: 'Subagent was cancelled', status: 'cancelled' }],
  ] as const)('settles a subagent\'s card when it %s, as no later turn may', async (_label, status, settlement) => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launchBackgroundWork(native, session);
    const updated = new Promise<ProviderSessionEvent>(resolve => {
      session.onEvent(event => { if (event.type === 'subagent_updated') resolve(event); });
    });
    const finished = backgroundWork.afterTurn.find(frame => frame.params.update.sessionUpdate === 'subagent_finished')!;

    // Grok 1.0.92 reports a cancelled subagent with `status: cancelled`, its `error`, and `will_wake: false`.
    replay(native, [{ method: finished.method, params: { ...finished.params, update: { ...finished.params.update, status,
      ...(status === 'cancelled' ? { error: 'Subagent was cancelled', output: undefined, will_wake: false } : {}) } } }]);

    expect(await updated).toMatchObject({ subagent: {
      id: launchCard(2), agentId: 'session-child', lifecycleSource: 'session', asyncStatus: settlement.status, ...settlement,
    } });
  });

  it('clears the list when Grok\'s process exits, ending its work', async () => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launchBackgroundWork(native, session);
    const changed = new Promise<void>(resolve => {
      session.onEvent(event => { if (event.type === 'background_tasks_changed') resolve(); });
    });

    native.child.kill();
    await changed;

    expect(session.getBackgroundTasks?.()).toEqual([]);
  });
});

describe('background shells on Grok Build unified, which sends no background_tasks snapshots', () => {
  const shell = 'call-a7652e68-ef7b-4f42-8107-d9b24d3e2f88-0';
  const [completion, wakeTurn] = [unifiedBackgroundWork.afterTurn.slice(0, 2), unifiedBackgroundWork.afterTurn.slice(2)];

  async function launch(native: GrokNativeProcess, session: ProviderExecutionSession): Promise<void> {
    native.promptImplementation = async () => {
      replay(native, unifiedBackgroundWork.launch, sentPromptId(native));
      return { stopReason: 'end_turn' };
    };
    expect((await collect(session.execute(request()).events)).at(-1)).toMatchObject({ type: 'turn_completed' });
  }

  it('lists a shell from its backgrounding to its completion, holding idle release, and stops it with Grok\'s task kill', async () => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launch(native, session);

    expect(session.getBackgroundTasks?.()).toEqual([
      { description: 'Background sleep then echo', id: shell, kind: 'shell', since: expect.any(Number) },
    ]);
    expect(session.blocksIdleRelease?.()).toBe(true);
    await session.stopBackgroundTask?.(shell);
    expect(native.stopRequests).toEqual([
      { method: '_x.ai/task/kill', params: { sessionId: 'session-existing', taskId: shell } },
    ]);

    const background = backgroundEvents(session);
    const changed = new Promise<void>(resolve => {
      session.onEvent(event => { if (event.type === 'background_tasks_changed') resolve(); });
    });
    replay(native, completion);
    await changed;
    expect(session.getBackgroundTasks?.()).toEqual([]);
    replay(native, wakeTurn);
    await background.completed;
    expect(session.blocksIdleRelease?.()).toBe(false);
  });

  it('shows the reminder Grok opens its own turn with as that turn\'s task notification, not a prompt', async () => {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launch(native, session);
    const background = backgroundEvents(session);

    replay(native, completion);
    replay(native, wakeTurn.slice(0, 2));
    // A hook reports during Grok's own turn as during a prompt.
    native.emit({ sessionUpdate: 'hook_annotation', message: 'probe post-tool system message' }, 'notification');
    replay(native, wakeTurn.slice(2));
    await background.completed;

    expect(background.events.filter(event => event.type === 'notice')).toEqual([
      expect.objectContaining({ message: 'probe post-tool system message', scope: expect.objectContaining({ kind: 'background' }) }),
    ]);
    expect(background.events[0]).toMatchObject({ type: 'background_turn_started' });
    expect(background.countOf('user_message_started')).toBe(0);
    expect(background.events.filter(event => event.type === 'task_notification')).toEqual([expect.objectContaining({
      content: expect.stringMatching(/^Background task "\d+" completed \(exit code: 0\)\.\n/u),
      scope: expect.objectContaining({ kind: 'background' }),
    })]);
    expect(JSON.stringify(background.events)).not.toContain('system-reminder');
    expect(textOf(background.events)).toBe('bg-done');
    // A load replays the turn's messages without its prompt id or completion; a fork from the live reply must find it there.
    const reply = background.events.find(event => event.type === 'assistant_message_started') as { nativeAssistantId?: string };
    const replayed = [
      { sessionId: 'session-fixture', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Launch' },
        _meta: { messageId: sentPromptId(native), promptIndex: 0 } } },
      ...wakeTurn.filter(frame => frame.method === 'session/update').map(frame => ({ ...frame.params, _meta: { isReplay: true } })),
    ] as unknown as ACPSessionNotification[];
    expect(resolveGrokReplayPromptIndex('session-fixture', replayed, reply.nativeAssistantId!)).toBe(0);
  });
});

it('removes a prompt Grok queued behind its own turn when stopped before that turn streams', async () => {
  const native = new GrokNativeProcess();
  const session = await createSession(native);
  await launchBackgroundWork(native, session);
  // The completions start Grok's own turn natively; it has streamed nothing yet.
  replay(native, completions);
  let answer!: () => void;
  native.promptImplementation = () => new Promise(resolve => { answer = () => resolve({ stopReason: 'cancelled' }); });
  native.onQueueRemove = () => answer();
  const run = session.execute(request('Next'));
  await native.whenPrompted(2);
  run.cancel();

  expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'cancelled' });
  // Grok's cancel stops only its running turn; the prompt queued behind it would then run.
  expect(native.queueRemovals).toEqual([{ id: sentPromptId(native), sessionId: 'session-existing' }]);
  expect(native.shutdownCalls).toBe(0);
});

describe('subagent activity', () => {
  const spawn = 'call-7a818dc6-c771-4874-b63d-808b808dadb0-0';

  it('lists the calls a subagent runs in its card, as Grok streams them from the subagent\'s own session', async () => {
    const native = new GrokNativeProcess();
    native.promptImplementation = async () => {
      replay(native, subagentActivity.frames as Frame[]);
      return { stopReason: 'end_turn' };
    };
    const session = await createSession(native);
    const cards: SubagentInfo[] = [];
    session.onEvent(event => { if (event.type === 'subagent_updated') cards.push(event.subagent); });
    const events = await collect(session.execute(request('Spawn a subagent', 'yolo')).events);

    // The conversation shows only the spawn call; the subagent's calls are its card's.
    expect(new Set(events.flatMap(event => event.type === 'tool_started' ? [event.toolCallId] : []))).toEqual(new Set([spawn]));
    expect(cards.every(card => card.id === spawn && card.agentId === 'subagent-fixture' && card.mode === 'sync')).toBe(true);
    expect(cards.at(-2)?.status).toBe('running');
    expect(cards.at(-1)).toMatchObject({
      status: 'completed', result: expect.stringContaining('sub-tool-check'),
      toolCalls: [
        expect.objectContaining({ id: 'call-088453c9-431d-4a07-a8bf-db83dcd680d6-0', name: 'Bash', status: 'completed', result: expect.stringContaining('sub-tool-check') }),
        // Grok numbers the lines it reads, as it does for the main agent's reads.
        expect.objectContaining({ id: 'call-088453c9-431d-4a07-a8bf-db83dcd680d6-1', name: 'Read', status: 'completed', result: 'note body\n' }),
      ],
    });
    expect(cards.at(-1)?.asyncStatus).toBeUndefined();
    // While the shell call runs, its card shows only the command's output, neither its description nor Grok's record.
    const runningBash = cards.flatMap(card => card.toolCalls ?? []).filter(tool => tool.name === 'Bash' && tool.status === 'running');
    expect(runningBash.length).toBeGreaterThan(1);
    expect(runningBash.filter(tool => tool.result !== undefined && tool.result !== 'sub-tool-check\n')).toEqual([]);
  });
});

it('attributes only uninterrupted finishes of agents launched by this Grok process', async () => {
  const vault = await DesktopVault.create();
  try {
    const native = new GrokNativeProcess();
    const session = await createSession(native);
    await launchBackgroundWork(native, session);
    const finished = backgroundWork.afterTurn.find(frame => frame.params.update.sessionUpdate === 'subagent_finished')!;
    const row = (update: object) => JSON.stringify({ method: '_x.ai/session/update', params: { sessionId: 'session-existing', update } }) + '\n';
    const reply = row({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply' } });
    await vault.write('updates.jsonl', reply);
    const before = (await readGrokHistoryRevision(vault.root))!;
    replay(native, [finished]);
    const check = session.beginNativeHistoryCheck!();
    await appendFile(vault.resolve('updates.jsonl'), row(finished.params.update));
    const local = (await readGrokHistoryRevision(vault.root))!;
    expect(check.classify(before, local)).toBe('local');
    await appendFile(vault.resolve('updates.jsonl'), reply + row(finished.params.update));
    expect(check.classify(local, (await readGrokHistoryRevision(vault.root))!)).toBe('external');
    await vault.write('updates.jsonl', reply + row({ ...finished.params.update, subagent_id: 'someone-else' }));
    expect(check.classify(before, (await readGrokHistoryRevision(vault.root))!)).toBe('external');
    check.dispose();
  } finally {
    await vault.dispose();
  }
});
