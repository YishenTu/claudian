/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createTabSession } from '@test/helpers/ConversationPorts';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { FakeSideBackend } from '@test/helpers/features/chat/SideChatSessionHarness';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { buildSDKMessage } from '@test/helpers/sdkMessages';
import { testTime } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import type { ProviderBackgroundEventScope, ProviderBackgroundOutputEvent } from '@/core/execution';
import type { ChatMessage } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { providerOutputEventToStreamChunk } from '@/features/chat/rendering/providerOutputChunks';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { SessionEvents } from '@/features/chat/sessions/SessionEvents';
import { ChatState } from '@/features/chat/state/ChatState';
import { BackgroundResponses } from '@/features/chat/turns/BackgroundResponses';
import type { BackgroundTurnRenderHost } from '@/features/chat/turns/BackgroundTurnRenderer';
import { StreamController } from '@/features/chat/turns/StreamController';
import { ClaudeExecutionSession } from '@/providers/claude/execution/ClaudeExecutionSession';

function backgroundScope(sequence: number): ProviderBackgroundEventScope {
  return { kind: 'background', sessionInstanceId: 'session', turnId: 'automatic', sequence };
}

/** Renders one automatic turn through its production owner, which reserves the reply when the turn opens. */
function startBackgroundTurn(host: BackgroundTurnRenderHost, events: ProviderBackgroundOutputEvent[]): () => Promise<void> {
  const background = new BackgroundResponses(host);
  const { scope } = events[0];
  background.reserve('binding', scope.turnId);
  return async () => {
    for (const event of events) await background.handle('binding', event, () => true);
    const last = events.at(-1)!.scope;
    await background.handle('binding', { type: 'background_turn_completed', reason: 'completed', scope: { ...last, sequence: last.sequence + 1 } }, () => true);
  };
}

const renderBackgroundTurn = (host: BackgroundTurnRenderHost, events: ProviderBackgroundOutputEvent[]) => startBackgroundTurn(host, events)();

beforeEach(() => {
  document.body.replaceChildren();
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
});

it.each([false, true])('renders a native notification and its follow-up through session and chat (consumption echo: %s)', async echoed => {
  const { renderSessionTaskNotification } = await import('@/features/chat/turns/BackgroundTurnRenderer');
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagentManager = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  const session = new ClaudeExecutionSession((await createProviderHostFixture()).host.getRuntimeHost('claude'), {
    lifecycle: 'persistent', nativePersistence: 'enabled', workingDirectory: '/vault', interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() },
  });
  let id = 0;
  const host = { state, renderer, stream, createMessageId: () => `message-${++id}` };
  const output: ProviderBackgroundOutputEvent[] = [];
  session.onEvent(event => {
    if (event.type === 'task_notification') {
      renderSessionTaskNotification(host, event.content, event.afterRequestedEvent, event.afterBackgroundEvent);
    } else if (event.scope.kind === 'background' && providerOutputEventToStreamChunk(event as ProviderBackgroundOutputEvent)) {
      output.push(event as ProviderBackgroundOutputEvent);
    }
  });
  try {
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'task_notification', session_id: 'session', task_id: 'task',
      status: 'completed', summary: 'There are 22 Markdown files.', uuid: '00000000-0000-4000-8000-000000000001' }), 1);
    expect(within(messagesEl).queryByRole('button', { name: 'Task notification' })).toBeNull();
    await session.handleNativeMessage(buildSDKMessage({ type: 'user', parent_tool_use_id: 'agent', message: { content: [{ type: 'tool_result', tool_use_id: 'child-bash', content: '(Bash completed with no output)' }] } }), 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'system', subtype: 'init', session_id: 'session' }), 1);
    if (echoed) await session.handleNativeMessage(buildSDKMessage({ type: 'user', session_id: 'session', uuid: '00000000-0000-4000-8000-000000000001', parent_tool_use_id: null,
      isReplay: true, isSynthetic: true, timestamp: testTime(), message: { role: 'user', content:
        '<task-notification><task-id>task</task-id><status>completed</status><summary>There are 22 Markdown files.</summary></task-notification>' } }), 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'assistant', parent_tool_use_id: 'agent', message: { id: 'child', content: [{ type: 'text', text: 'Child output' }] } }), 1);
    expect(within(messagesEl).queryByRole('button', { name: 'Task notification' }) !== null).toBe(echoed);
    await session.handleNativeMessage(buildSDKMessage({ type: 'assistant', message: { id: 'followup', content: [{ type: 'text', text: 'Agent complete: 22 files.' }] } }), 1);
    await session.handleNativeMessage(buildSDKMessage({ type: 'result', subtype: 'success' }), 1);
    await renderBackgroundTurn(host, output);

    const header = within(messagesEl).getByRole('button', { name: 'Task notification' });
    const result = within(messagesEl).getByText('There are 22 Markdown files.');
    const answer = within(messagesEl).getByText('Agent complete: 22 files.');
    expect(result.closest('[hidden]')).not.toBeNull();
    expect(answer.closest('[hidden]')).toBeNull();
    expect(header.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(header);
    expect(result.closest('[hidden]')).toBeNull();
    expect(state.messages.flatMap(message => message.contentBlocks ?? [])).toEqual([
      { type: 'task_notification', content: 'There are 22 Markdown files.' },
      { type: 'text', content: 'Agent complete: 22 files.' },
    ]);
    expect(within(messagesEl).queryByRole('button', { name: /^Worked/ })).toBeNull();
    expect((await axe(messagesEl)).violations).toEqual([]);
  } finally {
    await session.dispose();
    stream.dispose(); subagentManager.clear(); renderer.dispose();
  }
});

