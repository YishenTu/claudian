import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { KiroNativeProcess } from '@test/helpers/providers/kiro/KiroNativeProcess';
import spawn from 'cross-spawn';

import type { ProviderExecutionEvent, ProviderExecutionRequest, ProviderExecutionSession } from '@/core/execution';
import { KiroExecutionBackend } from '@/providers/kiro/execution/KiroExecutionBackend';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

const sessions: ProviderExecutionSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  vi.mocked(spawn).mockReset();
});

const MIRO_AUTHORIZATION_URL = 'https://mcp.miro.com/authorize?response_type=code&client_id=client-1'
  + '&redirect_uri=http%3A%2F%2Flocalhost%3A59131%2Foauth%2Fcallback&state=state-1';

/** `_kiro/mcp/status` as kiro-cli 3.9.0 reports a server whose OAuth sign-in is missing. */
function mcpStatus(sessionId: string, miro: Record<string, unknown>) {
  return {
    sessionId,
    servers: [
      { name: 'google-workspace', authType: 'oauth', status: 'connected', tools: [] },
      { name: 'miro-mcp', authType: 'oauth', ...miro },
    ],
  };
}

const miroFailed = (authorizationUrl = MIRO_AUTHORIZATION_URL) => ({
  status: 'failed', failedAuthorization: true, authorizationUrl, errorMessage: 'Unauthorized',
});

async function createSession(native: KiroNativeProcess) {
  vi.mocked(spawn).mockImplementation(() => native.child);
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'kiro-cli' },
    settings: { providerConfigs: { kiro: { enabled: true } } },
  });
  const session = new KiroExecutionBackend(host.getRuntimeHost('kiro')).createSession({
    interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    workingDirectory: '/tmp/vault',
  });
  sessions.push(session);
  return session;
}

function request(text: string): ProviderExecutionRequest {
  return {
    configuration: {
      permissionMode: 'yolo',
      model: 'auto',
      reasoning: null,
      systemInstructions: { kind: 'main-agent', instructions: 'Be exact.' },
    },
    input: [{ type: 'text', text }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  };
}

/** Runs one turn to completion and returns the notices it showed. */
async function turnNotices(session: ProviderExecutionSession, text: string): Promise<string[]> {
  const events: ProviderExecutionEvent[] = [];
  for await (const event of session.execute(request(text)).events) events.push(event);
  expect(events.at(-1)?.type).toBe('turn_completed');
  return events.flatMap(event => (event.type === 'notice' ? [event.message] : []));
}

describe('Kiro MCP authorization', () => {
  it('shows the sign-in link kiro-cli reports for an MCP server once, in the turn it arrives', async () => {
    const native = new KiroNativeProcess();
    native.promptImplementation = async () => {
      // kiro-cli repeats a server's status while it retries the connection.
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, { status: 'connecting' }));
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, miroFailed()));
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, miroFailed()));
      return { stopReason: 'end_turn' };
    };
    const session = await createSession(native);

    const shown = await turnNotices(session, 'Draw a Miro diagram');

    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('miro-mcp');
    expect(shown[0]).toContain(`](${MIRO_AUTHORIZATION_URL})`);
  });

  it('holds a sign-in link reported before the turn shows output, and shows only https links', async () => {
    const native = new KiroNativeProcess();
    // kiro-cli reports a failed sign-in about 0.6 s after creating the session, before the prompt.
    native.onNewSession = () => {
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, miroFailed()));
      native.notify('_kiro/mcp/status', {
        sessionId: native.sessionId,
        servers: [{ name: 'unsafe', status: 'failed', failedAuthorization: true, authorizationUrl: 'javascript:alert(1)' }],
      });
    };
    const session = await createSession(native);

    const first = await turnNotices(session, 'First');
    const second = await turnNotices(session, 'Second');

    expect(first).toHaveLength(1);
    expect(first[0]).toContain(`](${MIRO_AUTHORIZATION_URL})`);
    expect(second).toEqual([]);
  });

  it('drops a pending sign-in link once the server connects', async () => {
    const native = new KiroNativeProcess();
    native.onNewSession = () => {
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, miroFailed()));
      native.notify('_kiro/mcp/status', mcpStatus(native.sessionId, { status: 'connected', tools: [] }));
    };
    const session = await createSession(native);

    expect(await turnNotices(session, 'First')).toEqual([]);
  });
});
