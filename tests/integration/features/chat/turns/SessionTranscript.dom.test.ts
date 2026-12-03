/** @vitest-environment jsdom */
import '@/providers';

import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testClock } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component } from 'obsidian';

import type { ProviderExecutionEvent, ProviderRequestedEventScope } from '@/core/execution';
import type { ProviderCapabilities } from '@/core/providers/types';
import { TOOL_SPAWN_AGENT, TOOL_SUBAGENT, TOOL_WAIT_AGENT } from '@/core/tools/toolNames';
import type { ChatMessage } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { ChatState } from '@/features/chat/state/ChatState';
import { BackgroundResponses } from '@/features/chat/turns/BackgroundResponses';
import { renderSessionTaskNotification } from '@/features/chat/turns/BackgroundTurnRenderer';
import { ResponseStream } from '@/features/chat/turns/ResponseStream';
import { SessionTranscript } from '@/features/chat/turns/SessionTranscript';
import { StreamController } from '@/features/chat/turns/StreamController';
import { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import { ClaudeTaskResultInterpreter } from '@/providers/claude/runtime/ClaudeTaskResultInterpreter';

const cleanups: Array<() => void> = [];

/** The one tool card the transcript shows for a call; agent calls render as ordinary cards. */
function toolCard(root: HTMLElement, id: string): HTMLElement {
  const cards = root.querySelectorAll<HTMLElement>(`.claudian-tool-call[data-tool-id="${id}"]`);
  expect(cards).toHaveLength(1);
  return cards[0];
}

/** Expands an agent call's card and returns it once its status reads `status`. */
function openAgentCard(root: HTMLElement, id: string, label: RegExp, status: string): HTMLElement {
  const card = toolCard(root, id);
  expect(card.classList.contains('claudian-agent-tool-call')).toBe(true);
  expect(within(card).getByLabelText(`Status: ${status}`)).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: label, hidden: true }));
  return card;
}

const childResult = (message: ChatMessage, agentId: string, childId: string) =>
  message.toolCalls?.find(call => call.id === agentId)?.subagent?.toolCalls.find(call => call.id === childId)?.result;

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function createSession(providerId?: ProviderCapabilities['providerId']) {
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  const turns = new TurnCoordinator();
  const state = new ChatState({}, undefined, turns);
  const subagents = new SubagentManager(info => stream.subagents.onAsyncSubagentStateChange(info), new ClaudeTaskResultInterpreter());
  const stream: StreamController = new StreamController({ plugin, state, subagentManager: subagents,
    get renderer() { return transcript.renderer; }, getMessagesEl: () => transcript.messagesEl,
    getProviderId: () => providerId ?? 'claude', updateQueueIndicator: () => undefined });
  const transcript: SessionTranscript = new SessionTranscript(state, stream, subagents);
  let nextId = 0;
  const host = { state, stream, turns, get renderer() { return transcript.renderer; }, createMessageId: () => `message-${++nextId}` };
  const response = new ResponseStream(host);
  const background = new BackgroundResponses(host);
  let sequence = 0;
  const scope = (): ProviderRequestedEventScope => ({ kind: 'requested', sessionInstanceId: 'native', executionId: 'execution', turnId: 'turn', sequence: ++sequence });
  const emit = (event: Omit<ProviderExecutionEvent, 'scope'>) => response.handleEvent({ ...event, scope: scope() } as ProviderExecutionEvent);
  const createRenderer = (root: HTMLElement) => new MessageRenderer(plugin, new Component(), root, undefined, undefined,
    providerId ? () => ({ providerId } as ProviderCapabilities) : undefined);
  const attach = () => {
    const root = document.body.createDiv();
    const renderer = createRenderer(root);
    transcript.attach(renderer, root, () => 'Welcome');
    return root;
  };
  const finish = () => response.finish(response.active!, { interrupted: false, failed: false });
  cleanups.push(() => { transcript.detach(); stream.dispose(); subagents.clear(); });
  return { state, stream, transcript, response, background, host, emit, attach, finish, createRenderer };
}

