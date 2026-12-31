import { testTime } from '@test/helpers/testClock';

import type { ProviderToolPolicy } from '@/core/execution';
import type { ProviderSessionToolPort } from '@/core/execution/ProviderSessionToolPort';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import type {
  SessionToolDestinations,
  SessionToolListDestinationsArgs,
  SessionToolReadSessionArgs,
  SessionToolReadSessionResult,
  SessionToolSendMessageArgs,
  SessionToolSendMessageResult,
} from '@/core/session-tools/sessionToolSpecs';

function createPort() {
  const port = {
    inbox: vi.fn<ProviderSessionToolPort['inbox']>(),
    context: vi.fn<ProviderSessionToolPort['context']>(),
    create: vi.fn<ProviderSessionToolPort['create']>(),
    listTasks: vi.fn<ProviderSessionToolPort['listTasks']>(),
    manageTask: vi.fn<ProviderSessionToolPort['manageTask']>(),
    listProfiles: vi.fn<ProviderSessionToolPort['listProfiles']>(),
    list: vi.fn<(...args: [SessionToolListDestinationsArgs, AbortSignal]) => Promise<SessionToolDestinations>>(async () => ({
      sessions: [{ sessionId: 'conv-2', title: 'Review', provider: 'codex', status: 'idle', active: true, lastActivityAt: testTime() }],
    })),
    send: vi.fn<(...args: [SessionToolSendMessageArgs, AbortSignal]) => Promise<SessionToolSendMessageResult>>(
      async () => ({ sessionId: 'conv-2', title: 'Review', provider: 'codex', status: 'queued' }),
    ),
    read: vi.fn<(...args: [SessionToolReadSessionArgs, AbortSignal]) => Promise<SessionToolReadSessionResult>>(async () => ({
      sessionId: 'conv-2', title: 'Review', provider: 'codex', status: 'idle',
      content: '# Review', fromTurn: 0, toTurn: 0, totalTurns: 0,
    })),
  };
  return port satisfies ProviderSessionToolPort;
}

const allowed: ProviderToolPolicy = { kind: 'provider-default' };

describe('invokeSessionTool', () => {
  it('returns the destinations as JSON and passes decoded arguments with the calling run signal', async () => {
    const port = createPort();
    const signal = new AbortController().signal;

    const result = await invokeSessionTool('claudian_list_destinations', { includeProviders: true, limit: null }, {
      port, toolPolicy: allowed, signal,
    });

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({
      sessions: [{ sessionId: 'conv-2', title: 'Review', provider: 'codex', status: 'idle', active: true, lastActivityAt: testTime() }],
    });
    expect(port.list).toHaveBeenCalledWith({ includeProviders: true, limit: 50 }, signal);
  });

  it('sends decoded arguments and returns the admission status', async () => {
    const port = createPort();
    const signal = new AbortController().signal;

    const result = await invokeSessionTool(
      'claudian_send_message',
      { sessionId: 'conv-2', text: 'Hi', model: null },
      { port, toolPolicy: allowed, signal },
    );

    expect(result).toEqual({ isError: false, text: JSON.stringify({ sessionId: 'conv-2', title: 'Review', provider: 'codex', status: 'queued' }) });
    expect(port.send).toHaveBeenCalledWith({ sessionId: 'conv-2', text: 'Hi' }, signal);
  });

  it.each<[string, ProviderToolPolicy | undefined, boolean]>([
    ['passive', { kind: 'passive' }, true],
    ['read-only', { kind: 'read-only' }, true],
    ['no owning run', undefined, true],
    ['an unbound port', allowed, false],
  ])('denies calls under %s without reaching the port', async (_label, toolPolicy, bound) => {
    const port = createPort();
    const signal = new AbortController().signal;

    const results = await Promise.all([
      invokeSessionTool('claudian_inbox', { action: 'send', text: 'Update' }, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_context', { action: 'rename', title: 'New' }, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_list_profiles', {}, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_list_tasks', {}, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_manage_task', { taskId: 'task', state: 'deleted' }, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_create_session', { text: 'Hi' }, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_list_destinations', {}, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_send_message', { sessionId: 'conv-2', text: 'Hi' }, { port: bound ? port : undefined, toolPolicy, signal }),
      invokeSessionTool('claudian_read_session', { sessionId: 'conv-2' }, { port: bound ? port : undefined, toolPolicy, signal }),
    ]);

    expect(port.inbox).not.toHaveBeenCalled();
    expect(port.context).not.toHaveBeenCalled();
    expect(port.create).not.toHaveBeenCalled();
    expect(port.listTasks).not.toHaveBeenCalled();
    expect(port.manageTask).not.toHaveBeenCalled();
    expect(port.listProfiles).not.toHaveBeenCalled();
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/only available in Claudian main chat sessions/);
    }
    expect(port.list).not.toHaveBeenCalled();
    expect(port.send).not.toHaveBeenCalled();
  });

  it('reads a session and returns its transcript page', async () => {
    const port = createPort();
    const signal = new AbortController().signal;

    const result = await invokeSessionTool('claudian_read_session', { sessionId: 'conv-2', beforeTurn: null }, { port, toolPolicy: allowed, signal });

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual(expect.objectContaining({ sessionId: 'conv-2', content: '# Review' }));
    expect(port.read).toHaveBeenCalledWith({ sessionId: 'conv-2' }, signal);
  });

  it('reports invalid arguments and cancelled calls as tool errors without reaching the port', async () => {
    const port = createPort();
    const aborted = new AbortController();
    aborted.abort();

    const invalid = await invokeSessionTool('claudian_send_message', { text: '' }, {
      port, toolPolicy: allowed, signal: new AbortController().signal,
    });
    const cancelled = await invokeSessionTool('claudian_list_destinations', {}, {
      port, toolPolicy: allowed, signal: aborted.signal,
    });

    expect(invalid).toEqual({ isError: true, text: '"text" must be a non-empty string.' });
    expect(port.create).not.toHaveBeenCalled();
    expect(cancelled).toEqual({ isError: true, text: 'The session tool call was cancelled.' });
    expect(port.list).not.toHaveBeenCalled();
    expect(port.send).not.toHaveBeenCalled();
  });

  it('reports port rejections as tool errors', async () => {
    const port = createPort();
    port.send.mockRejectedValueOnce(new Error('A session cannot message itself.'));

    const result = await invokeSessionTool('claudian_send_message', { sessionId: 'conv-1', text: 'Hi' }, {
      port, toolPolicy: allowed, signal: new AbortController().signal,
    });

    expect(result).toEqual({ isError: true, text: 'A session cannot message itself.' });
  });
});