it.each([false, true])('shows a session notification immediately with streaming=%s without disturbing the response', async (streaming) => {
  const { ProviderExecutionLifecycleRegistry } = await import('@/core/execution');
  const { ChatExecutionCoordinator } = await import('@/features/chat/execution/ChatExecutionCoordinator');
  const { createTabMessageId } = await import('@test/helpers/features/chat/SessionEventsHarness');
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  const lifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  const backend = new FakeSideBackend();
  const coordinator: InstanceType<typeof ChatExecutionCoordinator> = new ChatExecutionCoordinator({
    lifecycleRegistry, resolveBackend: () => backend,
    persistence: { persistExecutionSnapshot: async () => true, registerExecutionBinding: () => undefined, releaseExecutionBinding: () => undefined, assertConversationExecutionAuthority: async () => undefined, recordConversationActivity: async () => undefined },
    interactionPort: { requestApproval: vi.fn(), askUserQuestion: vi.fn(), dismissInteraction: vi.fn() }, workingDirectory: '/vault', createId: () => 'binding',
    onSessionEvent: (event, context) => events.enqueue(event, context),
  });
  const session = createTabSession({ id: 'tab', conversationId: 'conversation', draftModel: null,
    providerId: 'claude', lifecycleState: 'open' }, coordinator);
  const events: SessionEvents = new SessionEvents({ state, renderer, stream, session: session.runtime, executionCoordinator: coordinator,
    persistence: { save: async () => undefined, scheduleProgressSave: () => undefined },
    createMessageId: createTabMessageId, updatePermissionMode: async () => undefined,
    receiveSuggestion: () => undefined, discardSuggestion: () => undefined, canAcceptBackgroundWork: () => true,
  });
  try {
    await coordinator.bindConversation({ conversationId: 'conversation', providerId: 'claude' });
    await coordinator.prepare();
    const response: ChatMessage = { id: 'response', role: 'assistant', timestamp: 1, content: '', contentBlocks: [] };
    if (streaming) {
      state.addMessage(response);
      state.currentContentEl = renderer.addMessage(response).querySelector('.claudian-message-content');
      await stream.handleStreamChunk({ type: 'text', content: 'Still working. ' }, response);
    }
    const current = state.currentContentEl;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    void session.runtime.enqueueBackgroundWork(() => blocked);
    backend.latest.emitBackgroundEvent({ type: 'background_turn_started' });
    backend.latest.emitBackgroundEvent({ type: 'text_delta', text: 'Earlier background response' });
    backend.latest.emitSessionEvent({ type: 'task_notification', content: 'Task finished independently.' });
    let header: HTMLElement;
    try {
      header = await within(messagesEl).findByRole('button', { name: 'Task notification' });
    } finally {
      release();
      await session.runtime.awaitBackgroundWork();
    }
    expect(state.currentContentEl).toBe(current);
    backend.latest.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'completed' });
    await session.runtime.awaitBackgroundWork();
    expect(state.messages.findIndex(message => message.content === 'Earlier background response')).toBeLessThan(
      state.messages.findIndex(message => message.contentBlocks?.some(block => block.type === 'task_notification')),
    );
    fireEvent.click(header);
    expect(within(messagesEl).getByText('Task finished independently.').closest('[hidden]')).toBeNull();
    if (streaming) {
      await stream.handleStreamChunk({ type: 'text', content: 'Answer finished.' }, response);
      await stream.finalizeCurrentTextBlock(response);
    }
    expect(response.content).toBe(streaming ? 'Still working. Answer finished.' : '');
    expect((await axe(messagesEl)).violations).toEqual([]);
    expect(within(messagesEl).getAllByRole('button', { name: 'Task notification' })).toHaveLength(1);
  } finally {
    await coordinator.dispose();
    await lifecycleRegistry.dispose();
    stream.dispose(); subagents.clear(); renderer.dispose();
  }
});

