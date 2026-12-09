/** @vitest-environment jsdom */
import '@/providers';

import { createTabSession } from '@test/helpers/ConversationPorts';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createTabMessageId } from '@test/helpers/features/chat/SessionEventsHarness';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import { ProviderExecutionLifecycleRegistry } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ChatMessage, ConversationMutablePatch } from '@/core/types';
import { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import { ConversationController } from '@/features/chat/conversation/ConversationController';
import { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import { LinkedContentController } from '@/features/chat/linked-content';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { SessionEvents } from '@/features/chat/sessions/SessionEvents';
import { ChatState } from '@/features/chat/state/ChatState';
import { StreamController } from '@/features/chat/turns/StreamController';
import { CodexSubagentTracker } from '@/providers/codex/execution/CodexSubagentTracker';
import { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';






/** Longer than any progress-coalescing window; persistence must not depend on its exact value. */
const QUIET_PERIOD_MS = 60_000;

beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers({ toNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'performance', 'Date'] });
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

async function createCodexChildTab(options?: {
  readonly requestApproval?: (request: Parameters<import('@/core/execution').ProviderInteractionPort['requestApproval']>[0]) => ReturnType<import('@/core/execution').ProviderInteractionPort['requestApproval']>;
}) {
  const messagesEl = document.body.createDiv();
  const inputEl = document.createElement('textarea');
  const saves: ChatMessage[][] = [];
  const discardSuggestion = vi.fn();
  const plugin = await createChatFeatureHost({
    settings: { mediaFolder: '' },
    updateConversation: vi.fn(async (_id: string, patch: ConversationMutablePatch) => {
      saves.push(structuredClone(patch.messages ?? []));
    }),
  });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl,
    undefined, undefined, () => ProviderRegistry.getCapabilities('codex'));
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, getProviderId: () => 'codex', updateQueueIndicator: () => undefined });
  const lifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  const backend = new FakeSideBackend();
  const workChanges: boolean[] = [];
  const coordinator = new ChatExecutionCoordinator({
    lifecycleRegistry, resolveBackend: () => backend,
    persistence: { persistExecutionSnapshot: async () => true, registerExecutionBinding: () => undefined, releaseExecutionBinding: () => undefined,
      assertConversationExecutionAuthority: async () => undefined, recordConversationActivity: async () => undefined },
    interactionPort: { requestApproval: options?.requestApproval ?? (async () => { throw new Error('Unexpected approval'); }),
      askUserQuestion: async () => { throw new Error('Unexpected question'); }, dismissInteraction: () => undefined }, workingDirectory: '/vault', createId: () => 'binding',
    onSessionEvent: (event, context) => events.enqueue(event, context),
    onBackgroundWorkChanged: working => workChanges.push(working),
  });
  const session = createTabSession({ id: 'tab', conversationId: 'conversation', draftModel: null,
    providerId: 'codex', lifecycleState: 'open' }, coordinator);
  const linkedContent = new LinkedContentController({ app: plugin.app, getExcludedTags: () => [],
    getCachedVaultFiles: () => [], getCachedVaultFolders: () => [] });
  const conversationController = new ConversationController({
    plugin, state, renderer,
    session: session.runtime, drafts: new ComposerDraftController({ getInput: () => inputEl, getImages: () => null, getDestination: () => 'main' }),
    getLinkedContentController: () => linkedContent,
    getWelcomeEl: () => null, setWelcomeEl: () => undefined,
    getExecutionCoordinator: () => coordinator,
    ensureExecutionForConversation: async conversation => {
      await coordinator.bindConversation(conversation && { conversationId: conversation.id, providerId: conversation.providerId });
    },
    isConversationHydrated: () => true,
  });
  const events: SessionEvents = new SessionEvents({
    state, renderer, session: session.runtime, executionCoordinator: coordinator, stream,
    persistence: conversationController, createMessageId: createTabMessageId,
    updatePermissionMode: async () => { throw new Error('Unexpected permission change'); },
    receiveSuggestion: () => undefined, discardSuggestion, canAcceptBackgroundWork: () => true,
  });

  await coordinator.bindConversation({ conversationId: 'conversation', providerId: 'claude' });
  await coordinator.prepare();
  // The provider reports background work while a published child is still running.
  const running = new Set<string>();
  const tracker = new CodexSubagentTracker(
    subagent => {
      if (subagent.status === 'running') running.add(subagent.id);
      else running.delete(subagent.id);
      backend.latest.emitSessionEvent({ type: 'subagent_updated', subagent });
    },
    async () => { throw new Error('Child read unavailable'); },
  );
  Object.assign(backend.latest, { hasBackgroundWork: () => running.size > 0 });

  state.currentConversationId = 'conversation';
  const message: ChatMessage = {
    id: 'response', role: 'assistant', timestamp: testDate().getTime(), content: '', contentBlocks: [], toolCalls: [],
  };
  state.addMessage(message);
  state.currentContentEl = renderer.addMessage(message).querySelector('.claudian-message-content');
  let parentOutput = Promise.resolve();
  new CodexNotificationRouter(chunk => {
    parentOutput = parentOutput.then(() => stream.handleStreamChunk(chunk, message));
  }, '/workspace').handleNotification('rawResponseItem/completed', { threadId: 'parent', turnId: 'parent-turn', item: {
    type: 'function_call', call_id: 'spawn', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'helper', message: 'Run tests' }),
  } });
  await parentOutput;

  const child = (method: string, params: Record<string, unknown>) => {
    tracker.handleNotification('child', 'child-turn', method, { threadId: 'child', turnId: 'child-turn', ...params });
  };
  const settle = () => session.runtime.awaitBackgroundWork();
  const childTool = () => message.toolCalls![0].subagent?.toolCalls[0];
  const savedChildTool = () => saves.at(-1)?.[0].toolCalls?.[0].subagent?.toolCalls[0];
  const savedStatus = () => saves.at(-1)?.[0].toolCalls?.[0].subagent?.status;
  const dispose = async () => {
    await coordinator.dispose();
    await lifecycleRegistry.dispose();
    stream.dispose(); subagents.clear(); renderer.dispose();
  };
  return {
    messagesEl, saves, workChanges, tracker, conversationController, child, settle,
    childTool, savedChildTool, savedStatus, dispose, plugin, state, session, backend, discardSuggestion,
  };
}

