// @test-ci {"native":true}
import { spawn as spawnProcess } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { normalize, win32 } from 'node:path';

import { collect } from '@test/helpers/async';
import { capturedSelections } from '@test/helpers/capturedSelections';
import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { answerApproval } from '@test/helpers/features/chat/approvalDecisionOptions';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';
import spawn from 'cross-spawn';

import type { ProviderExecutionRequest, ProviderInteractionPort, ProviderSessionConfig } from '@/core/execution';
import { isSteerableExecutionSession } from '@/core/execution';
import { CodexExecutionBackend } from '@/providers/codex/execution/CodexExecutionBackend';
import { readCodexRolloutRevision } from '@/providers/codex/history/codexRolloutRevision';
import { CodexAppServerProcess } from '@/providers/codex/runtime/CodexAppServerProcess';
import { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { CodexRPCTransport } from '@/providers/codex/runtime/CodexRPCTransport';

const mockNative = new CodexRuntimeHarness();
vi.mock('cross-spawn', () => ({
  default: vi.fn((command: string) => {
    // The Windows package query exits successfully with no installed runtime.
    if (win32.basename(command).toLowerCase() === 'powershell.exe') {
      return spawnProcess(process.execPath, ['-e', '']);
    }
    return mockNative.createProcess();
  }),
}));


const request: ProviderExecutionRequest = {
  input: [{ type: 'text', text: 'hello' }],
  configuration: {
    model: TEST_CODEX_MODEL, reasoning: 'high', serviceTier: 'priority', permissionMode: 'yolo',
    systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Be concise.' },
  },
  toolPolicy: { kind: 'provider-default' }, signal: new AbortController().signal,
};
let settings: Awaited<ReturnType<typeof createProviderHostFixture>>['settings'];
let runtime: CodexAppServerRuntime;
let backend: CodexExecutionBackend;
const sessions: ReturnType<CodexExecutionBackend['createSession']>[] = [];
function createSession(overrides: Partial<ProviderSessionConfig> = {}) {
  const session = backend.createSession({
    lifecycle: 'persistent', nativePersistence: 'enabled', workingDirectory: '/vault',
    interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() }, ...overrides,
  });
  sessions.push(session);
  return session;
}
function complete(threadId = 'thread-1') {
  const process = mockNative.processes[0];
  process.notify('turn/completed', { threadId, turn: { ...process.turns.get(threadId), status: 'completed' } });
}
async function serverRequest(id: string, method: string, params: Record<string, unknown>) {
  return (await mockNative.processes[0].requestFromServer(id, method, params)).result;
}

beforeEach(async () => {
  mockNative.reset();
  mockNative.autoReconcile = true;
  const fixture = await createProviderHostFixture({ vault: sharedVault, overrides: { getResolvedProviderCliPath: async () => '/native/codex' }, settings: { providerConfigs: { codex: { enabled: true, discoveredModels: TEST_CODEX_CATALOG, responseStyle: 'pragmatic', environmentVariables: `HOME=${sharedVault.root}\nUSERPROFILE=${sharedVault.root}` } } } });
  settings = fixture.settings;
  const host = fixture.host.getRuntimeHost('codex');
  runtime = new CodexAppServerRuntime(host, () => undefined);
  backend = new CodexExecutionBackend(host, () => runtime);
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  await runtime.dispose();
  vi.restoreAllMocks();
});

it('preserves a pre-spawn failure in the execution error and cleans up exactly once', async () => {
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error('Failed before Codex process spawned');
  });
  const shutdown = vi.spyOn(CodexAppServerProcess.prototype, 'shutdown');
  const disposeTransport = vi.spyOn(CodexRPCTransport.prototype, 'dispose');
  const session = createSession();

  const events = await collect(session.execute(request).events);

  expect(events.at(-1)).toMatchObject({
    type: 'execution_error', message: expect.stringContaining('Failed before Codex process spawned'),
  });
  expect(mockNative.processes).toEqual([]);
  expect(shutdown).toHaveBeenCalledTimes(1);
  expect(disposeTransport).toHaveBeenCalledTimes(1);
  await session.dispose();
  await runtime.dispose();
  expect(shutdown).toHaveBeenCalledTimes(1);
  expect(disposeTransport).toHaveBeenCalledTimes(1);
});

