// @test-ci {"native":true}
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';

import type { ProviderExecutionEvent, ProviderExecutionRequest, ProviderSessionEvent } from '@/core/execution';
import { CodexExecutionBackend } from '@/providers/codex/execution/CodexExecutionBackend';
import { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';

const mockNative = new CodexRuntimeHarness();
vi.mock('cross-spawn', () => ({ default: vi.fn(() => mockNative.createProcess()) }));

const request: ProviderExecutionRequest = {
  input: [{ type: 'text', text: 'start the dev server' }],
  configuration: {
    model: TEST_CODEX_MODEL, reasoning: 'high', serviceTier: 'priority', permissionMode: 'yolo',
    systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Be concise.' },
  },
  toolPolicy: { kind: 'provider-default' }, signal: new AbortController().signal,
};
let sharedVault: DesktopVault;
let runtime: CodexAppServerRuntime;
let backend: CodexExecutionBackend;
const sessions: ReturnType<CodexExecutionBackend['createSession']>[] = [];

beforeAll(async () => { sharedVault = await DesktopVault.create(); });
afterAll(async () => { await sharedVault.dispose(); });
beforeEach(async () => {
  mockNative.reset();
  mockNative.autoReconcile = true;
  const fixture = await createProviderHostFixture({ vault: sharedVault, overrides: { getResolvedProviderCliPath: async () => '/native/codex' }, settings: { providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG, responseStyle: 'pragmatic', environmentVariables: `HOME=${sharedVault.root}\nUSERPROFILE=${sharedVault.root}` } } } });
  const host = fixture.host.getRuntimeHost('codex');
  runtime = new CodexAppServerRuntime(host, () => undefined);
  backend = new CodexExecutionBackend(host, () => runtime);
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  await runtime.dispose();
  vi.restoreAllMocks();
});

function createSession() {
  const session = backend.createSession({
    lifecycle: 'persistent', nativePersistence: 'enabled', workingDirectory: '/vault',
    interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() },
  });
  sessions.push(session);
  return session;
}

async function collect(events: AsyncIterable<ProviderExecutionEvent>) {
  const result: ProviderExecutionEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

/** Runs one turn in which the model leaves a shell running, and lets the turn end. */
async function runTurnLeavingShell(session: ReturnType<typeof createSession>) {
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start');
  const process = mockNative.processes[0];
  process.startTerminal('thread-1', { itemId: 'exec-dev', processId: '4242', command: 'npm run dev' });
  process.notify('turn/completed', { threadId: 'thread-1', turn: { ...process.turns.get('thread-1'), status: 'completed' } });
  await output;
  return process;
}

/** Resolves once the session announces a task change and its list satisfies the predicate. */
function tasksSettle(session: ReturnType<typeof createSession>, predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise(resolve => {
    const off = session.onEvent((event: ProviderSessionEvent) => {
      if (event.type === 'background_tasks_changed' && predicate()) { off(); resolve(); }
    });
  });
}

it('keeps the session from idle release while a shell it started still runs after the turn', async () => {
  const session = createSession();
  const process = await runTurnLeavingShell(session);

  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);
  // Releasing would unsubscribe the thread, and Codex then unloads it and kills the shell.
  expect(session.blocksIdleRelease?.()).toBe(true);

  process.exitTerminal('thread-1', '4242');
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 0);
  expect(session.blocksIdleRelease?.()).toBe(false);
});

it('lists a command only once the turn waiting on it ends, and names the card that launched it', async () => {
  const session = createSession();
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start');
  const process = mockNative.processes[0];
  process.startTerminal('thread-1', { itemId: 'exec-build', processId: '7', command: 'npm run build', startedAtMs: 5_000 });
  await mockNative.waitForRequest('thread/backgroundTerminals/list');
  // The running turn is still waiting on it: turn work, not background work.
  expect(session.getBackgroundTasks?.()).toEqual([]);

  process.notify('turn/completed', { threadId: 'thread-1', turn: { ...process.turns.get('thread-1'), status: 'completed' } });
  await output;
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);
  expect(session.getBackgroundTasks?.()).toEqual([{
    id: 'terminal:thread-1:7', kind: 'shell', description: 'npm run build', toolCallId: 'exec-build', since: 5_000,
  }]);
});

