import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { AntigravityNativeProcess } from '@test/helpers/providers/antigravity/AntigravityNativeProcess';
import { testClock } from '@test/helpers/testClock';
import spawn from 'cross-spawn';

import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderHistoryInput, ProviderHistoryPathContext } from '@/core/providers/types';
import { t } from '@/i18n/i18n';
import {
  type AntigravityWorkspaceServices,
  createAntigravityWorkspaceServices,
} from '@/providers/antigravity/app/AntigravityWorkspaceServices';
import { resolveAntigravityTranscriptPaths } from '@/providers/antigravity/history/AntigravityHistoryPaths';
import { antigravityProviderRegistration } from '@/providers/antigravity/registration';
import { updateAntigravityProviderSettings } from '@/providers/antigravity/settings';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

// The registered service reaches the workspace's forker.
const service = antigravityProviderRegistration.historyService;
let host: ProviderHost;
let services: AntigravityWorkspaceServices;
let vault: string;
let pathContext: ProviderHistoryPathContext;
const spawned: AntigravityNativeProcess[] = [];
/** Ids each fork process returns, in order. */
let forkIds: string[] = [];
let advertisesFork = true;

beforeEach(async () => {
  ({ host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'agy' },
    settings: { providerConfigs: { antigravity: { enabled: true } } },
  }));
  vault = host.workingDirectory!;
  // agy's native store follows HOME; keep it inside the test vault.
  updateAntigravityProviderSettings(host.settings, { environmentVariables: `HOME=${vault}\nUSERPROFILE=${vault}` });
  pathContext = createProviderHistoryPathContext(host.settings, 'antigravity', vault);
  vi.mocked(spawn).mockImplementation(() => {
    const peer = new AntigravityNativeProcess();
    for (const id of ['session-parent', 'session-child']) peer.knownSessions.add(id);
    peer.forkSessionId = forkIds.shift() ?? 'session-unexpected';
    peer.advertisesFork = advertisesFork;
    spawned.push(peer);
    return peer.child;
  });
  services = await createAntigravityWorkspaceServices(host);
  ProviderWorkspaceRegistry.setServices('antigravity', services);
});

afterEach(async () => {
  ProviderWorkspaceRegistry.setServices('antigravity', undefined);
  await services.dispose();
  spawned.splice(0);
  forkIds = [];
  advertisesFork = true;
  vi.mocked(spawn).mockReset();
});

/** Writes agy's full transcript for a native session, atomically. */
async function writeTranscript(sessionId: string, steps: readonly Record<string, unknown>[]): Promise<void> {
  const [transcriptPath] = resolveAntigravityTranscriptPaths(path.join(vault, '.gemini', 'antigravity-cli'), sessionId);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(`${transcriptPath}.tmp`, steps.map(step => JSON.stringify(step)).join('\n') + '\n');
  await rename(`${transcriptPath}.tmp`, transcriptPath);
}

