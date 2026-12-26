import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { createOpencodeKernelLease } from '@test/helpers/providers/opencode/OpencodeKernelFixture';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';
import type { Mock } from 'vitest';

import type { ProviderInteractionPort, ProviderSessionConfig, ProviderSessionToolPort } from '@/core/execution';
import type { ProviderToolPolicy } from '@/core/execution';
import { invokeSessionTool, type SessionToolInvocation } from '@/core/session-tools/invokeSessionTool';
import { TOOL_BASH, TOOL_WEB_FETCH } from '@/core/tools/toolNames';
import { t } from '@/i18n/i18n';
import { OpencodeHTTPSessionKernel } from '@/providers/opencode/execution/OpencodeHTTPSessionKernel';
import type { OpencodeNativeOutput } from '@/providers/opencode/execution/OpencodeSessionContract';
import { OpencodeSessionPersistence } from '@/providers/opencode/execution/OpencodeSessionPersistence';
import { readOpencodeRevision } from '@/providers/opencode/history/OpencodeHistoryEvidence';
import type { OpencodeHTTPEvent } from '@/providers/opencode/http/OpencodeHTTPClient';



let resolveCaller: ((id: string) => SessionToolInvocation | undefined) | undefined;
let sessionConfig: { -readonly [K in keyof ProviderSessionConfig]: ProviderSessionConfig[K] };
let kernel: OpencodeHTTPSessionKernel;
let receive: (event: OpencodeHTTPEvent) => void;
let output: Array<{ event: OpencodeNativeOutput; session?: string }>;
let read: Mock;
let requests: string[];
let history: Record<string, unknown>[];
let metadata: Record<string, unknown>;
let server: ReturnType<typeof createOpencodeKernelLease>['lease'];
let bodies: unknown[];
let skills: () => Promise<unknown>;
const event = (type: string, data: Record<string, unknown> = {}) => receive({ type, data: {
  sessionID: 'ses_main', assistantMessageID: 'msg_main', id: 'tool_shell', ...data,
} });
function start(sessionID = 'ses_main', id = 'tool_shell') {
  event('session.tool.input.started', { sessionID, id, name: 'shell' });
  event('session.tool.called', { sessionID, id, input: { command: 'echo example' } });
  event('session.tool.progress', { sessionID, id, metadata: { shellID: `sh_${id}` } });
}
const previews = () => output.flatMap(({ event }) => event.type === 'tool_output' ? [event.content] : []);

beforeEach(async () => {
  const { host } = await createProviderHostFixture({ overrides: { getResolvedProviderCliPath: async () => '/opencode' } });
  vi.useFakeTimers();
  output = []; requests = []; bodies = [];
  skills = async () => ({ data: [] });
  read = vi.fn().mockResolvedValue({ data: { output: '', cursor: 0, size: 0, truncated: false } });
  const { lease, service } = createOpencodeKernelLease('/workspace/opencode.db');
  server = lease;
  history = [];
  metadata = { time: { updated: 1 } };
  vi.mocked(lease.subscribe).mockImplementation(async (callback, _error, _interactive, resolver) => { receive = callback; resolveCaller = resolver; });
  vi.mocked(lease.request).mockImplementation(async (route: string, options?: { body?: unknown }) => {
      requests.push(route);
      if (options?.body !== undefined) bodies.push(options.body);
      if (route.startsWith('/api/session/ses_main/message?')) {
        const params = new URL(route, 'http://localhost').searchParams;
        const start = Number(params.get('cursor'));
        const end = start + Number(params.get('limit'));
        return { data: history.slice().reverse().slice(start, end), cursor: { next: end < history.length ? String(end) : null } };
      }
      if (route === '/api/session/ses_main') return { data: { id: 'ses_main', ...metadata } };
      if (route.endsWith('/prompt')) return { data: { id: (options?.body as { id: string }).id } };
      if (route === '/api/skill') return skills();
      if (route.startsWith('/api/shell/')) return read(route, options);
      if (route === '/api/model') return { data: [{ id: 'model', providerID: 'test', enabled: true }, { id: {}, providerID: 'test', enabled: true }] };
      if (route === '/api/command') return { data: [] };
      return { data: { id: 'ses_main' } };
    });
  const config: typeof sessionConfig = { workingDirectory: '/workspace', lifecycle: 'persistent', nativePersistence: 'provider-default', interactionPort: { dismissInteraction: vi.fn(), requestApproval: vi.fn(() => { throw new Error('Unexpected approval'); }), askUserQuestion: vi.fn(() => { throw new Error('Unexpected question'); }) } };
  sessionConfig = config;
  kernel = new OpencodeHTTPSessionKernel({ config, host: host.getRuntimeHost('opencode'), sessionInstanceId: 'kernel', getActiveTurnId: () => 'turn',
    onNativeOutput: (event: OpencodeNativeOutput, session?: string) => output.push({ event, session }), onNativeTurn: vi.fn(), onClosed: vi.fn(),
  }, service, new OpencodeSessionPersistence(config));
  await kernel.connect({ profile: 'managed', systemPrompt: '' });
  await kernel.openSession();
});