it.each(['text', 'thinking'] as const)('reattaches during %s without losing open blocks, child output, or live tools', async openKind => {
  const clock = testClock();
  vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
  const control = (await createSession());
  const moved = (await createSession());
  control.attach();
  const oldRoot = moved.attach();
  for (const session of [control, moved]) {
    session.response.start();
    await session.emit({ type: `${openKind}_delta`, text: 'Before ' } as Omit<ProviderExecutionEvent, 'scope'>);
  }
  moved.transcript.detach();
  oldRoot.remove();
  clock.advance({ seconds: 2 });
  for (const session of [control, moved]) {
    await session.emit({ type: `${openKind}_delta`, text: 'detached.' } as Omit<ProviderExecutionEvent, 'scope'>);
  }
  const root = moved.attach();
  for (const session of [control, moved]) {
    await session.emit({ type: `${openKind}_delta`, text: ' Reattached.' } as Omit<ProviderExecutionEvent, 'scope'>);
    await session.stream.handleStreamChunk({ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'note.md' } }, session.response.active!);
    await session.stream.handleStreamChunk({ type: 'tool_use', id: 'task', name: TOOL_SUBAGENT, input: { description: 'Research', run_in_background: false } }, session.response.active!);
  }
  // Detach with live tool cards; their later results must update a new view.
  moved.transcript.detach();
  root.remove();
  for (const session of [control, moved]) {
    await session.stream.handleStreamChunk({ type: 'subagent_tool_use', subagentId: 'task', id: 'child-read', name: 'Read', input: { file_path: 'child.md' } }, session.response.active!);
  }
  const finalRoot = moved.attach();
  for (const session of [control, moved]) {
    await session.stream.handleStreamChunk({ type: 'tool_result', id: 'read', content: 'Parent note.' }, session.response.active!);
    await session.stream.handleStreamChunk({ type: 'subagent_tool_result', subagentId: 'task', id: 'child-read', content: 'Child note.' }, session.response.active!);
    await session.stream.handleStreamChunk({ type: 'tool_result', id: 'task', content: 'Research finished.' }, session.response.active!);
    await session.emit({ type: 'text_delta', text: 'Final answer.' } as Omit<ProviderExecutionEvent, 'scope'>);
    await session.finish();
  }
  const projection = (session: Awaited<ReturnType<typeof createSession>>) => session.state.messages.map(({ content, contentBlocks, toolCalls }) => ({ content, contentBlocks, toolCalls }));
  expect(projection(moved)).toEqual(projection(control));
  expect(moved.state.messages[0].contentBlocks).toEqual([
    { type: openKind, content: 'Before detached. Reattached.', ...(openKind === 'thinking' ? { durationSeconds: 2 } : {}) },
    { type: 'tool_use', toolId: 'read' },
    { type: 'subagent', subagentId: 'task' },
    { type: 'text', content: 'Final answer.' },
  ]);
  expect(within(finalRoot).getByText('Final answer.')).toBeTruthy();
  fireEvent.click(within(finalRoot).getByRole('button', { name: 'Worked' }));
  expect(within(finalRoot).getByRole('button', { name: /Read.*note.md/ })).toBeTruthy();
  const card = openAgentCard(finalRoot, 'task', /^Agent: Research/, 'completed');
  expect(card.querySelector('.claudian-tool-content')?.textContent).toContain('Research finished.');
  // The child's own steps live on the agent's record (shown in the task panel), not in the transcript.
  expect(childResult(moved.state.messages[0], 'task', 'child-read')).toBe('Child note.');
});

it('reattaches a reserved background response before its buffered output completes', async () => {
  const session = (await createSession());
  session.attach();
  const scope = { kind: 'background' as const, sessionInstanceId: 'native', turnId: 'background', sequence: 1 };
  session.background.reserve('binding', 'background');
  await session.background.handle('binding', { type: 'text_delta', text: 'Before.', scope }, () => true);
  session.transcript.detach();
  renderSessionTaskNotification(session.host, 'Task finished.', undefined, scope);
  const root = session.attach();
  await session.background.handle('binding', { type: 'text_delta', text: 'After.', scope: { ...scope, sequence: 2 } }, () => true);
  await session.background.handle('binding', { type: 'background_turn_completed', reason: 'completed', scope: { ...scope, sequence: 3 } }, () => true);
  expect(session.state.messages.map(message => message.contentBlocks)).toEqual([
    [{ type: 'text', content: 'Before.' }], [{ type: 'task_notification', content: 'Task finished.' }], [{ type: 'text', content: 'After.' }],
  ]);
  expect(within(root).getByText('Before.')).toBeTruthy();
  expect(within(root).getByText('Task finished.')).toBeTruthy();
  expect(within(root).getByText('After.')).toBeTruthy();
});

