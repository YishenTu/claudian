// @test-ci {"native":true,"inputs":["tests/helpers/providers/opencode/OpencodeNativePeer.cjs"]}
import '@test/helpers/nativeProcessProbe';
import '@/providers';

import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { createForkTestEnvironment, type ForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';
import { writeOpencodeNativePeer } from '@test/helpers/providers/opencode/OpencodeNativePeer';
import { testDate } from '@test/helpers/testClock';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { OpencodeExecutionBackend } from '@/providers/opencode/execution/OpencodeExecutionBackend';
import { OpencodeConversationHistoryService } from '@/providers/opencode/history/OpencodeConversationHistoryService';
import { forkOpencodeHTTPSession } from '@/providers/opencode/history/OpencodeSessionFork';
import { OpencodeServerService } from '@/providers/opencode/http/OpencodeServerService';

describe('OpenCode v2 checkpoint forks', () => {
  let env: ForkTestEnvironment;
  let server: OpencodeServerService;
  let history: OpencodeConversationHistoryService;
  let backend: OpencodeExecutionBackend;
  let databasePath: string;
  let cliPath: string;
  const nativeMessages = [
    { id: 'z-user', type: 'user', text: 'Remember apples' },
    { id: 'y-assistant', type: 'assistant', content: [{ type: 'text', text: 'Apples remembered' }] },
    { id: 'x-idle', type: 'idle' },
    { id: 'b-user', type: 'user', text: 'Remember pears' },
    { id: 'a-assistant', type: 'assistant', content: [{ type: 'text', text: 'Pears remembered' }] },
  ].map((message, index) => ({ ...message, time: { created: testDate({ seconds: index }).getTime() } }));
  const state = () => JSON.parse(readFileSync(databasePath, 'utf8'));
  const context = () => ({
    ...createProviderHistoryPathContext(env.host.settings, 'opencode', env.root),
    environment: { ...process.env, OPENCODE_DB: databasePath },
  });

  beforeEach(async () => {
    env = await createForkTestEnvironment();
    server = new OpencodeServerService();
    const services = { serverService: server, dispose: () => server.dispose() };
    ProviderWorkspaceRegistry.register('opencode', { initialize: async () => services });
    await ProviderWorkspaceRegistry.ensureInitialized(env.host, 'opencode');
    history = new OpencodeConversationHistoryService({ getServerService: async () => server });
    backend = new OpencodeExecutionBackend(env.host.getRuntimeHost('opencode'), { serverService: server });
    databasePath = path.join(env.root, 'native.db');
    cliPath = path.join(env.root, 'opencode.cjs');
    writeOpencodeNativePeer(cliPath, { scenario: 'history', version: '2.0.18', historyFormat: 'checkpoint', pageSize: 2 });
    writeFileSync(databasePath, JSON.stringify({ sessions: { source: nativeMessages }, requests: [] }));
    env.host.settings.providerConfigs.opencode = { enabled: true, cliPathsByHost: { [getInstallationKey()]: cliPath }, environmentVariables: `OPENCODE_DB=${databasePath}` };
  });
  afterEach(async () => { await ProviderWorkspaceRegistry.disposeInitialized(); await env.dispose(); });

  async function openSource() {
    const conversation = await env.repository.create({ providerId: 'opencode' });
    await env.repository.update(conversation.id, { sessionId: 'source', providerState: { sessionId: 'source', databasePath } });
    const source = env.repository.getMetadataSync(conversation.id)!;
    const hydrated = await history.hydrateConversationHistory({ ...source, messages: [] }, env.root, context());
    // A failed read yields one diagnostic message; show its reason rather than failing later on a missing reply.
    expect(hydrated.messages?.map(message => message.content)).toEqual(['Remember apples', 'Apples remembered', 'Remember pears', 'Pears remembered']);
    await env.repository.update(source.id, hydrated);
    // The open session owns its transcript.
    return env.open(backend, { ...env.repository.getMetadataSync(source.id)!, messages: hydrated.messages! });
  }

  /** A fork's first send: execution creates the native fork through this seam before its first prompt. */
  async function sendFirst(forkSource: unknown): Promise<string> {
    const { sessionId, resumeAt } = forkSource as { sessionId: string; resumeAt: string };
    const lease = await server.acquire(cliPath, env.root, context().environment);
    try { return await forkOpencodeHTTPSession(lease, sessionId, resumeAt); } finally { await lease.dispose(); }
  }

  it.each([0, 1])('forks reply %i at the first send, and forks its inherited replies before a reload', async turn => {
    const source = await openSource();
    const child = await env.fork(source, source.conversation.messages[turn * 2 + 1], context());
    expect(child).toBeDefined();
    // The click creates no native session; the pending fork shows its source through the reply.
    expect(state().requests).toEqual([]);
    const pending = await history.hydrateConversationHistory(child!, env.root, context());
    const expected = turn === 0 ? ['Remember apples', 'Apples remembered'] : ['Remember apples', 'Apples remembered', 'Remember pears', 'Pears remembered'];
    expect(pending.messages?.map(message => message.content)).toEqual(expected);

    const childId = await sendFirst(child!.providerState?.forkSource);
    expect(state().requests).toEqual([turn === 0 ? { before: 'x-idle' } : {}]);
    expect(state().sessions.source).toEqual(nativeMessages);
    // Until it reloads, the bound fork's transcript keeps the source's ids for inherited replies.
    await env.repository.update(child!.id, { sessionId: childId, providerState: { sessionId: childId, databasePath }, messages: pending.messages });
    const bound = { ...env.repository.getMetadataSync(child!.id)!, messages: pending.messages! };
    expect(bound.messages[1].assistantMessageId).toBe('y-assistant');
    const nested = await env.fork(await env.open(backend, bound), bound.messages[1], context());
    expect(nested?.providerState?.forkSource).toEqual({ sessionId: childId, resumeAt: 'y-assistant' });
    const nestedHistory = await history.hydrateConversationHistory(nested!, env.root, context());
    expect(nestedHistory.messages?.map(message => message.content)).toEqual(['Remember apples', 'Apples remembered']);
    // Its first send forks the fork through its own copy of that reply.
    await sendFirst(nested!.providerState?.forkSource);
    expect(state().requests.at(-1)).toEqual(turn === 0 ? {} : { before: `${childId}-2` });
  });

  it('refuses at the first send a reply the fork did not inherit, creating no native child', async () => {
    const childId = await sendFirst({ sessionId: 'source', resumeAt: 'y-assistant' });
    // The fork copied the source before `x-idle`; a later source reply has no copy in it.
    await expect(sendFirst({ sessionId: childId, resumeAt: 'a-assistant' })).rejects.toThrow(/checkpoint not found/);
    await expect(sendFirst({ sessionId: 'source', resumeAt: 'missing' })).rejects.toThrow(/checkpoint not found/);
    expect(state().requests).toHaveLength(1);
  });
});