it.each(['text', 'image', 'image-only'])('keeps preceding output before a %s prompt and isolates concurrent rendering', async kind => {
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  const render = startBackgroundTurn({ state, renderer, stream, createMessageId: () => 'automatic' },
    [{ type: 'text_delta', text: 'Earlier automatic output', scope: backgroundScope(1) }]);
  const user: ChatMessage = { id: 'followup', role: 'user', timestamp: 2,
    content: kind === 'image-only' ? '' : 'Follow up',
    images: kind === 'text' ? undefined : [{ id: 'image', name: 'example.png', mediaType: 'image/png', data: 'aW1hZ2U=', size: 5, source: 'file' }],
  };
  const response: ChatMessage = { id: 'response', role: 'assistant', timestamp: 3, content: '', contentBlocks: [] };
  state.addMessage(user); renderer.addMessage(user);
  state.addMessage(response);
  state.currentContentEl = renderer.addMessage(response).querySelector('.claudian-message-content');
  await stream.handleStreamChunk({ type: 'text', content: 'Requested ' }, response);
  let rendering!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { rendering = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    if (markdown === 'Earlier automatic output') { rendering(); await gate; }
    (el as HTMLElement).textContent = markdown;
  });
  const pending = render();
  try {
    await entered;
    await stream.handleStreamChunk({ type: 'text', content: 'answer' }, response);
    release();
    await pending;
    await stream.finalizeCurrentTextBlock(response);
    expect(response.content).toBe('Requested answer');
    expect(within(messagesEl).getByText('Requested answer')).toBeDefined();
    expect(state.messages.map(message => message.id)).toEqual(['automatic', 'followup', 'response']);
    const earlier = within(messagesEl).getByText('Earlier automatic output');
    const prompt = kind === 'text' ? within(messagesEl).getByText('Follow up') : within(messagesEl).getByRole('img');
    expect(earlier.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    release(); await pending;
    stream.dispose(); subagents.clear(); renderer.dispose();
  }
});


it.each([false, true])('flushes an automatic tool card before stream disposal with result=%s', async completed => {
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  try {
    await renderBackgroundTurn({ state, renderer, stream, createMessageId: () => 'automatic' }, [
        { type: 'tool_started', toolCallId: 'read', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: '/tmp/output.txt' }, scope: backgroundScope(1) },
        ...(completed ? [{ type: 'tool_completed' as const, toolCallId: 'read', toolScope: { kind: 'main' as const }, content: 'Task output', scope: backgroundScope(2) }] : []),
      ]);
    const worked = within(messagesEl).queryByRole('button', { name: /^Worked/ });
    if (worked) fireEvent.click(worked);
    const card = within(messagesEl).getByRole('button', { name: /Read.*output.txt/ });
    fireEvent.click(card);
    expect(within(messagesEl).queryByText('Task output') !== null).toBe(completed);
    expect((await axe(messagesEl)).violations).toEqual([]);
  } finally {
    stream.dispose(); subagents.clear(); renderer.dispose();
  }
});