it.each(['priority', 'ultrafast', 'default'])('correlates a persistent turn from native startup through output with explicit %s tier', async serviceTier => {
  settings.providerConfigs.codex!.discoveredModels = TEST_CODEX_CATALOG.map(model => ({
    ...model,
    serviceTiers: [...model.serviceTiers, { id: 'ultrafast', name: 'Ultrafast', description: '' }],
    defaultServiceTier: 'priority',
  }));
  const session = createSession();
  const run = session.execute({ ...request, configuration: { ...request.configuration, serviceTier } });
  const output = collect(run.events);
  const process = await mockNative.waitForRequest('turn/start');
  expect(process.notifications).toContainEqual({ jsonrpc: '2.0', method: 'initialized' });
  const start = process.requests.find(rpc => rpc.method === 'thread/start')!.params;
  expect(start).toMatchObject({
    cwd: normalize('/vault'), experimentalRawEvents: true, persistExtendedHistory: true,
    dynamicTools: [expect.objectContaining({ namespace: 'codex_app', name: 'load_workspace_dependencies' })],
  });
  expect(start.ephemeral).not.toBe(true);
  expect(process.requests.find(rpc => rpc.method === 'turn/start')!.params).toMatchObject({
    model: TEST_CODEX_MODEL, effort: 'high', serviceTier, personality: 'pragmatic',
  });
  const scope = { threadId: 'thread-1', turnId: 'turn-thread-1' };
  process.notify('item/started', { ...scope, item: { type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'hello' }] } });
  process.notify('item/agentMessage/delta', { ...scope, itemId: 'answer', delta: 'Hello' });
  process.notify('item/agentMessage/delta', { ...scope, itemId: 'answer', delta: ' world' });
  complete();
  const events = await output;
  expect(events.map(event => event.type)).toEqual(expect.arrayContaining([
    'session_state_changed', 'turn_started', 'user_message_started', 'text_delta', 'turn_completed',
  ]));
  expect(events.filter(event => event.type === 'text_delta').map(event => event.text)).toEqual(['Hello', ' world']);
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed', nativeAssistantId: 'turn-thread-1', nativeCheckpointId: 'turn-thread-1' });
  expect(events.find(event => event.type === 'turn_started')).toMatchObject({
    accepted: true, nativeTurnId: 'turn-thread-1', scope: { kind: 'requested', executionId: run.executionId, turnId: run.turnId },
  });
  // A rewind finds the prompt by its user item id.
  expect(events.find(event => event.type === 'user_message_started')).toMatchObject({ nativeUserMessageId: 'user' });
  expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'thread-1', status: 'idle', revision: expect.any(Number) });
});

it('reports a thread the app-server has no rollout for as a missing session and keeps its binding', async () => {
  mockNative.requestOverride = (process, request) => {
    if (request.method !== 'thread/resume') return false;
    // Native wording from codex-cli 0.167 for an unknown thread id.
    process.respondError(request.id, `no rollout found for thread id ${request.params.threadId}`, -32600);
    return true;
  };
  const session = createSession({ resumeSeed: { providerSessionId: 'existing', providerState: { threadId: 'existing' } } });

  const events = await collect(session.execute(request).events);

  expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'provider-session-missing' });
  expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'existing', providerState: { threadId: 'existing' } });
});