it('lists running agents, and an idle agent\'s shell on its own with the card the agent showed it in', async () => {
  const session = createSession();
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start');
  const process = mockNative.processes[0];
  process.parents.set('child', 'thread-1');
  process.notify('item/started', { threadId: 'thread-1', turnId: 'turn-thread-1', item: { type: 'subAgentActivity', id: 'call-spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/explore' } });
  process.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-thread-1', item: { type: 'subAgentActivity', id: 'call-spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/explore' } });
  process.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress', items: [] } });
  process.notify('thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: [] } });
  process.startTerminal('child', { itemId: 'exec-child', processId: '9', command: 'npm test', turnId: 'child-turn' });
  process.notify('turn/completed', { threadId: 'thread-1', turn: { ...process.turns.get('thread-1'), status: 'completed' } });
  await output;
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);
  // The child's own turn still waits on its shell; only the agent is background work.
  expect(session.getBackgroundTasks?.()).toEqual([
    expect.objectContaining({ id: 'agent:child', kind: 'agent', agentId: 'child', description: '/root/explore', toolCallId: 'call-spawn' }),
  ]);

  // The agent ends its turn and leaves the shell running: the shell stays, with no live parent.
  process.notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed', items: [] } });
  process.notify('thread/status/changed', { threadId: 'child', status: { type: 'idle' } });
  await tasksSettle(session, () => session.getBackgroundTasks?.()[0]?.kind === 'shell');
  expect(session.getBackgroundTasks?.()).toEqual([
    expect.objectContaining({ id: 'terminal:child:9', kind: 'shell', description: 'npm test', toolCallId: 'exec-child' }),
  ]);
});

it('stops a shell or an agent natively, and follows a shell that ends after the user stopped the turn', async () => {
  const session = createSession();
  const process = await runTurnLeavingShell(session);
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);

  await session.stopBackgroundTask?.('terminal:thread-1:4242');
  expect(process.requests.find(rpc => rpc.method === 'thread/backgroundTerminals/terminate')?.params).toEqual({ threadId: 'thread-1', processId: '4242' });
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 0);

  // A turn the user stops withholds its own output, yet the shell it left still changes the list.
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start', 0, 2);
  process.startTerminal('thread-1', { itemId: 'exec-watch', processId: '5151', command: 'npm run watch' });
  session.cancel();
  await output;
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);
  process.exitTerminal('thread-1', '5151');
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 0);
  expect(session.blocksIdleRelease?.()).toBe(false);
});

it('interrupts only a running agent\'s turn to stop it', async () => {
  const session = createSession();
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start');
  const process = mockNative.processes[0];
  process.parents.set('child', 'thread-1');
  process.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-thread-1', item: { type: 'subAgentActivity', id: 'call-spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/explore' } });
  process.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress', items: [] } });
  process.notify('thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: [] } });
  process.notify('turn/completed', { threadId: 'thread-1', turn: { ...process.turns.get('thread-1'), status: 'completed' } });
  await output;
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 1);

  await session.stopBackgroundTask?.('agent:child');
  expect(process.requests.filter(rpc => rpc.method === 'turn/interrupt').map(rpc => rpc.params)).toEqual([{ threadId: 'child', turnId: 'child-turn' }]);
  await tasksSettle(session, () => session.getBackgroundTasks?.().length === 0);
});

it('re-lists terminals on lifecycle and command edges, not on every streamed delta', async () => {
  const session = createSession();
  const events = session.execute(request).events[Symbol.asyncIterator]();
  await mockNative.waitForRequest('turn/start');
  const process = mockNative.processes[0];
  const turnId = process.turns.get('thread-1')!.id;
  const lists = () => process.requests.filter(entry => entry.method === 'thread/backgroundTerminals/list').length;
  const before = lists();

  for (let index = 0; index < 5; index += 1) {
    process.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId, itemId: 'reply', delta: `part ${index} ` });
    // As Codex streams them, the client handles each delta before the next arrives, so a re-list a delta scheduled
    // could not coalesce with the next delta's.
    for (let next = await events.next(); !(next.value?.type === 'text_delta' && next.value.text === `part ${index} `); next = await events.next()) {
      if (next.done) throw new Error('The run ended before streaming the delta.');
    }
  }
  process.notify('thread/status/changed', { threadId: 'thread-1', status: { type: 'active', activeFlags: [] } });
  await mockNative.waitForRequest('thread/backgroundTerminals/list', 0, before + 1);

  expect(lists()).toBe(before + 1);
  process.notify('turn/completed', { threadId: 'thread-1', turn: { ...process.turns.get('thread-1'), status: 'completed' } });
  await collect({ [Symbol.asyncIterator]: () => events });
});
