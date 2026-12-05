import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));
import { createForkTestEnvironment, type ForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';
import { AntigravityNativeProcess } from '@test/helpers/providers/antigravity/AntigravityNativeProcess';
import { testDate } from '@test/helpers/testClock';
import spawn from 'cross-spawn';
import { Notice } from 'obsidian';

import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage } from '@/core/types';
import { t } from '@/i18n/i18n';
import {
  type AntigravityWorkspaceServices,
  createAntigravityWorkspaceServices,
} from '@/providers/antigravity/app/AntigravityWorkspaceServices';
import { AntigravityExecutionBackend } from '@/providers/antigravity/execution/AntigravityExecutionBackend';
import { resolveAntigravityTranscriptPaths } from '@/providers/antigravity/history/AntigravityHistoryPaths';
import { antigravityProviderRegistration } from '@/providers/antigravity/registration';
import { updateAntigravityProviderSettings } from '@/providers/antigravity/settings';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration, antigravityProviderRegistration]);

/** Every agy process reads one native store, so a fork created by one process resumes in another. */
function createNativeAgy() {
  const peers: AntigravityNativeProcess[] = [];
  const store = new Set<string>();
  vi.mocked(spawn).mockImplementation(() => {
    const peer = new AntigravityNativeProcess(undefined, new Map(), store);
    peer.finishPromptsOnReceipt = true;
    peers.push(peer);
    return peer.child;
  });
  return peers;
}

describe('Antigravity fork integration', () => {
  let env: ForkTestEnvironment;
  let services: AntigravityWorkspaceServices;
  beforeEach(async () => {
    env = await createForkTestEnvironment();
    updateAntigravityProviderSettings(env.plugin.settings, {
      enabled: true, environmentVariables: `HOME=${env.root}\nUSERPROFILE=${env.root}`,
    });
    services = await createAntigravityWorkspaceServices(env.host);
    ProviderWorkspaceRegistry.setServices('antigravity', services);
  });
  afterEach(async () => {
    await env.dispose();
    ProviderWorkspaceRegistry.setServices('antigravity', undefined);
    await services.dispose();
    vi.mocked(spawn).mockReset();
  });

  async function sourceWithTwoReplies(peers: AntigravityNativeProcess[]) {
    const source = await env.open(new AntigravityExecutionBackend(env.host.getRuntimeHost('antigravity')));
    const earlier = await env.send(source, 'Remember apples');
    const latest = await env.send(source, 'Remember pears');
    expect(peers[0].newRequests).toHaveLength(1);
    // agy's transcript for the two exchanges: steps 0 to 3.
    const [transcriptPath] = resolveAntigravityTranscriptPaths(path.join(env.root, '.gemini', 'antigravity-cli'), 'session-new');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, [0, 1, 2, 3].map(index => JSON.stringify({
      content: index % 2 ? 'Noted' : `<USER_REQUEST>\nRemember ${index ? 'pears' : 'apples'}\n</USER_REQUEST>`,
      created_at: testDate({ seconds: index }).toISOString(), status: 'DONE', step_index: index,
      type: index % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT',
    })).join('\n') + '\n');
    return { source, earlier, latest };
  }

  it('forks the latest live reply, which has no native id, and resumes the fork as the child\'s session', async () => {
    const peers = createNativeAgy();
    const { source, latest } = await sourceWithTwoReplies(peers);
    expect(latest.assistantMessageId).toBeUndefined();

    const pathContext = createProviderHistoryPathContext(env.plugin.settings, 'antigravity', env.root);
    const child = await env.fork(source, latest, pathContext);

    expect(peers.flatMap(peer => peer.forkRequests).map(request => request.sessionId)).toEqual(['session-new']);
    // The child shows the forked turns, rebuilt from the native fork under native message ids.
    const prompts = (messages: ChatMessage[]) => messages.filter(({ role }) => role === 'user').map(({ content }) => content);
    expect(child!.messages).toHaveLength(source.conversation.messages.length);
    expect(prompts(child!.messages)).toEqual(prompts(source.conversation.messages));
    expect(child?.providerState).toMatchObject({
      forkSessionId: 'session-fork', inheritedHistory: [{ endStep: 4, sessionId: 'session-new' }],
    });
    const fork = await env.open(new AntigravityExecutionBackend(env.host.getRuntimeHost('antigravity')), child!);
    await env.send(fork, 'Continue here');
    const childPeer = peers.at(-1)!;
    expect(childPeer.newRequests).toHaveLength(0);
    expect(childPeer.prompts.map(prompt => prompt.request.sessionId)).toEqual(['session-fork']);
    expect(env.repository.getMetadataSync(child!.id)!.sessionId).toBe('session-fork');
  });

  it('refuses an earlier reply, since the native fork copies the whole session', async () => {
    const peers = createNativeAgy();
    const { source, earlier } = await sourceWithTwoReplies(peers);

    const child = await env.fork(source, earlier as ChatMessage);

    expect(child).toBeUndefined();
    expect(Notice).toHaveBeenCalledWith(t('chat.fork.unavailableNotLatest'));
    expect(peers.flatMap(peer => peer.forkRequests)).toEqual([]);
  });
});