it('recognizes only a complete adjacent rollout turn with its own request identity', async () => {
  const session = createSession();
  const run = session.execute(request);
  const output = collect(run.events);
  const process = await mockNative.waitForRequest('turn/start');
  const marker = process.requests.find(rpc => rpc.method === 'turn/start')!.params.clientUserMessageId;
  complete();
  const terminal = (await output).at(-1);
  if (terminal?.type !== 'turn_completed') throw new Error('No turn completed');
  expect(marker).toBe(run.turnId);
  const file = sharedVault.resolve('test-rollout.jsonl');
  const turn = (id: string, clientId: unknown) => [
    { type: 'task_started', turn_id: id },
    { type: 'item_completed', thread_id: 'thread-1', turn_id: id, item: { type: 'UserMessage', client_id: clientId } },
    { type: 'task_complete', turn_id: id },
  ].map(payload => JSON.stringify({ type: 'event_msg', payload }) + '\n').join('');
  await sharedVault.write('test-rollout.jsonl', turn('prior', 'prior'));
  const baseline = (await readCodexRolloutRevision(file))!;
  const check = session.beginNativeHistoryCheck!();
  const write = { kind: 'turn' as const, turnId: run.turnId, nativeCheckpointId: terminal.nativeCheckpointId };
  const own = turn('turn-thread-1', marker);
  await appendFile(file, own);
  expect(check.classify(baseline, (await readCodexRolloutRevision(file))!, write)).toBe('local');
  // The CLI may omit a client marker. A different acknowledged native turn still proves divergence.
  await sharedVault.write('test-rollout.jsonl', turn('prior', 'prior') + turn('outside', undefined));
  expect(check.classify(baseline, (await readCodexRolloutRevision(file))!, write)).toBe('external');
  await sharedVault.write('test-rollout.jsonl', turn('prior', 'prior') + turn('turn-thread-1', 'foreign'));
  expect(check.classify(baseline, (await readCodexRolloutRevision(file))!, write)).toBe('external');
  await appendFile(file, own);
  expect(check.classify(baseline, (await readCodexRolloutRevision(file))!, write)).toBe('external');
  check.dispose();
});

it('binds a started thread only once Codex accepts its first turn', async () => {
  // codex-cli 0.167 writes no rollout before a turn is accepted, so resuming such a thread fails.
  mockNative.requestOverride = (process, request) => {
    if (request.method !== 'turn/start') return false;
    process.respondError(request.id, 'turn rejected', -32600);
    return true;
  };
  const session = createSession();

  const events = await collect(session.execute(request).events);

  expect(mockNative.processes[0].requests.map(rpc => rpc.method)).toContain('thread/start');
  expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
  const published = [
    ...events.flatMap(event => event.type === 'session_state_changed' ? [event.snapshot] : []),
    session.getSnapshot(),
  ];
  expect(published.map(snapshot => snapshot.providerSessionId ?? null)).toEqual(published.map(() => null));
  expect(published.map(snapshot => snapshot.providerState?.threadId ?? null)).toEqual(published.map(() => null));

  mockNative.requestOverride = null;
  const retry = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start', 0, 2);
  complete();
  await retry;
  expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'thread-1', providerState: { threadId: 'thread-1' } });
});

it('resumes a fixed seed once and applies response-style changes on subsequent turns', async () => {
  const session = createSession({ resumeSeed: { providerSessionId: 'existing', providerState: { threadId: 'existing', sessionFilePath: '/tmp/existing.jsonl' } } });
  for (const [index, responseStyle] of ['pragmatic', 'none', 'friendly'].entries()) {
    settings.providerConfigs.codex!.responseStyle = responseStyle;
    const output = collect(session.execute(request).events);
    await mockNative.waitForRequest('turn/start', 0, index + 1);
    complete('existing');
    await output;
  }
  const process = mockNative.processes[0];
  expect(mockNative.processes).toHaveLength(1);
  expect(process.requests.filter(rpc => rpc.method === 'thread/resume')).toHaveLength(1);
  expect(process.requests.filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params.personality)).toEqual(['pragmatic', 'none', 'friendly']);
});

it('binds a fresh thread after previous segments and keeps them history-only', async () => {
  const previousSegments = [{ threadId: 'invalidated', sessionFilePath: '/home/test/.codex/sessions/invalidated.jsonl' }];
  const session = createSession({ resumeSeed: { providerState: { previousSegments } } });
  const first = collect(session.execute(request).events);
  const process = await mockNative.waitForRequest('turn/start');
  complete();
  expect(await first).toContainEqual(expect.objectContaining({ type: 'session_state_changed', snapshot: expect.objectContaining({ status: 'executing', providerSessionId: 'thread-1' }) }));
  const second = collect(session.execute({ ...request, input: [{ type: 'text', text: 'Follow up' }] }).events);
  await mockNative.waitForRequest('turn/start', 0, 2);
  complete();
  await second;
  expect(process.requests.filter(rpc => rpc.method === 'thread/start')).toHaveLength(1);
  expect(process.requests.filter(rpc => rpc.method === 'thread/resume')).toEqual([]);
  expect(process.requests.filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params.input))
    .toEqual([[expect.objectContaining({ type: 'text', text: 'hello' })], [expect.objectContaining({ type: 'text', text: 'Follow up' })]]);
  expect(session.getSnapshot().providerState).toMatchObject({ threadId: 'thread-1', previousSegments });
});