it.each([false, true])('keeps an automatic Agent card and its result across requested settlement with pending=%s', async pendingAgent => {
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  let entered!: () => void;
  let release!: () => void;
  const rendering = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    if (markdown === 'Automatic continuation') { entered(); await gate; }
    (el as HTMLElement).textContent = markdown;
  });
  const pending = renderBackgroundTurn({ state, renderer, stream, createMessageId: () => 'automatic' }, [
      { type: 'tool_started', toolCallId: 'agent', toolScope: { kind: 'main' }, name: 'Agent', input: { ...(pendingAgent ? {} : { run_in_background: false }), description: 'Automatic helper', prompt: 'Inspect output' }, scope: backgroundScope(1) },
      { type: 'text_delta', text: 'Automatic continuation', scope: backgroundScope(2) },
      { type: 'tool_started', toolCallId: 'main-read', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: '/tmp/main.txt' }, scope: backgroundScope(3) },
      { type: 'tool_started', toolCallId: 'child', toolScope: { kind: 'subagent', subagentId: 'agent' }, name: 'Read', input: { file_path: '/tmp/output.txt' }, scope: backgroundScope(4) },
      { type: 'tool_completed', toolCallId: 'child', toolScope: { kind: 'subagent', subagentId: 'agent' }, content: 'Child output', scope: backgroundScope(5) },
      { type: 'tool_completed', toolCallId: 'agent', toolScope: { kind: 'main' }, content: 'Helper done', scope: backgroundScope(6) },
    ]);
  try {
    await rendering;
    stream.subagents.releaseManaged();
    release();
    await pending;
    const worked = within(messagesEl).queryByRole('button', { name: /^Worked/ });
    if (worked) fireEvent.click(worked);
    const cards = messagesEl.querySelectorAll<HTMLElement>('.claudian-agent-tool-call');
    expect(Array.from(cards, card => card.dataset.toolId)).toEqual(['agent']);
    const card = cards[0];
    fireEvent.click(within(card).getByRole('button', { name: 'Agent: Automatic helper - click to expand' }));
    expect(within(card).getByLabelText('Status: completed')).toBeTruthy();
    expect(within(card).getByText('Helper done')).toBeTruthy();
    // The agent's own tools belong to its task-panel history, not the main transcript.
    expect(within(messagesEl).getByRole('button', { name: /Read.*main\.txt/ })).toBeTruthy();
    expect(within(messagesEl).queryByRole('button', { name: /Read.*output\.txt/ })).toBeNull();
    expect(state.messages[0].toolCalls?.find(tool => tool.id === 'agent')?.subagent).toEqual(expect.objectContaining({
      status: 'completed', result: 'Helper done',
      toolCalls: [expect.objectContaining({ id: 'child', status: 'completed', result: 'Child output' })],
    }));
    expect((await axe(messagesEl)).violations).toEqual([]);
  } finally {
    release(); await pending;
    stream.dispose(); subagents.clear(); renderer.dispose();
  }
});

it.each([false, true])('matches task-notification grouping before and after replay with intervening input=%s', async interveningInput => {
  const { renderSessionTaskNotification } = await import('@/features/chat/turns/BackgroundTurnRenderer');
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const renderer = new MessageRenderer(plugin,
    new Component(), messagesEl);
  const state = new ChatState();
  const subagents = new SubagentManager(() => undefined);
  const stream = new StreamController({ plugin, state, renderer, subagentManager: subagents,
    getMessagesEl: () => messagesEl, updateQueueIndicator: () => undefined });
  let id = 0;
  const host = { state, renderer, stream, createMessageId: () => `message-${++id}` };
  try {
    renderSessionTaskNotification(host, 'Background bash completed.');
    if (interveningInput) {
      const input: ChatMessage = { id: 'user-followup', role: 'user', content: 'Another request', timestamp: 1 };
      state.addMessage(input);
      renderer.addMessage(input);
    }
    await renderBackgroundTurn(host, [
      { type: 'tool_started', toolCallId: 'read-output', toolScope: { kind: 'main' }, name: 'Read', input: { file_path: '/tmp/output.txt' }, scope: backgroundScope(1) },
      { type: 'tool_completed', toolCallId: 'read-output', toolScope: { kind: 'main' }, content: '541 lines', scope: backgroundScope(2) },
      { type: 'text_delta', text: 'Bash complete: 541 lines.', scope: backgroundScope(3) },
    ]);

    for (const replay of [false, true]) {
      if (replay) {
        messagesEl.replaceChildren();
        state.messages.forEach((message, index) => renderer.renderStoredMessage(message, state.messages, index));
        await Promise.resolve();
      }
      expect(within(messagesEl).queryByRole('button', { name: 'Worked' }) !== null).toBe(interveningInput);
      const answer = within(messagesEl).getByText('Bash complete: 541 lines.');
      expect(answer.closest('[hidden]')).toBeNull();
      const notification = within(messagesEl).getByRole('button', { name: 'Task notification' });
      fireEvent.click(notification);
      expect(within(messagesEl).getByText('Background bash completed.').closest('[hidden]')).toBeNull();
      expect(within(messagesEl).queryByRole('button', { name: /Read.*output.txt/ }) !== null).toBe(!interveningInput);
      expect((await axe(messagesEl)).violations).toEqual([]);
    }
  } finally {
    stream.dispose(); subagents.clear(); renderer.dispose();
  }
});