it('keeps one live card when a buffered subagent resolves after reattachment', async () => {
  const session = (await createSession());
  const previous = session.attach();
  session.response.start();
  await session.stream.handleStreamChunk({ type: 'tool_use', id: 'task', name: TOOL_SUBAGENT, input: { description: 'Research' } }, session.response.active!);
  session.transcript.detach();
  previous.remove();
  const root = session.attach();
  await session.stream.handleStreamChunk({ type: 'subagent_tool_use', subagentId: 'task', id: 'child-read', name: 'Read', input: { file_path: 'child.md' } }, session.response.active!);
  await session.stream.handleStreamChunk({ type: 'subagent_tool_result', subagentId: 'task', id: 'child-read', content: 'Child note.' }, session.response.active!);
  await session.stream.handleStreamChunk({ type: 'tool_result', id: 'task', content: 'Research finished.' }, session.response.active!);
  const card = openAgentCard(root, 'task', /^Agent: Research/, 'completed');
  expect(card.querySelector('.claudian-tool-content')?.textContent).toContain('Research finished.');
  expect(childResult(session.state.messages[0], 'task', 'child-read')).toBe('Child note.');
  await session.finish();
});

it.each<[string, ProviderCapabilities['providerId'], Pick<ChatMessage, 'toolCalls' | 'contentBlocks'>, RegExp, string]>([
  ['a managed-agent task whose block hint makes it async', 'claude', {
    toolCalls: [{ id: 'task', name: TOOL_SUBAGENT, input: { description: 'Research' }, status: 'completed', result: 'Launched.',
      subagent: { id: 'task', description: 'Research', prompt: '', mode: 'sync', status: 'completed', result: 'Research done.', toolCalls: [], isExpanded: false } }],
    contentBlocks: [{ type: 'subagent', subagentId: 'task', mode: 'async' }],
  }, /^Agent: Research/, 'Research done.'],
  ['a finished Codex spawn whose result arrives through wait', 'codex', {
    toolCalls: [
      { id: 'spawn', name: TOOL_SPAWN_AGENT, input: { message: 'Inspect utils.ts.', model: 'gpt-5.4-mini' }, status: 'completed',
        result: '{"agent_id":"agent-1","nickname":"Zeno"}',
        subagent: { id: 'spawn', description: 'Zeno', prompt: 'Inspect utils.ts.', status: 'running', toolCalls: [], isExpanded: false } },
      { id: 'wait', name: TOOL_WAIT_AGENT, input: { targets: ['agent-1'] }, status: 'completed',
        result: '{"status":{"agent-1":{"completed":"Patched utils.ts."}},"timed_out":false}' },
    ],
    contentBlocks: [{ type: 'tool_use', toolId: 'spawn' }, { type: 'tool_use', toolId: 'wait' }],
  }, /^Start agent: Inspect utils\.ts\./, 'Patched utils.ts.'],
])('renders %s the same on reattach as on first hydration', async (_name, providerId, response, label, result) => {
  const clock = testClock();
  const session = (await createSession(providerId));
  session.state.messages = [
    { id: 'prompt', role: 'user', content: 'Go.', timestamp: clock().getTime() },
    { id: 'answer', role: 'assistant', content: '', timestamp: clock().getTime(), durationSeconds: 1,
      ...structuredClone(response) },
  ];
  // First hydration renders the restored conversation without live hooks.
  const hydrated = document.body.createDiv();
  session.createRenderer(hydrated).renderMessages(session.state.messages, () => 'Welcome');
  const reattached = session.attach();

  const transcript = (root: HTMLElement) => [...root.querySelectorAll('.claudian-message')].map(el => el.outerHTML);
  expect(transcript(reattached)).toEqual(transcript(hydrated));
  // One completed card per agent call in both renders, showing the agent's result; Codex's wait folds into its spawn.
  for (const root of [hydrated, reattached]) {
    const card = openAgentCard(root, response.toolCalls![0].id, label, 'completed');
    expect(card.querySelector('.claudian-tool-content')?.textContent).toContain(result);
    expect(root.querySelectorAll('.claudian-tool-call')).toHaveLength(1);
  }
});