it.each(['cancel', 'dispose'] as const)('rejects concurrent runs and %s interrupts only its turn without shutting down the server', async action => {
  const session = createSession();
  const run = session.execute(request);
  expect(() => session.execute(request)).toThrow(/active/i);
  const output = collect(run.events);
  const process = await mockNative.waitForRequest('turn/start');
  if (action === 'cancel') run.cancel();
  else await Promise.all([session.dispose(), session.dispose()]);
  expect((await output).at(-1)?.type).toBe('cancelled');
  expect(process.requests.filter(rpc => rpc.method === 'turn/interrupt').map(rpc => rpc.params)).toEqual([{ threadId: 'thread-1', turnId: 'turn-thread-1' }]);
  await session.dispose();
  expect(process.requests.filter(rpc => rpc.method === 'thread/unsubscribe')).toHaveLength(1);
  expect(process.isAlive()).toBe(true);
  expect(session.getSnapshot().status).toBe('disposed');
  expect(() => session.execute(request)).toThrow(/disposed/i);
});

it('routes approvals, questions and MCP confirmations with local identities and native replies', async () => {
  const interactionPort = {
    requestApproval: vi.fn<ProviderInteractionPort['requestApproval']>(async query => answerApproval(query, 'allow')),
    askUserQuestion: vi.fn<ProviderInteractionPort['askUserQuestion']>(async query => {
      const confirmation = Array.isArray(query.input.questions)
        && query.input.questions.some((question: unknown) => typeof question === 'object' && question !== null && 'id' in question && question.id === 'mcp-elicitation-confirmation');
      const answers: Record<string, string> = confirmation ? { 'mcp-elicitation-confirmation': 'accept' } : { choice: 'yes' };
      return { interactionId: query.interactionId, answers };
    }),
    dismissInteraction: vi.fn<ProviderInteractionPort['dismissInteraction']>(),
  };
  const session = createSession({ interactionPort });
  const output = collect(session.execute(request).events);
  await mockNative.waitForRequest('turn/start');
  const scope = { threadId: 'thread-1', turnId: 'turn-thread-1' };
  await serverRequest('approval', 'item/commandExecution/requestApproval', { ...scope, itemId: 'command', command: 'pwd', cwd: '/vault' });
  await serverRequest('question', 'item/tool/requestUserInput', { ...scope, itemId: 'question', questions: [{ id: 'choice', header: 'Choice', question: 'Continue?', options: null, isOther: false, isSecret: false }] });
  expect(await serverRequest('mcp', 'mcpServer/elicitation/request', { ...scope, serverName: 'cua_repl', mode: 'form', message: 'Allow Computer Use to use Obsidian?', requestedSchema: { type: 'object', properties: {} } })).toEqual({ action: 'accept', content: {} });
  const approval = interactionPort.requestApproval.mock.calls[0][0];
  const question = interactionPort.askUserQuestion.mock.calls[0][0];
  expect(approval).toMatchObject({ interactionId: expect.any(String), sessionInstanceId: session.sessionInstanceId, kind: 'approval' });
  expect(question).toMatchObject({ interactionId: expect.any(String), sessionInstanceId: session.sessionInstanceId, kind: 'question' });
  expect(question.interactionId).not.toBe(approval.interactionId);
  complete();
  expect((await output).at(-1)?.type).toBe('turn_completed');
});

