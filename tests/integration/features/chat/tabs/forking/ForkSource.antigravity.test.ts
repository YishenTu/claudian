import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));
import { createForkTestEnvironment, type ForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';
import { AntigravityNativeProcess } from '@test/helpers/providers/antigravity/AntigravityNativeProcess';
import { testDate } from '@test/helpers/testClock';
import spawn from 'cross-spawn';

import { createProviderHistoryPathContext } from '@/core/providers/historyPathContext';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage } from '@/core/types';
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
  const steps = new Map<string, number>();
  vi.mocked(spawn).mockImplementation(() => {
    const peer = new AntigravityNativeProcess(undefined, new Map(), store, steps);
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
    await writeTwoExchanges();
    return { source, earlier, latest };
  }

  /** agy's transcript for the two exchanges: steps 0 to 3. */
  async function writeTwoExchanges() {
    const [transcriptPath] = resolveAntigravityTranscriptPaths(path.join(env.root, '.gemini', 'antigravity-cli'), 'session-new');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, [0, 1, 2, 3].map(index => JSON.stringify({
      content: index % 2 ? 'Noted' : `<USER_REQUEST>\nRemember ${index ? 'pears' : 'apples'}\n</USER_REQUEST>`,
      created_at: testDate({ seconds: index }).toISOString(), status: 'DONE', step_index: index,
      type: index % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT',
    })).join('\n') + '\n');
  }

  /** The child's prompts, as rebuilt from the native fork's inherited history. */
  const prompts = (messages: ChatMessage[]) => messages.filter(({ role }) => role === 'user').map(({ content }) => content);

  it('forks an earlier live reply at its native step when the child first sends, up to the next prompt', async () => {
    const peers = createNativeAgy();
    const { source, earlier, latest } = await sourceWithTwoReplies(peers);
    // agy 1.5.28 keys a reply's chunks by its transcript step.
    expect([earlier.assistantMessageId, latest.assistantMessageId]).toEqual(['step-1', 'step-3']);

    const pathContext = createProviderHistoryPathContext(env.plugin.settings, 'antigravity', env.root);
    const child = await env.fork(source, earlier, pathContext);

    // Like other providers, forking only records where the child starts.
    expect(peers).toHaveLength(1);
    expect(child?.providerState).toEqual({
      forkSource: { resumeAt: 'step-1', sessionId: 'session-new' },
      inheritedHistory: [{ endStep: 2, sessionId: 'session-new' }],
    });
    expect(prompts(child!.messages)).toEqual(['Remember apples']);
    const fork = await env.open(new AntigravityExecutionBackend(env.host.getRuntimeHost('antigravity')), child!);
    const reply = await env.send(fork, 'Continue here');
    const childPeer = peers.at(-1)!;
    expect(childPeer).not.toBe(peers[0]);
    expect(childPeer.forkRequests.map(request => [request.sessionId, request._meta])).toEqual([
      ['session-new', { jetbrains: { air: { fork: { messageId: 'step-1' } } } }],
    ]);
    expect(childPeer.newRequests).toHaveLength(0);
    expect(childPeer.prompts.map(prompt => prompt.request.sessionId)).toEqual(['session-fork']);
    const stored = env.repository.getMetadataSync(child!.id)!;
    expect(stored.sessionId).toBe('session-fork');
    expect(stored.providerState).toEqual({ inheritedHistory: [{ endStep: 2, sessionId: 'session-new' }] });
    // The fork's own steps continue the source's indices after the cut.
    expect(reply.assistantMessageId).toBe('step-3');
  });

  it('rewinds a fork before its first send to an earlier start, forking there when it sends', async () => {
    const peers = createNativeAgy();
    const { source, latest } = await sourceWithTwoReplies(peers);
    const pathContext = createProviderHistoryPathContext(env.plugin.settings, 'antigravity', env.root);
    const child = await env.fork(source, latest, pathContext);
    const fork = await env.open(antigravityProviderRegistration.createExecutionBackend(env.host), child!);
    const users = fork.conversation.messages.filter(message => message.role === 'user');
    expect(users.map(message => message.userMessageId)).toEqual(['after:start', 'after:step-1']);

    const result = await fork.coordinator.rewind(users[1].userMessageId!, undefined, 'conversation');

    expect(result).toEqual({ canRewind: true, sessionStrategy: 'preserve-provider-session' });
    expect(peers.flatMap(peer => peer.forkRequests)).toEqual([]);
    expect(env.repository.getMetadataSync(child!.id)!.providerState).toEqual({
      forkSource: { resumeAt: 'step-1', sessionId: 'session-new' },
      inheritedHistory: [{ endStep: 2, sessionId: 'session-new' }],
    });
    await env.send(fork, 'Continue here');
    expect(peers.flatMap(peer => peer.forkRequests).map(request => [request.sessionId, request._meta])).toEqual([
      ['session-new', { jetbrains: { air: { fork: { messageId: 'step-1' } } } }],
    ]);
  });

  it('rewinds a prompt into a native fork and persists its binding, so a reload shows the turns before it', async () => {
    const peers = createNativeAgy();
    const source = await env.open(antigravityProviderRegistration.createExecutionBackend(env.host));
    await env.send(source, 'Remember apples');
    await env.send(source, 'Remember pears');
    // A prompt's native id names the step a fork before it ends at.
    const users = source.conversation.messages.filter(message => message.role === 'user');
    expect(users.map(message => message.userMessageId)).toEqual(['after:start', 'after:step-1']);
    await writeTwoExchanges();

    const result = await source.coordinator.rewind(users[1].userMessageId!, undefined, 'conversation');

    expect(result).toEqual({ canRewind: true, sessionStrategy: 'preserve-provider-session' });
    expect(peers.flatMap(peer => peer.forkRequests).map(request => [request.sessionId, request._meta])).toEqual([
      ['session-new', { jetbrains: { air: { fork: { messageId: 'step-1' } } } }],
    ]);
    const stored = env.repository.getMetadataSync(source.conversation.id)!;
    expect(stored.sessionId).toBe('session-fork');
    expect(stored.providerState).toMatchObject({ inheritedHistory: [{ endStep: 2, sessionId: 'session-new' }] });
    expect(prompts((await env.repository.loadHistory(source.conversation.id))!.messages)).toEqual(['Remember apples']);
  });

  it('forks the latest reply with everything before it', async () => {
    const peers = createNativeAgy();
    const { source, latest } = await sourceWithTwoReplies(peers);
    const pathContext = createProviderHistoryPathContext(env.plugin.settings, 'antigravity', env.root);

    const child = await env.fork(source, latest, pathContext);

    expect(child?.providerState).toMatchObject({ inheritedHistory: [{ endStep: 4, sessionId: 'session-new' }] });
    expect(prompts(child!.messages)).toEqual(['Remember apples', 'Remember pears']);
  });
});