/** A request and its final reply, at agy's continuing step indices. */
function exchange(clock: ReturnType<typeof testClock>, index: number, request: string, reply: string) {
  const at = clock().toISOString();
  clock.advance({ seconds: 1 });
  return [
    { content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>`, created_at: at, source: 'USER_EXPLICIT', status: 'DONE', step_index: index, type: 'USER_INPUT' },
    { content: reply, created_at: clock().toISOString(), source: 'MODEL', status: 'DONE', step_index: index + 1, type: 'PLANNER_RESPONSE' },
  ];
}

function conversation(overrides: Partial<ProviderHistoryInput>): ProviderHistoryInput {
  return { messages: [], providerState: undefined, sessionId: null, ...overrides } as ProviderHistoryInput;
}

async function contents(input: ProviderHistoryInput): Promise<string[]> {
  const hydrated = await service.hydrateConversationHistory(input, vault, pathContext);
  return (hydrated.messages ?? []).map(message => `${message.role}: ${message.content}`);
}

describe('Antigravity full-session forks', () => {
  it('forks the source natively and replays its steps before the fork, then the fork\'s own', async () => {
    const clock = testClock();
    await writeTranscript('session-parent', exchange(clock, 0, 'Remember PLUM.', 'OK'));
    forkIds = ['session-child'];

    const state = await service.buildForkProviderState('session-parent', 'parent-reply', undefined, vault, pathContext);

    expect(spawned[0].forkRequests).toEqual([{ cwd: vault, mcpServers: [], sessionId: 'session-parent' }]);
    expect(state).toEqual({
      forkSessionId: 'session-child',
      inheritedHistory: [{ endStep: 2, sessionId: 'session-parent' }],
      nativeConversationContextEstablished: true,
    });
    const child = conversation({ providerState: state });
    expect(service.resolveSessionIdForConversation(child)).toBe('session-child');
    // Before its first prompt, the fork shows exactly what it inherited.
    expect(await contents(child)).toEqual(['user: Remember PLUM.', 'assistant: OK']);

    // Both sessions move on; the fork's steps continue the source's indices.
    await writeTranscript('session-parent', [
      ...exchange(clock, 0, 'Remember PLUM.', 'OK'), ...exchange(clock, 2, 'Now remember MANGO.', 'OK, MANGO'),
    ]);
    await writeTranscript('session-child', exchange(clock, 2, 'Which word?', 'PLUM'));
    expect(await contents({ ...child, sessionId: 'session-child' })).toEqual([
      'user: Remember PLUM.', 'assistant: OK', 'user: Which word?', 'assistant: PLUM',
    ]);
  });

  it.each([
    ['a session', undefined],
    ['an adopted fork', { inheritedHistory: [{ endStep: 2, sessionId: 'session-grandparent' }] }],
  ])('refuses %s whose transcript is unavailable before forking natively', async (_name, sourceState) => {
    // agy still remembers this session, so an empty boundary would hide its history from the fork.
    await expect(service.buildForkProviderState('session-parent', 'parent-reply', sourceState, vault, pathContext))
      .rejects.toThrow(t('chat.fork.errorHistoryUnavailable'));
    expect(spawned.flatMap(peer => peer.forkRequests)).toEqual([]);
  });

  it('refuses to fork with an agy that does not offer session/fork', async () => {
    await writeTranscript('session-parent', exchange(testClock(), 0, 'Remember PLUM.', 'OK'));
    advertisesFork = false;

    await expect(service.buildForkProviderState('session-parent', 'parent-reply', undefined, vault, pathContext))
      .rejects.toThrow(t('chat.fork.errorCLIOutdated', { cli: 'agy' }));
    expect(spawned).toHaveLength(1);
    expect(spawned[0].forkRequests).toEqual([]);
  });

  it('refuses a fork agy answers with the source session itself', async () => {
    await writeTranscript('session-parent', exchange(testClock(), 0, 'Remember PLUM.', 'OK'));
    forkIds = ['session-parent'];

    await expect(service.buildForkProviderState('session-parent', 'parent-reply', undefined, vault, pathContext))
      .rejects.toThrow(t('chat.fork.errorInvalidFork'));
    expect(spawned[0].forkRequests.map(request => request.sessionId)).toEqual(['session-parent']);
  });

  it('forks an unprompted fork from where its own inheritance ends', async () => {
    const clock = testClock();
    await writeTranscript('session-parent', exchange(clock, 0, 'Remember PLUM.', 'OK'));
    forkIds = ['session-child', 'session-grandchild'];
    const child = await service.buildForkProviderState('session-parent', 'parent-reply', undefined, vault, pathContext);

    // The child has no transcript of its own yet.
    const grandchild = await service.buildForkProviderState('session-child', 'parent-reply', child, vault, pathContext);

    expect(spawned[1].forkRequests.map(request => request.sessionId)).toEqual(['session-child']);
    expect(grandchild).toMatchObject({
      forkSessionId: 'session-grandchild',
      inheritedHistory: [{ endStep: 2, sessionId: 'session-parent' }, { endStep: 2, sessionId: 'session-child' }],
    });
    await writeTranscript('session-grandchild', exchange(clock, 2, 'Which word?', 'PLUM'));
    expect(await contents(conversation({ providerState: grandchild, sessionId: 'session-grandchild' }))).toEqual([
      'user: Remember PLUM.', 'assistant: OK', 'user: Which word?', 'assistant: PLUM',
    ]);
  });
});