it('requires a new ephemeral session after its native process exits', async () => {
  const session = createSession({ lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported' });
  const first = collect(session.execute(request).events);
  const process = await mockNative.waitForRequest('turn/start');
  complete();
  await first;
  expect(process.requests.find(rpc => rpc.method === 'thread/start')!.params).toMatchObject({ ephemeral: true, persistExtendedHistory: false });
  process.exit();
  const events = await collect(session.execute({ ...request, input: [{ type: 'text', text: 'Continue with B' }] }).events);
  expect(events.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining('cannot be restored') });
  expect(mockNative.processes.flatMap(process => process.requests).filter(rpc => rpc.method === 'turn/start')).toHaveLength(1);
});

it.each(['/compact', ' \t/CoMpAcT  '])('binds compact %j to its started notification, ignoring attached context and images', async text => {
  mockNative.requestOverride = (process, rpc) => {
    if (rpc.method !== 'thread/compact/start') return false;
    process.respond(rpc.id, {});
    process.notify('turn/started', { threadId: 'existing', turn: { id: 'compact-turn', status: 'inProgress', items: [] } });
    process.notify('turn/completed', { threadId: 'existing', turn: { id: 'compact-turn', status: 'completed', items: [] } });
    return true;
  };
  const session = createSession({ resumeSeed: { providerSessionId: 'existing', providerState: { threadId: 'existing' } } });
  const events = await collect(session.execute({ ...request, context: capturedSelections, input: [
    { type: 'text', text }, { type: 'image', image: { id: 'image', name: 'image.png', data: 'aW1hZ2U=', mediaType: 'image/png', size: 5, source: 'paste' } },
  ] }).events);
  const process = mockNative.processes[0];
  expect(process.requests.filter(rpc => rpc.method === 'thread/compact/start').map(rpc => rpc.params)).toEqual([{ threadId: 'existing' }]);
  expect(process.requests.filter(rpc => rpc.method === 'turn/start')).toEqual([]);
  expect(events).toContainEqual(expect.objectContaining({ type: 'turn_started', accepted: true, nativeTurnId: 'compact-turn' }));
});

it('cancels execution when its event consumer closes before native acknowledgement', async () => {
  mockNative.requestOverride = (_process, rpc) => rpc.method === 'turn/start';
  const session = createSession();
  const run = session.execute(request);
  const process = await mockNative.waitForRequest('turn/start');
  expect(session.getSnapshot().status).toBe('executing');
  await run.events[Symbol.asyncIterator]().return?.();
  expect(session.getSnapshot().status).toBe('idle');
  process.respond(process.requests.find(rpc => rpc.method === 'turn/start')!.id, { turn: { id: 'late-turn', status: 'inProgress', items: [] } });
});

it('preserves native tool IDs while steering and answering an unavailable workspace tool', async () => {
  mockNative.requestOverride = (process, rpc) => {
    if (rpc.method !== 'turn/steer') return false;
    process.respond(rpc.id, { turnId: 'turn-thread-1' });
    return true;
  };
  const session = createSession();
  const run = session.execute(request);
  const output = collect(run.events);
  const process = await mockNative.waitForRequest('turn/start');
  const scope = { threadId: 'thread-1', turnId: 'turn-thread-1' };
  process.notify('item/started', { ...scope, item: { type: 'commandExecution', id: 'tool-native', command: 'pwd', cwd: '/vault', status: 'inProgress' } });
  expect(await serverRequest('dynamic', 'item/tool/call', { ...scope, callId: 'dynamic-call', namespace: 'codex_app', tool: 'load_workspace_dependencies', arguments: {} })).toMatchObject({ success: false, contentItems: [expect.objectContaining({ type: 'inputText', text: expect.stringContaining('unavailable') })] });
  if (!isSteerableExecutionSession(session)) throw new Error('Codex must support steering');
  await expect(session.steer({ ...request, input: [{ type: 'text', text: 'steer' }] })).resolves.toBe(true);
  run.cancel();
  expect(await output).toContainEqual(expect.objectContaining({ type: 'tool_started', toolCallId: 'tool-native', toolScope: { kind: 'main' } }));
  expect(process.requests.find(rpc => rpc.method === 'turn/steer')!.params).toMatchObject({ threadId: 'thread-1', expectedTurnId: 'turn-thread-1' });
});

let sharedVault: DesktopVault;
beforeAll(async () => { sharedVault = await DesktopVault.create(); });
afterAll(async () => { await sharedVault.dispose(); });