it('keeps a lifecycle update for an unrendered earlier turn out of the streaming reply', async () => {
  const clock = testClock();
  const session = (await createSession('codex'));
  const filler = Array.from({ length: 25 }, (_, index): ChatMessage[] => [
    { id: `u${index}`, role: 'user', content: `Prompt ${index}`, timestamp: clock().getTime() },
    { id: `a${index}`, role: 'assistant', content: `Answer ${index}`, timestamp: clock().getTime(), durationSeconds: 1 },
  ]).flat();
  session.state.messages = [
    { id: 'prompt', role: 'user', content: 'Spawn.', timestamp: clock().getTime() },
    { id: 'answer', role: 'assistant', content: '', timestamp: clock().getTime(), durationSeconds: 1,
      toolCalls: [{ id: 'spawn', name: TOOL_SPAWN_AGENT, input: { message: 'Inspect utils.ts.' }, status: 'running' }],
      contentBlocks: [{ type: 'tool_use', toolId: 'spawn' }] },
    ...filler,
  ];
  const root = session.attach();
  session.response.start();
  await session.emit({ type: 'text_delta', text: 'Working.' } as Omit<ProviderExecutionEvent, 'scope'>);
  expect(root.querySelector('[data-message-id="answer"]')).toBeNull();

  expect(session.stream.subagents.handleSubagentUpdate({ id: 'spawn', description: 'Zeno', prompt: 'Inspect utils.ts.',
    status: 'completed', result: 'Patched utils.ts.', toolCalls: [], isExpanded: false })).toBe(true);
  expect(root.querySelectorAll('.claudian-agent-tool-call, [data-tool-id="spawn"]')).toHaveLength(0);
  session.transcript.renderer!.revealEarlierMessages(true);
  // The update still reaches the earlier message it belongs to.
  expect(session.state.messages[1].toolCalls?.[0].subagent).toMatchObject({ status: 'completed', result: 'Patched utils.ts.' });
  const card = toolCard(root, 'spawn');
  expect(card.classList.contains('claudian-agent-tool-call')).toBe(true);
  expect(root.querySelector('[data-message-id="answer"]')!.contains(card)).toBe(true);
  expect(root.querySelectorAll('.claudian-agent-tool-call')).toHaveLength(1);
  await session.finish();
});

it('keeps a background task from a settled response connected across reattachment', async () => {
  const session = (await createSession());
  const previous = session.attach();
  session.response.start();
  await session.stream.handleStreamChunk({ type: 'tool_use', id: 'task', name: TOOL_SUBAGENT,
    input: { description: 'Survey', prompt: 'Survey the vault.', run_in_background: true } }, session.response.active!);
  await session.stream.handleStreamChunk({ type: 'tool_result', id: 'task', content: 'agentId: child-1' }, session.response.active!);
  await session.emit({ type: 'text_delta', text: 'Started.' } as Omit<ProviderExecutionEvent, 'scope'>);
  await session.finish();
  session.transcript.detach();
  previous.remove();

  const root = session.attach();
  fireEvent.click(within(root).getByRole('button', { name: 'Worked' }));
  expect(within(toolCard(root, 'task')).getByLabelText('Status: running')).toBeTruthy();
  await session.stream.subagents.handleAsyncSubagentCompletion({ type: 'async_subagent_completion', providerSessionId: 'native',
    taskId: 'child-1', status: 'completed', result: 'Survey complete.' });
  const card = openAgentCard(root, 'task', /^Agent: Survey/, 'completed');
  expect(within(card).queryByLabelText('Status: running')).toBeNull();
  expect(card.querySelector('.claudian-tool-content')?.textContent).toContain('Survey complete.');
});