function startChild(view: Awaited<ReturnType<typeof createCodexChildTab>>): void {
  view.tracker.activity({ type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/helper' }, 'parent-turn');
  view.tracker.turnStarted('child', 'child-turn');
  view.child('item/started', { item: {
    type: 'commandExecution', id: 'command', command: 'npm test', cwd: '/workspace', status: 'inProgress',
    commandActions: [{ type: 'unknown', command: 'npm test' }], aggregatedOutput: null, exitCode: null, durationMs: null,
  } });
}

function streamOutput(view: Awaited<ReturnType<typeof createCodexChildTab>>, lines: readonly string[]): void {
  for (const delta of lines) view.child('item/commandExecution/outputDelta', { itemId: 'command', delta });
}

it.each([false, true])('saves a standalone task notification without later output (detached: %s)', async detached => {
  const view = await createCodexChildTab();
  try {
    if (detached) view.messagesEl.remove();
    view.backend.latest.emitSessionEvent({ type: 'task_notification', content: 'Task finished independently.' });
    await view.settle();

    expect(view.saves.at(-1)?.flatMap(message => message.contentBlocks ?? [])).toContainEqual({
      type: 'task_notification', content: 'Task finished independently.',
    });
    expect(view.plugin.updateConversation).toHaveBeenCalledWith('conversation', expect.objectContaining({
      messages: expect.arrayContaining([expect.objectContaining({
        isAutomaticResponse: true,
        contentBlocks: [{ type: 'task_notification', content: 'Task finished independently.' }],
      })]),
    }));
  } finally { await view.dispose(); }
});

it.each([false, true])('saves background response blocks while its runtime remains alive (detached: %s)', async detached => {
  const view = await createCodexChildTab();
  try {
    if (detached) view.messagesEl.remove();
    const native = view.backend.latest;
    native.emitBackgroundEvent({ type: 'background_turn_started' });
    native.emitBackgroundEvent({ type: 'thinking_delta', text: 'Checking the result.' });
    native.emitBackgroundEvent({ type: 'text_delta', text: 'Background result.' });
    native.emitBackgroundEvent({ type: 'tool_started', toolCallId: 'read', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: 'note.md' } });
    native.emitBackgroundEvent({ type: 'tool_completed', toolCallId: 'read', toolScope: { kind: 'main' }, content: 'Note contents' });
    native.emitBackgroundEvent({ type: 'text_delta', text: 'After tool.' });
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed', nativeAssistantId: 'background-checkpoint' });
    await view.settle();

    const saved = view.saves.at(-1)?.find(message => message.assistantMessageId === 'background-checkpoint');
    expect(saved?.contentBlocks).toEqual([
      { type: 'thinking', content: 'Checking the result.', durationSeconds: 0 },
      { type: 'text', content: 'Background result.' },
      { type: 'tool_use', toolId: 'read' },
      { type: 'text', content: 'After tool.' },
    ]);
    expect(saved?.toolCalls).toEqual([expect.objectContaining({ id: 'read', status: 'completed', result: 'Note contents' })]);
  } finally { await view.dispose(); }
});

it('coalesces Codex child progress saves between immediate lifecycle saves and keeps live output', async () => {
  const view = await createCodexChildTab();
  try {
    // The spawn card is already running, so attaching the child and streaming its output is progress.
    startChild(view);
    await view.settle();
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`);
    streamOutput(view, lines);
    await view.settle();
    // The live record sees every chunk while persistence waits for the progress window; the task
    // panel shows it, and the transcript keeps one ordinary card for the spawn.
    expect(view.childTool()?.result).toBe(lines.join(''));
    expect(view.messagesEl.querySelectorAll('.claudian-agent-tool-call')).toHaveLength(1);
    expect(view.saves).toHaveLength(0);
    expect(view.workChanges).toEqual([true]);

    await vi.advanceTimersByTimeAsync(QUIET_PERIOD_MS);
    await view.settle();
    expect(view.saves).toHaveLength(1);
    expect(view.savedStatus()).toBe('running');
    expect(view.savedChildTool()?.result).toBe(lines.join(''));
    // Progress is not activity: the session keeps its place in the list until something happens.
    const patches = () => vi.mocked(view.plugin.updateConversation).mock.calls.map(([, patch]) => patch);
    expect(patches().at(-1)).not.toHaveProperty('lastActivityAt');

    streamOutput(view, ['tail\n']);
    view.tracker.turnCompleted('child', { id: 'child-turn', status: 'completed', error: null, items: [
      { type: 'agentMessage', id: 'answer', text: 'Ready.', phase: 'final_answer', memoryCitation: null },
    ] });
    await view.settle();
    // The terminal transition persists immediately and supersedes the pending progress save.
    expect(view.saves).toHaveLength(2);
    expect(view.saves.at(-1)![0].toolCalls![0].subagent).toMatchObject({ status: 'completed', result: 'Ready.' });
    expect(patches().at(-1)?.lastActivityAt).toEqual(expect.any(Number));
    expect(view.savedChildTool()?.result).toContain('tail\n');
    expect(view.workChanges).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(QUIET_PERIOD_MS);
    await view.settle();
    expect(view.saves).toHaveLength(2);
  } finally {
    await view.dispose();
  }
});

it('flushes pending Codex child progress with the next direct save and does not save it again', async () => {
  const view = await createCodexChildTab();
  try {
    startChild(view);
    streamOutput(view, ['before close\n', 'still running\n']);
    await view.settle();
    expect(view.saves).toHaveLength(0);

    // Close, teardown, and navigation all persist through a direct save.
    await view.conversationController.save();
    expect(view.saves).toHaveLength(1);
    expect(view.savedStatus()).toBe('running');
    expect(view.savedChildTool()?.result).toBe('before close\nstill running\n');
    await vi.advanceTimersByTimeAsync(QUIET_PERIOD_MS);
    await view.settle();
    expect(view.saves).toHaveLength(1);
  } finally {
    await view.dispose();
  }
});

it('keeps the next turn\'s notification out of a stopped automatic turn rendered after it through the session queue', async () => {
  const view = await createCodexChildTab();
  try {
    const native = view.backend.latest;
    native.emitSessionEvent({ type: 'task_notification', content: 'First job finished.' });
    native.emitBackgroundEvent({ type: 'background_turn_started' }, 'first');
    native.emitBackgroundEvent({ type: 'text_delta', text: 'First reply.' }, 'first');
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'interrupted' }, 'first');
    // Received after the stopped turn ended: notifications render ahead of its queued completion.
    native.emitSessionEvent({ type: 'task_notification', content: 'Second job finished.' });
    native.emitBackgroundEvent({ type: 'background_turn_started' }, 'second');
    native.emitBackgroundEvent({ type: 'text_delta', text: 'Second reply.' }, 'second');
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' }, 'second');
    await view.settle();

    const second = view.state.messages.find(message => message.contentBlocks?.some(block =>
      block.type === 'task_notification' && block.content === 'Second job finished.'))!;
    expect(second.isInterrupt).toBeUndefined();
    const header = within(view.messagesEl).getByRole('button', { name: 'Interrupted · What should Claudian do instead?' });
    const history = document.getElementById(header.getAttribute('aria-controls')!)!;
    fireEvent.click(header);
    expect(history.textContent).toContain('First reply.');
    expect(history.textContent).not.toContain('Task notification');
    expect(within(view.messagesEl).getAllByRole('button', { name: 'Task notification' })).toHaveLength(2);
    expect(within(view.messagesEl).getByText('Second reply.').closest('[hidden]')).toBeNull();
  } finally { await view.dispose(); }
});

it('admits an interaction-only background scope without reserving a transcript message, discarding suggestions, or saving activity', async () => {
  const view = await createCodexChildTab({
    requestApproval: async request => ({ interactionId: request.interactionId, value: 'allow' }),
  });
  try {
    const native = view.backend.latest;
    const messageCountBefore = view.state.messages.length;
    native.emitBackgroundEvent({ type: 'background_turn_started', interactionOnly: true }, 'bg-approval');
    expect(view.state.messages).toHaveLength(messageCountBefore);
    expect(view.discardSuggestion).not.toHaveBeenCalled();
    await expect(native.config.interactionPort.requestApproval({
      interactionId: 'approval-1', sessionInstanceId: native.sessionInstanceId, turnId: 'bg-approval',
      kind: 'approval', toolName: 'Bash', input: { command: 'rm -rf ./*' }, description: 'Run command',
      decisionOptions: [{ label: 'Allow', value: 'allow' }],
    }, new AbortController().signal)).resolves.toEqual({ interactionId: 'approval-1', value: 'allow' });
    native.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' }, 'bg-approval');
    await view.settle();
    expect(view.state.messages).toHaveLength(messageCountBefore);
    expect(view.saves).toHaveLength(0);
    expect(view.discardSuggestion).not.toHaveBeenCalled();
  } finally { await view.dispose(); }
});
