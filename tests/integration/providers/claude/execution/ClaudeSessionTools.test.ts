import * as sdkModule from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { deferred } from '@test/helpers/async';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { unconfiguredSessionTools } from '@test/helpers/sessionToolPort';

import type { ProviderExecutionRequest, ProviderSessionConfig, ProviderSessionToolPort } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { SessionToolMCPServer } from '@/core/session-tools/sessionToolMCP';
import { ClaudeExecutionSession } from '@/providers/claude/execution/ClaudeExecutionSession';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

let vault: DesktopVault;
beforeAll(async () => { vault = await DesktopVault.create(); });
afterAll(async () => { await vault.dispose(); });

const sdk = sdkModule as unknown as {
  getLastOptions(): sdkModule.Options | undefined;
  resetMockMessages(): void;
  setMockMessages(messages: unknown[], options?: { appendResult: boolean }): void;
};
const nativeName = 'mcp__claudian_sessions__claudian_list_destinations';
const result = { type: 'result', subtype: 'success' };
function request(toolPolicy: ProviderExecutionRequest['toolPolicy'] = { kind: 'provider-default' }): ProviderExecutionRequest {
  return {
    input: [{ type: 'text', text: 'Hello' }],
    configuration: { model: 'claude-sonnet-4-5', systemInstructions: { kind: 'main-agent' as const, instructions: 'Main Agent prompt.' } },
    toolPolicy, signal: new AbortController().signal,
  };
}
async function session(port?: ProviderSessionToolPort, lifecycle: ProviderSessionConfig['lifecycle'] = 'persistent') {
  const { host } = await createProviderHostFixture({ vault,
    beforePersist: () => { throw new Error('Unexpected write in a read-only host fixture'); },
    settings: {
      providerConfigs: { claude: claudeCatalogFixture(['claude-sonnet-4-5']) },
      model: 'claude-sonnet-4-5', permissionMode: 'manual', systemPrompt: '', userName: '',
    },
    overrides: { getResolvedProviderCliPath: async () => '/bin/claude' },
  });
  return new ClaudeExecutionSession(host.getRuntimeHost('claude'), {
    lifecycle, nativePersistence: 'enabled', workingDirectory: '/vault', sessionTools: port,
    interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() },
  });
}
async function drain(events: AsyncIterable<unknown>) {
  for await (const event of events) {
    expect(event).not.toMatchObject({ type: 'execution_error' });
  }
}
function tool(id: string, parent: string | null = null) {
  return { type: 'assistant', parent_tool_use_id: parent, message: { id: `msg-${id}`, content: [
    { type: 'tool_use', id, name: nativeName, input: {} },
  ] } };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('Expected native boundary was not reached');
}
async function connect() {
  const server = sdk.getLastOptions()?.mcpServers?.claudian_sessions;
  expect(server).toMatchObject({ type: 'sdk', name: 'claudian_sessions', timeout: expect.any(Number), disableAutoBackground: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await (server as unknown as { instance: SessionToolMCPServer }).instance.connect(serverTransport);
  const client = new Client({ name: 'claude-session-tools-test', version: '1' });
  await client.connect(clientTransport);
  return client;
}
function call(client: Client, id: string) {
  return client.callTool({ name: 'claudian_list_destinations', arguments: {}, _meta: { 'claudecode/toolUseId': id } });
}

describe('Claude session tools', () => {
  beforeEach(() => sdk.resetMockMessages());

  it.each(['persistent', 'ephemeral'] as const)('attaches only with a port and creates fresh servers for %s queries', async lifecycle => {
    const unbound = await session(undefined, lifecycle);
    await drain(unbound.execute(request()).events);
    expect(sdk.getLastOptions()?.mcpServers).toBeUndefined();
    await unbound.dispose();
    const bound = await session({ ...unconfiguredSessionTools, list: async () => ({ sessions: [] }) }, lifecycle);
    try {
      await drain(bound.execute(request()).events);
      const first = sdk.getLastOptions()?.mcpServers?.claudian_sessions;
      // Session tools join the user's own MCP servers instead of replacing them.
      expect(sdk.getLastOptions()).not.toHaveProperty('strictMcpConfig');
      const client = await connect();
      const tools = (await client.listTools()).tools;
      expect(tools.map(t => t.name)).toEqual(['claudian_list_destinations', 'claudian_send_message', 'claudian_read_session', 'claudian_list_profiles', 'claudian_create_session', 'claudian_list_tasks', 'claudian_manage_task', 'claudian_context', 'claudian_inbox']);
      expect(tools.every(t => t._meta?.['anthropic/alwaysLoad'] === true)).toBe(true);
      expect(await client.callTool({ name: 'claudian_list_destinations', arguments: {} })).toMatchObject({ isError: true });
      await client.close();
      await drain(bound.execute(request()).events);
      expect(sdk.getLastOptions()?.mcpServers?.claudian_sessions === first).toBe(lifecycle === 'persistent');
      // Different instructions force a new persistent query too.
      const next = request();
      await drain(bound.execute({ ...next, configuration: { ...next.configuration, systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Changed' } } }).events);
      expect(sdk.getLastOptions()?.mcpServers?.claudian_sessions).not.toBe(first);
    } finally { await bound.dispose(); }
  });

  it.each([
    { kind: 'provider-default' }, { kind: 'passive' }, { kind: 'read-only' },
  ] satisfies ProviderExecutionRequest['toolPolicy'][])('checks $kind policy when the native tool actually calls', async policy => {
    const end = deferred<unknown>();
    sdk.setMockMessages([tool('call'), end.promise], { appendResult: false });
    const list = vi.fn(async () => ({ sessions: [] }));
    const bound = await session({ ...unconfiguredSessionTools, list });
    const run = bound.execute(request(policy));
    const outputs: unknown[] = [];
    const consume = (async () => { for await (const event of run.events) outputs.push(event); })();
    let client: Client | undefined;
    try {
      await until(() => outputs.some(event => (event as { type: string }).type === 'tool_started'));
      client = await connect();
      const response = await call(client, 'call');
      const allowed = policy.kind === 'provider-default';
      expect(response.isError).toBe(!allowed);
      expect(list).toHaveBeenCalledTimes(allowed ? 1 : 0);
    } finally {
      end.resolve(result);
      await consume;
      await client?.close();
      await bound.dispose();
    }
  });

  it('correlates an MCP control call that overtakes its native tool-start output', async () => {
    const start = deferred<unknown>();
    const end = deferred<unknown>();
    sdk.setMockMessages([start.promise, end.promise], { appendResult: false });
    const list = vi.fn(async () => ({ sessions: [] }));
    const bound = await session({ ...unconfiguredSessionTools, list });
    const consume = drain(bound.execute(request()).events);
    let client: Client | undefined;
    try {
      await until(() => Boolean(sdk.getLastOptions()));
      client = await connect();
      const pending = call(client, 'overtaking-call');
      // MCP dispatch runs before the delayed iterator output, as in the real SDK.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(list).not.toHaveBeenCalled();
      start.resolve(tool('overtaking-call'));
      expect(await pending).toMatchObject({ isError: false });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      start.resolve(null); end.resolve(result); await consume;
      await client?.close(); await bound.dispose();
    }
  });

  it('routes send arguments and native cancellation through the caller port', async () => {
    const end = deferred<unknown>();
    const sendTool = tool('send');
    sendTool.message.content[0].name = 'mcp__claudian_sessions__claudian_send_message';
    sdk.setMockMessages([sendTool, end.promise], { appendResult: false });
    const entered = deferred<AbortSignal>();
    const send = vi.fn((_args, signal: AbortSignal) => {
      entered.resolve(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      });
    });
    const bound = await session({ ...unconfiguredSessionTools, list: vi.fn(), send });
    const outputs: unknown[] = [];
    const run = bound.execute(request());
    const consume = (async () => { for await (const event of run.events) outputs.push(event); })();
    let client: Client | undefined;
    try {
      await until(() => outputs.some(event => (event as { type: string }).type === 'tool_started'));
      client = await connect();
      const nativeAbort = new AbortController();
      const pending = client.callTool({
        name: 'claudian_send_message', arguments: { sessionId: 'recipient', text: 'Hello' },
        _meta: { 'claudecode/toolUseId': 'send' },
      }, undefined, { signal: nativeAbort.signal });
      const outcome = pending.then(value => ({ value }), error => ({ error }));
      const signal = await entered.promise;
      expect(send).toHaveBeenCalledWith({ sessionId: 'recipient', text: 'Hello' }, signal);
      nativeAbort.abort();
      expect(await outcome).toHaveProperty('error');
      await until(() => signal.aborted);
      expect(signal.aborted).toBe(true);
    } finally {
      end.resolve(result); await consume;
      await client?.close(); await bound.dispose();
    }
  });

  it.each(['complete', 'interrupt', 'release'] as const)('revokes original call ownership on %s and never lends a newer run to late children', async finish => {
    const end = deferred<unknown>();
    sdk.setMockMessages([tool('old'), end.promise], { appendResult: false });
    const signals: AbortSignal[] = [];
    const list = vi.fn((_args: unknown, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      });
    });
    const bound = await session({ ...unconfiguredSessionTools, list });
    const run = bound.execute(request());
    const outputs: unknown[] = [];
    const consume = (async () => { for await (const event of run.events) outputs.push(event); })();
    let client: Client | undefined;
    const nextEnd = deferred<unknown>();
    try {
      await until(() => outputs.some(event => (event as { type: string }).type === 'tool_started'));
      client = await connect();
      const pending = call(client, 'old');
      await until(() => signals.length === 1);
      if (finish === 'interrupt') bound.cancel();
      if (finish === 'release') {
        end.resolve(result);
        await bound.dispose();
      } else end.resolve(result);
      await consume;
      expect(signals[0].aborted).toBe(true);
      expect(await pending).toMatchObject({ isError: true });
      if (finish === 'release') return;
      sdk.setMockMessages([tool('late-child', 'old'), tool('old'), tool('new'), nextEnd.promise], { appendResult: false });
      const next = bound.execute(request());
      const nextOutputs: unknown[] = [];
      const nextConsume = (async () => { for await (const event of next.events) nextOutputs.push(event); })();
      await until(() => nextOutputs.some(event => (event as { toolCallId?: string }).toolCallId === 'new'));
      expect(await call(client, 'old')).toMatchObject({ isError: true });
      expect(await call(client, 'late-child')).toMatchObject({ isError: true });
      const newPending = call(client, 'new');
      await until(() => signals.length === 2);
      expect(signals[1].aborted).toBe(false);
      nextEnd.resolve(result);
      await nextConsume;
      expect(signals[1].aborted).toBe(true);
      expect(await newPending).toMatchObject({ isError: true });
    } finally {
      end.resolve(result); nextEnd.resolve(result);
      await client?.close(); await bound.dispose();
    }
  });

  it.each([
    { launchPolicy: { kind: 'provider-default' as const }, allowed: true },
    { launchPolicy: { kind: 'read-only' as const }, allowed: false },
  ])('lets a live background subagent run session tools on the same query after its launching turn ends under $launchPolicy.kind policy', async ({ launchPolicy, allowed }) => {
    const launchResult = deferred<unknown>();
    const afterIdleTool = deferred<unknown>();
    const dropFromLevel = deferred<unknown>();
    const keepOpen = deferred<unknown>();
    sdk.setMockMessages([
      { type: 'assistant', parent_tool_use_id: null, message: { id: 'launch', content: [
        { type: 'tool_use', id: 'spawn', name: 'Agent', input: { prompt: 'Work', run_in_background: true } },
      ] } },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1',
        tasks: [{ task_id: 'agent', run_id: 'run-1', task_type: 'local_agent', description: 'Work' }] },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', task_id: 'agent', run_id: 'run-1',
        tool_use_id: 'spawn', task_type: 'local_agent', description: 'Work', is_backgrounded: true },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'spawn', content: 'Launched' }] } },
      launchResult.promise,
      afterIdleTool.promise,
      dropFromLevel.promise,
      keepOpen.promise,
    ], { appendResult: false });
    const list = vi.fn(async () => ({ sessions: [] }));
    const bound = await session({ ...unconfiguredSessionTools, list });
    const sessionEvents: unknown[] = [];
    bound.onEvent(event => sessionEvents.push(event));
    let client: Client | undefined;
    try {
      const launchConsume = drain(bound.execute(request(launchPolicy)).events);
      launchResult.resolve(result);
      await launchConsume;
      const firstServer = sdk.getLastOptions()?.mcpServers?.claudian_sessions;
      client = await connect();

      // Run a background subagent session tool on the SAME live persistent query after Turn 1 completes.
      afterIdleTool.resolve(tool('bg-session-tool', 'spawn'));
      await until(() => sessionEvents.some(event => (event as { toolCallId?: string }).toolCallId === 'bg-session-tool'));
      expect(sdk.getLastOptions()?.mcpServers?.claudian_sessions).toBe(firstServer);
      const response = await call(client, 'bg-session-tool');
      expect(response.isError).toBe(!allowed);
      expect(list).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(JSON.stringify(response.content).includes('default tool policy')).toBe(!allowed);

      // Removing the agent from background_tasks_changed revokes authority even without task_notification.
      dropFromLevel.resolve({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [] });
      await until(() => bound.getBackgroundTasks().length === 0);
      const afterDrop = await call(client, 'bg-session-tool');
      expect(afterDrop.isError).toBe(true);
      expect(list).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(JSON.stringify(afterDrop.content)).toContain(allowed ? 'cancelled' : 'default tool policy');
    } finally {
      launchResult.resolve(result); afterIdleTool.resolve(null);
      dropFromLevel.resolve(null); keepOpen.resolve(result);
      await client?.close();
      await bound.dispose();
    }
  });
});