afterEach(async () => { await kernel.dispose(); vi.useRealTimers(); });

it('checks title, streamed edits, mixed inputs and shell reports against the same native kernel', async () => {
  const check = kernel.beginNativeHistoryCheck();
  const sample = async () => (await readOpencodeRevision(server, 'ses_main'))!;
  const initial = await sample();
  const prompt = kernel.prompt('ses_main', { text: 'Run', files: [], userTextLength: 3 });
  await vi.advanceTimersByTimeAsync(0);
  event('session.execution.started');
  const submitted = (bodies.at(-1) as { id: string }).id;
  event('session.inbox.delivered', { inboxID: submitted });
  event('session.step.started');
  start();
  event('session.tool.success', { metadata: { shellID: 'sh_tool_shell', status: 'running' } });
  const steering = kernel.steer('ses_main', { text: 'More', files: [], userTextLength: 4 });
  await vi.advanceTimersByTimeAsync(0);
  const steer = (bodies.at(-1) as { id: string }).id;
  event('session.inbox.delivered', { inboxID: steer });
  expect(await steering).toBe(true);
  event('session.execution.succeeded');
  await prompt;
  history.push({ id: 'model', type: 'model-switched' }, { id: submitted, type: 'user' },
    { id: steer, type: 'user' }, { id: 'msg_main', type: 'assistant' }, { id: 'idle', type: 'idle' });
  const completed = await sample();
  metadata = { title: 'New title', time: { updated: 2 } };
  const titled = await sample();
  expect(await check.classify(initial, completed)).toBe('local');
  expect(await check.classify(completed, titled)).toBe('local');
  history[3].content = [{ type: 'text', text: 'edited' }];
  expect(await check.classify(completed, await sample())).toBe('external');
  delete history[3].content;
  history.splice(2, 0, { id: 'other', type: 'user' }, { id: 'unknown', type: 'extension' });
  expect(await check.classify(initial, await sample(), { kind: 'automatic' })).toBe('external');
  history.splice(2, 2);
  history.push({ id: 'report', type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_tool_shell', jobID: 'sh_tool_shell' } });
  const report = await sample();
  expect(await check.classify(titled, report)).toBe('pending');
  event('session.inbox.enqueued', { inboxID: 'report', item: { type: 'synthetic', payload: history.at(-1) } });
  event('session.execution.started');
  event('session.inbox.delivered', { inboxID: 'report' });
  event('session.step.started', { assistantMessageID: 'answer' });
  event('session.tool.input.started', { name: 'shell', assistantMessageID: 'answer' });
  event('session.tool.success', { assistantMessageID: 'answer', metadata: { shellID: 'followup', status: 'running' } });
  event('session.execution.succeeded');
  history.push({ id: 'answer', type: 'assistant' }, { id: 'finished', type: 'idle' });
  expect(await check.classify(titled, await sample())).toBe('local');
  expect(await check.classify(report, await sample())).toBe('external');
  // A replay of the server's own job must not conceal a foreign assistant followed by a known one.
  history.splice(-2, 0, { id: 'foreign-assistant', type: 'assistant' });
  expect(await check.classify(titled, await sample())).toBe('external');
  history.splice(-3, 1);
  const afterReply = await sample();
  history.push({ id: 'next', type: 'synthetic', metadata: { source: 'shell', shellID: 'followup' } });
  expect(await check.classify(afterReply, await sample())).toBe('pending');
  event('session.execution.started');
  event('session.inbox.delivered', { inboxID: 'peer-prompt' });
  event('session.step.started', { assistantMessageID: 'peer-answer' });
  event('session.tool.input.started', { name: 'shell', assistantMessageID: 'peer-answer' });
  event('session.tool.success', { assistantMessageID: 'peer-answer', metadata: { shellID: 'another', status: 'running' } });
  event('session.execution.succeeded');
  history.push({ id: 'outside', type: 'synthetic', metadata: { source: 'shell', shellID: 'another' } });
  expect(await check.classify(titled, await sample())).toBe('external');
  check.dispose();
});

it('leaves a command that only updated session metadata unattributed without ignoring idle changes', async () => {
  const check = kernel.beginNativeHistoryCheck();
  const sample = async () => (await readOpencodeRevision(server, 'ses_main'))!;
  const before = await sample();
  metadata = { time: { updated: 2 } };
  const after = await sample();
  expect(await check.classify(before, after)).toBe('external');
  expect(await check.classify(before, after, { kind: 'turn', turnId: 'command' })).toBe('unknown');
  check.dispose();
});

it('reads OpenCode pages back from the sampled head and bounds a missing anchor', async () => {
  const sample = async () => (await readOpencodeRevision(server, 'ses_main'))!;
  const check = kernel.beginNativeHistoryCheck();
  history.push({ type: 'idle', id: 'before' });
  const before = await sample();
  const prompt = kernel.prompt('ses_main', { text: 'Run', files: [], userTextLength: 3 });
  await vi.advanceTimersByTimeAsync(0);
  event('session.execution.started');
  const user = (bodies.at(-1) as { id: string }).id;
  event('session.inbox.delivered', { inboxID: user });
  history.push({ type: 'user', id: user });
  for (let i = 0; i < 24; i++) {
    event('session.step.started', { assistantMessageID: 'step-' + i });
    history.push({ type: 'assistant', id: 'step-' + i });
  }
  event('session.execution.succeeded');
  await prompt;
  history.push({ type: 'idle', id: 'local' });
  const owned = await sample();
  history.push({ type: 'user', id: 'later' });
  expect(await check.classify(before, owned)).toBe('local');
  expect(await check.classify(before, await sample())).toBe('external');
  history.splice(1, 0, { type: 'user', id: 'hidden' });
  expect(await check.classify(before, owned)).toBe('external');
  history.splice(0, 2);
  expect(await check.classify(before, owned)).toBe('external');
  history.push(...Array.from({ length: 1100 }, (_, i) => ({ type: 'model-switched', id: 'model-' + i })));
  expect(await check.classify(before, await sample())).toBe('unknown');
  check.dispose();
});

it('reads native shell deltas by byte cursor before completion, once per tool', async () => {
  read.mockResolvedValueOnce({ data: { output: '你', cursor: 3, size: 3, truncated: false } })
    .mockResolvedValueOnce({ data: { output: '好', cursor: 6, size: 6, truncated: false } });
  start();
  event('session.tool.progress', { metadata: { shellID: 'sh_tool_shell' } });
  await vi.advanceTimersByTimeAsync(150);
  expect(previews().join('')).toBe('你好');
  expect(output.some(({ event }) => event.type === 'tool_completed')).toBe(false);
  const routes = requests.filter(route => route.startsWith('/api/shell/'));
  expect(routes[0]).toContain('cursor=0');
  expect(routes[1]).toContain('cursor=3');
  expect(routes.every(route => route.includes('limit=65536'))).toBe(true);
  event('session.tool.success', { content: [{ text: '你好 final' }] });
  const calls = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(calls);
});

it.each(['tool completion', 'turn completion', 'cancel', 'dispose'])(
  'discards an in-flight preview after %s', async ending => {
    let resolve!: (data: unknown) => void;
    read.mockImplementation(() => new Promise(done => { resolve = done; }));
    start();
    await Promise.resolve();
    if (ending === 'tool completion') event('session.tool.success', { content: [{ text: 'final' }] });
    if (ending === 'turn completion') event('session.execution.succeeded');
    if (ending === 'cancel') kernel.cancel('ses_main');
    if (ending === 'dispose') await kernel.dispose();
    expect(read).toHaveBeenCalledTimes(1);
    resolve({ data: { output: 'late', cursor: 4, size: 4, truncated: false } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(previews()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  },
);

it('isolates other sessions and keeps an owned background child streaming after its parent finishes', async () => {
  start('ses_other');
  expect(read).not.toHaveBeenCalled();
  event('session.tool.input.started', { id: 'spawn', name: 'subagent' });
  event('session.tool.called', { id: 'spawn', input: { background: true } });
  event('session.tool.progress', { id: 'spawn', metadata: { sessionID: 'ses_child' } });
  read.mockResolvedValueOnce({ data: { output: 'child', cursor: 5, size: 5, truncated: false } });
  start('ses_child');
  event('session.execution.succeeded');
  await vi.advanceTimersByTimeAsync(1);
  expect(previews()).toEqual(['child']);
  expect(output.find(({ event }) => event.type === 'tool_output')).toMatchObject({ session: 'ses_child', event: {
    toolCallId: 'ses_child:tool_shell', toolScope: { kind: 'subagent', subagentId: 'spawn' },
  } });
  event('session.execution.succeeded', { sessionID: 'ses_child' });
  const count = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(count);
});

it('normalizes cumulative metadata and freezes non-prefix updates until the final result', () => {
  event('session.tool.input.started', { name: 'custom' });
  for (const text of ['a', 'ab', 'ab', 'abc', 'reset', 'reset!']) {
    event('session.tool.progress', { metadata: { output: text } });
  }
  expect(previews().join('')).toBe('abc');
  event('session.tool.success', { content: [{ text: 'reset!' }] });
  expect(output.at(-1)?.event).toMatchObject({ type: 'tool_completed', content: 'reset!' });
});

it('treats preview failure as best effort and bounds retained live output', async () => {
  read.mockRejectedValueOnce(new Error('shell no longer available'));
  start();
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(1);
  event('session.tool.success', { content: [{ text: 'final' }] });
  expect(output.at(-1)?.event).toMatchObject({ type: 'tool_completed', content: 'final' });
  read.mockResolvedValue({ data: { output: 'bounded', cursor: 1024 * 1024, size: 1024 * 1024, truncated: true } });
  start('ses_main', 'second');
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(2);
});

it('blocks queued preview admission after cancellation without stopping a peer child or a later run', async () => {
  event('session.tool.input.started', { id: 'spawn', name: 'subagent' });
  event('session.tool.called', { id: 'spawn', input: { background: true } });
  event('session.tool.progress', { id: 'spawn', metadata: { sessionID: 'ses_child' } });
  kernel.cancel('ses_main');
  // A queued start may arrive before the interrupt's terminal event.
  event('session.execution.started');
  start('ses_main', 'queued');
  event('session.tool.progress', { id: 'queued', metadata: { output: 'cancelled snapshot' } });
  await vi.advanceTimersByTimeAsync(1);
  expect(read).not.toHaveBeenCalled();
  expect(previews()).toEqual([]);

  read.mockResolvedValueOnce({ data: { output: 'child', cursor: 5 } });
  start('ses_child', 'child-tool');
  await vi.advanceTimersByTimeAsync(1);
  expect(previews()).toEqual(['child']);
  event('session.tool.success', { sessionID: 'ses_child', id: 'child-tool', content: [{ text: 'child final' }] });

  event('session.execution.interrupted');
  start('ses_main', 'late');
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  event('session.execution.started');
  read.mockResolvedValueOnce({ data: { output: 'new run', cursor: 7 } });
  start('ses_main', 'new');
  await vi.advanceTimersByTimeAsync(1);
  expect(previews()).toEqual(['child', 'new run']);
});

it('opens sessions with usable native models, labeled by ID when the name is missing', async () => {
  const session = await kernel.openSession();
  expect(session.models).toEqual([{ rawId: 'test/model', providerID: 'test', id: 'model', label: 'test/model', variants: [], contextWindow: 0 }]);
});

it('ignores malformed native stream identities without losing valid text or tool output', () => {
  event('session.text.delta', { assistantMessageID: {}, ordinal: 0, delta: 'Invalid message' });
  event('session.text.delta', { ordinal: {}, delta: 'Invalid ordinal' });
  event('session.tool.input.started', { id: {}, name: 'custom' });
  event('session.tool.called', { id: {}, input: {} });
  event('session.text.delta', { ordinal: 0, delta: 'Valid ' });
  event('session.text.ended', { ordinal: 0, text: 'Valid text' });
  event('session.tool.input.started', { name: 'custom' });
  event('session.tool.called', { input: {} });
  expect(output.map(({ event }) => event)).toEqual([
    { type: 'text_delta', text: 'Valid ' },
    { type: 'text_delta', text: 'text' },
    expect.objectContaining({ type: 'tool_started', toolCallId: 'tool_shell' }),
  ]);
});

it('admits steers in submission order while a skill lookup is pending', async () => {
  let release!: () => void;
  // Disposal settles the open run and undelivered steers.
  void kernel.prompt('ses_main', { text: 'work', files: [], userTextLength: 4 }).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  skills = () => new Promise(resolve => { release = () => resolve({ data: [{ id: 'writing' }] }); });
  const first = 'Use /writing';
  void kernel.steer('ses_main', { text: first, files: [], userTextLength: first.length }).catch(() => undefined);
  void kernel.steer('ses_main', { text: 'Then this', files: [], userTextLength: 9 }).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  release();
  await vi.advanceTimersByTimeAsync(0);
  const steers = bodies.filter((body): body is { text: string } => (body as { delivery?: string }).delivery === 'steer');
  expect(steers.map(body => body.text)).toEqual([first, 'Then this']);
  expect(steers[0]).toMatchObject({ skills: [{ id: 'writing', mention: { start: 4, end: 12, text: '/writing' } }] });
});

it('keeps later steers behind an earlier pending lookup when a middle lookup fails', async () => {
  const lookups: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  void kernel.prompt('ses_main', { text: 'work', files: [], userTextLength: 4 }).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  skills = () => new Promise((resolve, reject) => { lookups.push({ resolve, reject }); });
  const steer = (text: string) =>
    kernel.steer('ses_main', { text, files: [], userTextLength: text.length }).catch(() => undefined);
  void steer('First /writing');
  void steer('Second /writing');
  await vi.advanceTimersByTimeAsync(0);
  lookups[1].reject(new Error('lookup failed'));
  await vi.advanceTimersByTimeAsync(0);
  void steer('Third');
  await vi.advanceTimersByTimeAsync(0);
  lookups[0].resolve({ data: [{ id: 'writing' }] });
  await vi.advanceTimersByTimeAsync(0);
  const steers = bodies.filter((body): body is { text: string } => (body as { delivery?: string }).delivery === 'steer');
  expect(steers.map(body => body.text)).toEqual(['First /writing', 'Third']);
});


const callSessionTool = async (id = 'ses_main') => invokeSessionTool('claudian_list_destinations', {},
  resolveCaller?.(id) ?? {port:undefined,toolPolicy:undefined,signal:new AbortController().signal});
const startToolRun = async (policy: ProviderToolPolicy = {kind:'provider-default'}) => {
  // The third parameter is the captured execution request, forwarded only by the HTTP path.
  const completion = kernel.prompt('ses_main', {text:'work',files:[],userTextLength:4}, {toolPolicy:policy,signal:new AbortController().signal,autoApprove:false});
  void completion.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  event('session.execution.started');
  return {completion};
};
it.each<ProviderToolPolicy>([{kind:'provider-default'},{kind:'read-only'},{kind:'passive'}])('dispatches session tools with the owning policy %j', async policy => {
  const list = vi.fn<ProviderSessionToolPort['list']>().mockResolvedValue({ sessions: [] });
  sessionConfig.sessionTools = { ...unconfiguredSessionTools, list };
  const {completion} = await startToolRun(policy);
  const allowed = policy.kind === 'provider-default';
  expect((await callSessionTool()).isError).toBe(!allowed);
  expect(list).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect((await callSessionTool('unknown')).isError).toBe(true);
  event('session.execution.succeeded'); await completion;
});
it('denies an unbound caller and pins child calls to the original run through settlement and a later turn', async () => {
  const unbound = await startToolRun();
  expect((await callSessionTool()).isError).toBe(true);
  event('session.execution.succeeded'); await unbound.completion;
  const list = vi.fn<ProviderSessionToolPort['list']>().mockResolvedValue({ sessions: [] });
  sessionConfig.sessionTools = { ...unconfiguredSessionTools, list };
  const first = await startToolRun();
  event('session.tool.input.started',{id:'spawn',name:'subagent'});
  event('session.tool.called',{id:'spawn',input:{background:true}});
  event('session.tool.progress',{id:'spawn',metadata:{sessionID:'child'}});
  expect((await callSessionTool('child')).isError).toBe(false);
  const signal = list.mock.calls[0][1] as AbortSignal;
  event('session.execution.succeeded'); await first.completion;
  expect(signal.aborted).toBe(true);
  const second = await startToolRun();
  expect((await callSessionTool('child')).isError).toBe(true);
  expect((await callSessionTool()).isError).toBe(false);
  const nextSignal = list.mock.calls[1][1] as AbortSignal;
  kernel.cancel('ses_main');
  expect(nextSignal.aborted).toBe(true);
  expect((await callSessionTool()).isError).toBe(true);
  event('session.execution.interrupted'); await second.completion;
});
// Sessions saved before the tools moved to MCP hold the bare name.
it.each(['claudian_sessions_claudian_send_message', 'claudian_send_message'])('normalizes the native session tool %s in live output without losing the raw name', rawName => {
  event('session.tool.input.started',{name:rawName});
  event('session.tool.called',{input:{text:'hello'}});
  expect(output.at(-1)?.event).toMatchObject({type:'tool_started',name:'claudian_send_message',providerPayload:{rawName}});
});

it.each(['cancel', 'completion', 'failure'])('aborts an in-flight child session-tool call on child %s without cancelling the parent', async ending => {
  const list = vi.fn<ProviderSessionToolPort['list']>().mockResolvedValue({ sessions: [] });
  sessionConfig.sessionTools = { ...unconfiguredSessionTools, list };
  const { completion } = await startToolRun();
  event('session.tool.input.started', { id: 'spawn', name: 'subagent' });
  event('session.tool.called', { id: 'spawn', input: {} });
  event('session.tool.progress', { id: 'spawn', metadata: { sessionID: 'child' } });
  expect((await callSessionTool('child')).isError).toBe(false);
  const signal = list.mock.calls[0][1] as AbortSignal;
  if (ending === 'cancel') kernel.cancel('child');
  else event(ending === 'completion' ? 'session.execution.succeeded' : 'session.execution.failed', { sessionID: 'child' });
  expect(signal.aborted).toBe(true);
  expect((await callSessionTool('child')).isError).toBe(true);
  expect((await callSessionTool()).isError).toBe(false);
  event('session.execution.succeeded');
  await completion;
});

it('auto-approves native session-tool permission requests without opening approval UI', async () => {
  sessionConfig.interactionPort.requestApproval = vi.fn().mockResolvedValue({ interactionId: 'tool_shell', value: 'Deny' });
  event('permission.asked', { action: 'claudian_sessions_claudian_send_message', resources: ['*'] });
  await vi.advanceTimersByTimeAsync(0);
  expect(sessionConfig.interactionPort.requestApproval).not.toHaveBeenCalled();
  expect(requests).toContain('/api/session/ses_main/permission/tool_shell/reply');
  expect(bodies).toContainEqual({ decision: 'once' });
});

const askPermission = async (data: Record<string, unknown>, value: string | null = 'Deny') => {
  const requestApproval = vi.fn<ProviderInteractionPort['requestApproval']>().mockResolvedValue({ interactionId: 'per_ask', value });
  sessionConfig.interactionPort.requestApproval = requestApproval;
  event('permission.asked', { id: 'per_ask', ...data });
  await vi.advanceTimersByTimeAsync(0);
  expect(requestApproval).toHaveBeenCalledOnce();
  return requestApproval.mock.calls[0][0];
};

it.each([
  ['Allow once', 'once'], ['Always allow', 'always'], ['Deny', 'reject'], [null, 'reject'],
] as const)('offers the native permission choices with the patterns Always allow saves, replying %s as %s', async (value, reply) => {
  const request = await askPermission({
    action: 'shell', resources: ['git status --short'], save: ['git status *', 'git diff *'],
    metadata: { command: 'git status --short', resources: 'from metadata' },
  }, value);
  expect(request).toMatchObject({ toolName: TOOL_BASH, input: { command: 'git status --short', resources: ['git status --short'] } });
  // Native order and the stable values external scripts answer with.
  expect(request.decisionOptions?.map(option => [option.value, option.decision])).toEqual([
    ['Allow once', 'allow'], ['Always allow', 'allow-always'], ['Deny', 'deny'],
  ]);
  const always = request.decisionOptions?.[1].description;
  expect(always).toEqual(expect.stringContaining('git status *'));
  expect(always).toEqual(expect.stringContaining('git diff *'));
  expect(request.decisionOptions?.filter(option => option.description)).toHaveLength(1);
  expect(requests.at(-1)).toBe('/api/session/ses_main/permission/per_ask/reply');
  expect(bodies.at(-1)).toEqual({ decision: reply });
});

it('names the native action an unrestricted Always allow saves for the project', async () => {
  const request = await askPermission({ action: 'webfetch', resources: ['https://example.com'], save: ['*'] });
  expect(request.toolName).toBe(TOOL_WEB_FETCH);
  // The saved rule is keyed on the raw native action, not the normalized tool name.
  expect(request.decisionOptions?.[1]).toMatchObject({ value: 'Always allow', description: expect.stringContaining('webfetch') });
});

it('omits Always allow when the native request saves nothing, since native always then allows only once', async () => {
  // A reply naming the omitted option is not one of the offered choices, so it rejects.
  const request = await askPermission({ action: 'external_directory', resources: ['/outside/*'] }, 'Always allow');
  expect(request.decisionOptions.map(option => option.value)).toEqual(['Allow once', 'Deny']);
  expect(bodies.at(-1)).toEqual({ decision: 'reject' });
});

it('describes a permission request without a native action through translated text', async () => {
  const request = await askPermission({ resources: ['/outside/*'] });
  expect(request.description).toBe(t('chat.approval.permissionReason', { reason: '/outside/*' }));
});
