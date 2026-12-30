/** @vitest-environment jsdom */
import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createHarness as createExecutionHarness, FakeBranchSession } from '@test/helpers/ChatExecutionHarness';
import { createConversationPorts } from '@test/helpers/ConversationPorts';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionRuntimePool } from '@test/helpers/features/chat/SessionRuntimePoolHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ChatMessage, Conversation, ToolCallInfo } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { ConversationController } from '@/features/chat/conversation/ConversationController';
import { LinkedContentController } from '@/features/chat/linked-content';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { createResponseTextBlock } from '@/features/chat/rendering/ResponseLayout';
import { createThinkingBlock, finalizeThinkingBlock } from '@/features/chat/rendering/ThinkingBlockRenderer';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import { ChatState } from '@/features/chat/state/ChatState';
import { destroyTab } from '@/features/chat/tabs/TabLifecycle';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import { setLocale, t } from '@/i18n/i18n';
import { mapOpencodeNativeMessages } from '@/providers/opencode/history/OpencodeHistoryStore';
import { piProviderRegistration } from '@/providers/pi/registration';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

let defaultHost: Awaited<ReturnType<typeof createChatFeatureHost>>;

function setup(providerId = 'claude', capabilities = ProviderRegistry.getCapabilities(providerId)) {
  const messagesEl = document.body.createDiv();
  const fork = vi.fn().mockResolvedValue(undefined);
  const renderer = new MessageRenderer(
    defaultHost,
    new Component(),
    messagesEl, undefined, fork, () => capabilities,
  );
  return { renderer, messagesEl, fork };
}

const messages: ChatMessage[] = [
  { id: 'u1', role: 'user', content: 'Fix this', timestamp: 1, userMessageId: 'native-u1' },
  { id: 'a1', role: 'assistant', content: 'Checking the code.', timestamp: 2,
    contentBlocks: [{ type: 'text', content: 'Checking the code.' }] },
  { id: 'a2', role: 'assistant', content: 'Fixed the bug.', timestamp: 3,
    assistantMessageId: 'native-a2', durationSeconds: 65, completedAt: 5,
    contentBlocks: [
      { type: 'thinking', content: 'Check the edge case.' },
      { type: 'text', content: 'Fixed the bug.' },
    ] },
];

const INTERRUPTED = 'Interrupted · What should Claudian do instead?';

/** The interrupted disclosure's header is the interrupt indicator itself, never repeated in its body. */
function expectInterruptHeader(header: HTMLElement, history: HTMLElement): void {
  expect([header.querySelector('.claudian-interrupted')?.textContent, header.querySelector('.claudian-interrupted-hint')?.textContent])
    .toEqual(['Interrupted', '· What should Claudian do instead?']);
  expect(history.querySelector('.claudian-interrupted, .claudian-interrupted-hint')).toBeNull();
}

beforeEach(async () => {
  document.body.replaceChildren();
  defaultHost = await createChatFeatureHost();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

it.each([false, true])('collapses completed history above the answer and puts copy, fork, time below it (compaction: %s)', async compaction => {
  const { renderer, messagesEl, fork } = setup();
  const historyMessages: ChatMessage[] = [...messages];
  if (compaction) historyMessages.splice(2, 0, {
    id: 'compact', role: 'assistant', content: '', timestamp: testDate().getTime(),
    contentBlocks: [{ type: 'context_compacted' }],
  });
  renderer.renderMessages(historyMessages, () => 'Hello');
  await Promise.resolve();
  const header = within(messagesEl).getByRole('button', { name: 'Worked for 01:05' });
  expect(header.hasAttribute('aria-label')).toBe(false);
  expect(header.hasAttribute('title')).toBe(false);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  expect(history.hidden).toBe(true);
  expect(history.textContent).toContain('Checking the code.');
  expect(history.textContent).toContain('Check the edge case.');
  expect(history.contains(within(messagesEl).queryByText('Conversation compacted'))).toBe(compaction);
  expect(history.textContent).not.toContain('Fixed the bug.');
  fireEvent.click(header);
  expect(history.hidden).toBe(false);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  const thinking = within(history).getByRole('button', { name: 'Thought' });
  expect(thinking.hasAttribute('aria-label')).toBe(false);
  expect(thinking.hasAttribute('title')).toBe(false);
  fireEvent.keyDown(thinking, { key: 'Enter' });
  expect(thinking.getAttribute('aria-expanded')).toBe('true');
  expect((await axe(history)).violations).toEqual([]);
  fireEvent.click(header);
  expect(history.hidden).toBe(true);

  const answer = messagesEl.querySelector<HTMLElement>('[data-message-id="a2"]')!;
  const copy = within(answer).getByRole('button', { name: 'Copy message' });
  const forkButton = within(answer).getByRole('button', { name: 'Fork conversation' });
  const time = copy.parentElement!.querySelector('.claudian-message-timestamp')!;
  expect(copy.parentElement).toBe(forkButton.parentElement);
  expect(copy.parentElement).toBe(time.parentElement);
  expect(Array.from(copy.parentElement!.children)).toEqual([copy, forkButton, time]);
  fireEvent.click(copy);
  fireEvent.click(forkButton);
  await Promise.resolve();
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Fixed the bug.');
  expect(fork).toHaveBeenCalledWith('a2');
  const user = messagesEl.querySelector<HTMLElement>('[data-message-id="u1"]')!;
  expect(within(user).getByRole('button', { name: 'Copy message' }).nextElementSibling)
    .toBe(user.querySelector('.claudian-message-timestamp'));
  expect((await axe(answer)).violations).toEqual([]);
  renderer.dispose();
});

it('keeps live and finalized thinking accessible without hover tooltip attributes', async () => {
  const host = document.body.createDiv();
  const state = createThinkingBlock(host, { startTime: Date.now() });
  const header = within(host).getByRole('button', { name: 'Thinking 0s...' });
  expect(header.hasAttribute('aria-label')).toBe(false);
  expect(header.hasAttribute('title')).toBe(false);
  fireEvent.keyDown(header, { key: ' ' });
  expect(header.getAttribute('aria-expanded')).toBe('true');
  finalizeThinkingBlock(state, 0);
  expect(within(host).getByRole('button', { name: /^Thought for \d+s$/ })).toBe(header);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  fireEvent.keyDown(header, { key: ' ' });
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(state.contentEl.classList.contains('claudian-hidden')).toBe(false);
  expect((await axe(host)).violations).toEqual([]);
});

it('keeps live output in place until completion, then preserves the same content elements', async () => {
  const { renderer, messagesEl } = setup();
  const msg: ChatMessage = { id: 'live', role: 'assistant', content: 'Done.', timestamp: 4,
    contentBlocks: [{ type: 'thinking', content: 'Working' }, { type: 'text', content: 'Done.' }] };
  const el = renderer.addMessage(msg);
  const content = el.querySelector<HTMLElement>('.claudian-message-content')!;
  const work = content.createDiv({ cls: 'claudian-thinking-block', text: 'Working' });
  const answer = createResponseTextBlock(content);
  answer.setText('Done.');
  expect(within(messagesEl).queryByRole('button', { name: /Worked/ })).toBeNull();
  expect(work.parentElement).toBe(content);
  msg.durationSeconds = 0;
  renderer.finalizeResponse(msg, [msg]);
  const header = within(messagesEl).getByRole('button', { name: 'Worked for 00:00' });
  expect(work.parentElement!.hidden).toBe(true);
  expect(answer.parentElement).toBe(content);
  header.focus();
  expect(document.activeElement).toBe(header);
  expect(header.getAttribute('type')).toBe('button');
  renderer.dispose();
});

it('shows the time of a reply without work as text, with nothing to open', () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([{ id: 'plain', role: 'assistant', content: 'Hello.', timestamp: 4, durationSeconds: 3,
    contentBlocks: [{ type: 'text', content: 'Hello.' }] }], () => 'Hi');
  expect(within(messagesEl).getByText('Worked for 00:03')).toBeDefined();
  expect(within(messagesEl).queryByRole('button', { name: /Worked for/ })).toBeNull();
  renderer.dispose();
});

it('shows no time for a reply without work that took under a second', () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([{ id: 'instant', role: 'assistant', content: 'Hello.', timestamp: 4, durationSeconds: 0,
    contentBlocks: [{ type: 'text', content: 'Hello.' }] }], () => 'Hi');
  expect(within(messagesEl).getByText('Hello.')).toBeDefined();
  expect(within(messagesEl).queryByText(/Worked/)).toBeNull();
  renderer.dispose();
});

it('leaves unsuccessful output expanded', () => {
  const { renderer } = setup();
  const msg: ChatMessage = { id: 'failed', role: 'assistant', content: 'Partial', timestamp: 4,
    contentBlocks: [{ type: 'text', content: 'Partial' }] };
  const el = renderer.addMessage(msg);
  el.querySelector('.claudian-message-content')!.createDiv({ cls: 'claudian-text-block', text: 'Partial' });
  renderer.finalizeResponse(msg, [msg], false);
  expect(within(el).queryByRole('button', { name: /^(Worked|Interrupted)/ })).toBeNull();
  expect(within(el).getByText('Partial').closest('[hidden]')).toBeNull();
  expect(within(el).getByRole('button', { name: 'Copy message' })).toBeDefined();
  renderer.dispose();
});

it('hands folded work text to Obsidian only when its disclosure first opens', async () => {
  const { renderer, messagesEl } = setup();
  const hostMarkdown = () => vi.mocked(MarkdownRenderer.render).mock.calls.map(([, markdown]) => markdown);
  vi.mocked(MarkdownRenderer.render).mockClear();
  renderer.renderMessages(messages, () => 'Hello');
  await Promise.resolve();
  expect(hostMarkdown()).toEqual(['Fix this', 'Fixed the bug.']);

  const header = within(messagesEl).getByRole('button', { name: 'Worked for 01:05' });
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  fireEvent.click(header);
  expect(hostMarkdown()).toEqual(['Fix this', 'Fixed the bug.', 'Checking the code.']);
  // Folded text keeps its own copy action once rendered.
  expect(within(history).getByRole('button', { name: 'Copy message' })).toBeDefined();
  fireEvent.click(header);
  fireEvent.click(header);
  expect(hostMarkdown()).toHaveLength(3);
  renderer.dispose();
});

it('keeps a notification another automatic reply answered outside an interrupted turn\'s fold', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([
    messages[0],
    { id: 'working', role: 'assistant', content: 'Working', timestamp: 2, turnId: 'turn',
      contentBlocks: [{ type: 'text', content: 'Working' }] },
    { id: 'notification', role: 'assistant', content: '', timestamp: 3, isAutomaticResponse: true,
      contentBlocks: [{ type: 'task_notification', content: 'Agent done' }] },
    { id: 'background', role: 'assistant', content: 'Background answer', timestamp: 4, isAutomaticResponse: true,
      turnId: 'background-turn', durationSeconds: 2, contentBlocks: [{ type: 'text', content: 'Background answer' }] },
    { id: 'stopped', role: 'assistant', content: 'More', timestamp: 5, turnId: 'turn', isInterrupt: true,
      contentBlocks: [{ type: 'text', content: 'More' }] },
  ], () => 'Hello');
  await Promise.resolve();
  const header = within(messagesEl).getByRole('button', { name: INTERRUPTED });
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  expect(history.textContent).toContain('Working');
  expect(history.textContent).toContain('More');
  const notification = within(messagesEl).getByRole('button', { name: 'Task notification' });
  expect(history.contains(notification)).toBe(false);
  expect(within(messagesEl).getByText('Background answer').closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('folds a partial-text interruption under a disclosure headed by the interrupt indicator', async () => {
  const { renderer, messagesEl } = setup('codex');
  renderer.renderMessages([
    messages[0],
    { id: 'partial', role: 'assistant', content: 'Partial answer', timestamp: 4, isInterrupt: true,
      durationSeconds: 12, contentBlocks: [{ type: 'text', content: 'Partial answer' }] },
  ], () => 'Hello');
  await Promise.resolve();
  const header = within(messagesEl).getByRole('button', { name: INTERRUPTED });
  expect(within(messagesEl).queryByRole('button', { name: /^Worked/ })).toBeNull();
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  const answer = within(messagesEl).getByText('Partial answer');
  expectInterruptHeader(header, history);
  expect(answer.closest('[hidden]')).toBe(history);
  expect(within(messagesEl.querySelector<HTMLElement>('[data-message-id="partial"]')!)
    .queryByRole('button', { name: 'Copy message' })).toBeNull();
  fireEvent.click(header);
  expect(answer.closest('[hidden]')).toBeNull();
  expect((await axe(messagesEl)).violations).toEqual([]);
  renderer.dispose();
});

it('copies retired interruption markup as ordinary message text', async () => {
  const { renderer, messagesEl } = setup();
  const marker = '<span class="claudian-interrupted">Interrupted</span> <span class="claudian-interrupted-hint">· What should Claudian do instead?</span>';
  renderer.renderStoredMessage({ id: 'legacy', role: 'assistant', timestamp: 5,
    content: `Partial answer\n\n${marker}` });
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Copy message' }));
  await Promise.resolve();
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`Partial answer\n\n${marker}`);
  expect(messagesEl.querySelectorAll('.claudian-interrupted')).toHaveLength(0);
  expect(await axe(messagesEl)).toHaveNoViolations();
  renderer.dispose();
});

it('keeps separate completed turns with timestamps in their own action rows', () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([...messages,
    { id: 'u2', role: 'user', content: 'Next', timestamp: 6 },
    { id: 'a3', role: 'assistant', content: 'Next answer', timestamp: 7, durationSeconds: 90, completedAt: 10 },
  ], () => 'Hello');
  const labels = within(messagesEl).getAllByText(/^Worked for/);
  expect(labels.map(label => label.textContent)).toEqual(['Worked for 01:05', 'Worked for 01:30']);
  const times = messagesEl.querySelectorAll('.claudian-message-timestamp');
  expect(times).toHaveLength(4);
  for (const time of times) expect(time.parentElement!.lastElementChild).toBe(time);
  renderer.dispose();
});

it.each([true, false])('keeps the final answer visible with fallback tools (content blocks: %s)', async (withBlocks) => {
  const { renderer, messagesEl } = setup();
  renderer.renderStoredMessage({
    id: 'fallback', role: 'assistant', content: 'The final answer.', timestamp: 10, durationSeconds: 5,
    ...(withBlocks ? { contentBlocks: [{ type: 'text' as const, content: 'The final answer.' }] } : {}),
    toolCalls: [{ id: 'read', name: 'Read', input: { file_path: 'README.md' }, status: 'completed', result: 'File contents' }],
  });
  await Promise.resolve();
  const header = within(messagesEl).getByRole('button', { name: 'Worked for 00:05' });
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  expect(history.textContent).not.toContain('The final answer.');
  expect(within(messagesEl).getByText('The final answer.').closest('[hidden]')).toBeNull();
  expect(history.querySelector('.claudian-tool-call')).not.toBeNull();
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Copy message' }));
  await Promise.resolve();
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('The final answer.');
  renderer.dispose();
});

it.each(['claude', 'codex'])('folds a replayed %s interruption under one disclosure headed by its marker', async provider => {
  const { renderer, messagesEl } = setup(provider);
  const read: ToolCallInfo = { id: 'read', name: 'Read', input: { file_path: 'note.md' }, status: 'completed', result: 'Note' };
  const interrupted: ChatMessage = { id: 'interrupted', role: 'assistant', content: 'Partial answer', timestamp: 3,
    assistantMessageId: 'native-interrupted', toolCalls: [read], contentBlocks: [
      { type: 'thinking', content: 'Still working' },
      { type: 'tool_use', toolId: 'read' },
      { type: 'text', content: 'Partial answer' },
    ] };
  // Claude JSONL records a user-role bracket marker; Codex records an aborted turn as an empty assistant bubble.
  const marker: ChatMessage = provider === 'claude'
    ? { id: 'marker', role: 'user', content: '[Request interrupted by user]', timestamp: 4, isInterrupt: true }
    : { id: 'marker', role: 'assistant', content: '', timestamp: 4, isInterrupt: true };
  renderer.renderMessages([
    messages[0],
    provider === 'codex' ? { ...interrupted, durationSeconds: 9 } : interrupted,
    marker,
    { id: 'u2', role: 'user', content: 'Next prompt', timestamp: 5 },
    { id: 'a3', role: 'assistant', content: 'Next answer', timestamp: 6, durationSeconds: 3, completedAt: 7,
      assistantMessageId: 'native-a3',
      contentBlocks: [{ type: 'thinking', content: 'Next work' }, { type: 'text', content: 'Next answer' }] },
  ], () => 'Hello');
  await Promise.resolve();

  // An interrupted turn has no answer to copy or fork from; the completed turn keeps both.
  const actions = (id: string) => within(messagesEl.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!)
    .queryAllByRole('button', { name: /^(Copy message|Fork conversation)$/ }).map(button => button.getAttribute('aria-label'));
  expect(actions('interrupted')).toEqual([]);
  expect(actions('a3')).toEqual(['Copy message', 'Fork conversation']);

  expect(Array.from(messagesEl.querySelectorAll<HTMLElement>('.claudian-message'), el => el.dataset.messageId))
    .toEqual(['u1', 'interrupted', 'u2', 'a3']);
  const header = within(messagesEl).getByRole('button', { name: INTERRUPTED });
  expect(header.getAttribute('type')).toBe('button');
  expect(header.getAttribute('aria-expanded')).toBe('false');
  const history = document.getElementById(header.getAttribute('aria-controls')!)!;
  const turn = messagesEl.querySelector<HTMLElement>('[data-message-id="interrupted"] .claudian-message-content')!;
  expect(Array.from(turn.querySelectorAll<HTMLElement>(':scope > * > :not([hidden])'))).toEqual([header]);
  expect(messagesEl.querySelectorAll('.claudian-interrupted')).toHaveLength(1);
  expectInterruptHeader(header, history);
  expect(within(messagesEl).getByText('Partial answer').closest('[hidden]')).toBe(history);
  expect(history.lastElementChild!.contains(within(messagesEl).getByText('Partial answer'))).toBe(true);
  expect(within(messagesEl).getByRole('button', { name: 'Worked for 00:03' })).toBeDefined();
  expect(within(messagesEl).getByText('Next answer').closest('[hidden]')).toBeNull();

  header.focus();
  expect(document.activeElement).toBe(header);
  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(history.hidden).toBe(false);
  const tool = within(history).getByRole('button', { name: /Read.*note\.md/ });
  const thinking = within(history).getByRole('button', { name: 'Thought' });
  expect(thinking.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect((await axe(messagesEl)).violations).toEqual([]);
  fireEvent.click(header);
  expect(history.hidden).toBe(true);
  renderer.dispose();
});

it('keeps a bare interrupt marker visible when its turn produced no output', () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([
    messages[0],
    { id: 'marker', role: 'user', content: '[Request interrupted by user]', timestamp: 4, isInterrupt: true },
  ], () => 'Hello');
  expect(within(messagesEl).queryByRole('button', { name: /^Interrupted/ })).toBeNull();
  expect(within(messagesEl).getByText('Interrupted').closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('offers fork on the final live response of a multi-message turn', async () => {
  const { renderer, messagesEl, fork } = setup();
  for (const message of messages) {
    const el = renderer.addMessage(message);
    if (message.role === 'assistant') {
      const text = el.querySelector('.claudian-message-content')!.createDiv({ cls: 'claudian-text-block' });
      await renderer.renderContent(text, message.content);
    }
  }
  renderer.finalizeResponse(messages[2], messages);
  const response = messagesEl.querySelector<HTMLElement>('[data-message-id="a2"]')!;
  fireEvent.click(within(response).getByRole('button', { name: 'Fork conversation' }));
  await Promise.resolve();
  expect(fork).toHaveBeenCalledWith('a2');
  renderer.dispose();
});

it('offers OpenCode fork on every checkpointed reply and keeps it when another turn starts', async () => {
  const { renderer, messagesEl, fork } = setup('opencode');
  const latest: ChatMessage = { id: 'a3', role: 'assistant', content: 'Latest answer', timestamp: 7,
    assistantMessageId: 'native-a3' };
  renderer.renderMessages([...messages, { id: 'u2', role: 'user', content: 'Next', timestamp: 6 }, latest], () => 'Hello');
  const forkTargets = () => within(messagesEl).getAllByRole('button', { name: 'Fork conversation' })
    .map(button => button.closest('[data-message-id]')?.getAttribute('data-message-id'));
  expect(forkTargets()).toEqual(['a2', 'a3']);
  const earlier = within(messagesEl.querySelector<HTMLElement>('[data-message-id="a2"]')!)
    .getByRole('button', { name: 'Fork conversation' });
  expect(earlier.getAttribute('type')).toBe('button');
  fireEvent.click(earlier);
  await Promise.resolve();
  expect(fork).toHaveBeenCalledWith('a2');
  expect((await axe(messagesEl)).violations).toEqual([]);
  renderer.addMessage({ id: 'u3', role: 'user', content: 'Continue', timestamp: 8 });
  expect(forkTargets()).toEqual(['a2', 'a3']);
  renderer.dispose();
});

it('shows one task notification disclosure between the initial and automatic replies', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([
    { id: 'initial', role: 'assistant', content: 'Waiting for completion.', timestamp: 1,
      durationSeconds: 5, contentBlocks: [{ type: 'text', content: 'Waiting for completion.' }] },
    { id: 'automatic', role: 'assistant', isAutomaticResponse: true, content: 'The sleep finished successfully.', timestamp: 25,
      contentBlocks: [
        { type: 'task_notification', content: 'Background command completed (exit code 0).' },
        { type: 'thinking', content: 'Check the completed task.' },
        { type: 'text', content: 'The sleep finished successfully.' },
      ] },
  ], () => 'Hello');
  await Promise.resolve();

  const header = within(messagesEl).getByRole('button', { name: 'Task notification' });
  expect(header.getAttribute('type')).toBe('button');
  expect(header.getAttribute('aria-expanded')).toBe('false');
  const result = within(messagesEl).getByText('Background command completed (exit code 0).');
  expect(result.closest('[hidden]')).not.toBeNull();
  expect(within(messagesEl).getByText('Waiting for completion.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('The sleep finished successfully.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getAllByText(/^Worked/).map(label => label.textContent)).toEqual(['Worked for 00:05']);
  fireEvent.click(header);
  expect(result.closest('[hidden]')).toBeNull();
  expect(header.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(header);
  expect(result.closest('[hidden]')).not.toBeNull();
  header.focus();
  expect(document.activeElement).toBe(header);
  expect((await axe(messagesEl)).violations).toEqual([]);
  renderer.dispose();
});

it('folds requested commentary and its notification together before the final answer', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderStoredMessage({
    id: 'requested-with-notification', role: 'assistant', timestamp: 1,
    content: 'Initial reply.\n\nFollow-up reply.', durationSeconds: 5,
    contentBlocks: [
      { type: 'thinking', content: 'Initial reasoning.' },
      { type: 'text', content: 'Initial reply.' },
      { type: 'task_notification', content: 'The background result.' },
      { type: 'text', content: 'Follow-up reply.' },
    ],
  });
  await Promise.resolve();
  const work = within(messagesEl).getByRole('button', { name: 'Worked for 00:05' });
  const notification = within(messagesEl).getByRole('button', { name: 'Task notification', hidden: true });
  expect(notification.closest('[hidden]')).not.toBeNull();
  expect(within(messagesEl).getByText('Initial reply.').closest('[hidden]')).not.toBeNull();
  expect(within(messagesEl).getByText('Follow-up reply.').closest('[hidden]')).toBeNull();
  fireEvent.click(work);
  expect(within(messagesEl).getByText('Initial reasoning.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Initial reply.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Initial reply.').compareDocumentPosition(notification) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(notification.closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('nests a notification before the first output inside the requested work disclosure', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderStoredMessage({
    id: 'requested-after-notification', role: 'assistant', timestamp: 1,
    content: 'The requested answer.', durationSeconds: 5,
    contentBlocks: [
      { type: 'task_notification', content: 'Old task result.' },
      { type: 'thinking', content: 'Reasoning about the new request.' },
      { type: 'text', content: 'The requested answer.' },
    ],
  });
  await Promise.resolve();
  const notification = within(messagesEl).getByRole('button', { name: 'Task notification', hidden: true });
  const work = within(messagesEl).getByRole('button', { name: 'Worked for 00:05' });
  expect(notification.closest('[hidden]')).not.toBeNull();
  expect(within(messagesEl).getByText('Reasoning about the new request.').closest('[hidden]')).not.toBeNull();
  fireEvent.click(work);
  expect(within(messagesEl).getByText('Reasoning about the new request.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Old task result.').closest('[hidden]')).not.toBeNull();
  fireEvent.click(notification);
  expect(within(messagesEl).getByText('Old task result.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('The requested answer.').closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('finalizes each automatic response when multiple task notifications arrive consecutively', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([
    { id: 'first-automatic', role: 'assistant', isAutomaticResponse: true, timestamp: 1, content: 'First follow-up.',
      contentBlocks: [
        { type: 'task_notification', content: 'First result.' },
        { type: 'thinking', content: 'Processing the first result.' },
        { type: 'text', content: 'First follow-up.' },
      ] },
    { id: 'second-automatic', role: 'assistant', isAutomaticResponse: true, timestamp: 2, content: 'Second follow-up.',
      contentBlocks: [
        { type: 'task_notification', content: 'Second result.' },
        { type: 'text', content: 'Second follow-up.' },
      ] },
  ], () => 'Hello');
  await Promise.resolve();
  expect(within(messagesEl).getAllByRole('button', { name: 'Task notification' })).toHaveLength(2);
  expect(within(messagesEl).getByText('Processing the first result.').closest('[hidden]')).not.toBeNull();
  expect(within(messagesEl).getByText('First follow-up.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Second follow-up.').closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('keeps requested work on both sides of a mid-response notification in its own disclosure', async () => {
  const { renderer, messagesEl } = setup();
  renderer.renderStoredMessage({
    id: 'requested-mid-response', role: 'assistant', timestamp: 1,
    content: 'The requested answer.', durationSeconds: 5,
    contentBlocks: [
      { type: 'thinking', content: 'Work before notification.' },
      { type: 'task_notification', content: 'Old task result.' },
      { type: 'thinking', content: 'Work after notification.' },
      { type: 'text', content: 'The requested answer.' },
    ],
  });
  await Promise.resolve();
  expect(within(messagesEl).getByText('Work after notification.').closest('[hidden]')).not.toBeNull();
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Worked for 00:05' }));
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Task notification' }));
  expect(within(messagesEl).getByText('Old task result.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Work before notification.').closest('[hidden]')).toBeNull();
  expect(within(messagesEl).getByText('Work after notification.').closest('[hidden]')).toBeNull();
  renderer.dispose();
});

it('shows only final whole-turn OpenCode throughput across consecutive compactions', () => {
  const start = testDate().getTime();
  const { renderer, messagesEl } = setup('opencode');
  const history = mapOpencodeNativeMessages([
    { id: 'u', type: 'user', text: 'Work', time: { created: start } },
    { id: 'a1', type: 'assistant', time: { created: start + 100, completed: start + 1000 },
      finish: 'stop', tokens: { output: 10, reasoning: 2 }, content: [{ type: 'text', text: 'Before' }] },
    { id: 'c', type: 'compaction', status: 'completed', time: { created: start + 1100 } },
    { id: 'c-again', type: 'compaction', status: 'completed', time: { created: start + 1150 } },
    { id: 'a2', type: 'assistant', time: { created: start + 1200, completed: start + 3000 },
      finish: 'stop', tokens: { output: 20, reasoning: 3 }, content: [{ type: 'text', text: 'After' }] },
    { id: 'idle', type: 'idle', outcome: 'completed', time: { created: start + 3100 } },
  ]);
  renderer.renderMessages(history, () => 'Hello');

  expect(within(messagesEl).getByText('11.7 tok/s').getAttribute('aria-label')).toBe('35 tokens · 3s');
  expect(within(messagesEl).queryAllByText(/tok\/s/)).toHaveLength(1);
  renderer.dispose();
});

it('shows a restored agent card and the reasoning and first output breakdown', () => {
  const { renderer, messagesEl } = setup('antigravity');
  const agent = { id: 'spawn', description: 'Reader', isExpanded: false, status: 'completed' as const, toolCalls: [], result: 'Reported' };
  renderer.renderMessages([messages[0], {
    ...messages[2], turnStats: { outputTokens: 160, durationMs: 4440, reasoningTokens: 84, firstOutputMs: 1250 },
    toolCalls: [{ id: 'spawn', name: 'spawn_agent', status: 'completed', input: { target: 'Reader' }, subagent: agent }],
    contentBlocks: [{ type: 'tool_use', toolId: 'spawn' }, { type: 'text', content: 'Done' }],
  }], () => 'Hello');
  expect(within(messagesEl).getByText('36.0 tok/s').getAttribute('aria-label'))
    .toBe('160 tokens · 4.4s · 84 reasoning tokens · First output in 1.3s');
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Worked for 01:05' }));
  expect(within(messagesEl).getByRole('button', { name: 'Open Reader in the task panel' })).toBeDefined();
  renderer.dispose();
});

it.each(['claude', 'pi', 'opencode', 'codex', 'antigravity'])('shows native throughput for %s on replay', async (provider) => {
  const { renderer, messagesEl } = setup(provider);
  const response = { ...messages[2], turnStats: { outputTokens: 125, durationMs: 2500 } };
  renderer.renderMessages([messages[0], response], () => 'Hello');
  const stat = within(messagesEl).getByText('50.0 tok/s');
  expect(stat.parentElement).toBe(within(messagesEl).getAllByRole('button', { name: 'Copy message' }).at(-1)!.parentElement);
  // Obsidian renders aria-label tooltips; a title would add a duplicate browser tooltip.
  expect(stat.getAttribute('aria-label')).toBe('125 tokens · 2.5s');
  expect(stat.hasAttribute('title')).toBe(false);
  expect((await axe(messagesEl)).violations).toEqual([]);
  renderer.dispose();
});

it.each([
  { supported: false, turnStats: { outputTokens: 125, durationMs: 2500 } },
  { supported: true, turnStats: undefined },
])('omits unavailable or unsupported throughput (supported: $supported)', ({ supported, turnStats }) => {
  const { renderer, messagesEl } = setup('antigravity', {
    ...ProviderRegistry.getCapabilities('antigravity'), supportsResponseThroughput: supported,
  });
  renderer.renderMessages([messages[0], { ...messages[2], turnStats }], () => 'Hello');
  expect(within(messagesEl).getByText('Fixed the bug.')).toBeDefined();
  expect(within(messagesEl).queryByText(/tok\/s/)).toBeNull();
  renderer.dispose();
});

it.each([
  [2888, 118846, '24.3 tok/s', '2,888 tokens · 1m 58.8s'],
  [300, 119960, '2.5 tok/s', '300 tokens · 2m 0s'],
  [90, 3000, '30.0 tok/s', '90 tokens · 3s'],
])('summarizes %i tokens over %ims in the tooltip', (outputTokens, durationMs, rate, tooltip) => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([messages[0], { ...messages[2], turnStats: { outputTokens, durationMs } }], () => 'Hello');
  expect(within(messagesEl).getByText(rate).getAttribute('aria-label')).toBe(tooltip);
  renderer.dispose();
});

it('keeps time after throughput', () => {
  const { renderer, messagesEl } = setup();
  renderer.renderMessages([messages[0], { ...messages[2], turnStats: { outputTokens: 158, durationMs: 10000 } }], () => 'Hello');
  const stat = within(messagesEl).getByText('15.8 tok/s');
  const toolbar = stat.parentElement!;
  const copy = within(toolbar).getByRole('button', { name: 'Copy message' });
  const fork = within(toolbar).getByRole('button', { name: 'Fork conversation' });
  expect(Array.from(toolbar.children)).toEqual([copy, fork, stat, toolbar.querySelector('.claudian-message-timestamp')]);
  renderer.dispose();
});

it('renders accessible Pi branch controls at the prompt and disables them while busy', async () => {
  const messagesEl = document.body.createDiv();
  const navigate = vi.fn().mockResolvedValue(undefined);
  let busy = false;
  const renderer = new MessageRenderer(
    defaultHost,
    new Component(),
    messagesEl, undefined, undefined, () => ProviderRegistry.getCapabilities('pi'),
    { navigate, isBusy: () => busy },
  );
  const prompt: ChatMessage = { id: 'user', role: 'user', content: 'Try B', timestamp: 1,
    userMessageId: 'b', treeBranches: ['a', 'b'] };
  const previousSessionPrompt: ChatMessage = { id: 'previous-session', role: 'user', content: 'Earlier session',
    timestamp: 1, userMessageId: 'old-native-id' };
  renderer.renderMessages([messages[0], previousSessionPrompt, prompt], () => 'Hello');
  expect(within(messagesEl.querySelector('[data-message-id="previous-session"]') as HTMLElement)
    .queryByRole('button', { name: 'Branch from this prompt' })).toBeNull();
  expect(within(messagesEl.querySelector('[data-message-id="u1"]') as HTMLElement)
    .queryByRole('button', { name: 'Branch from this prompt' })).toBeNull();
  const edit = within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }) as HTMLButtonElement;
  const previous = within(messagesEl).getByRole('button', { name: 'Previous branch' }) as HTMLButtonElement;
  const next = within(messagesEl).getByRole('button', { name: 'Next branch' }) as HTMLButtonElement;
  const assertNativeTooltipsOnly = () => {
    for (const button of [edit, previous, next]) expect(button.hasAttribute('title')).toBe(false);
  };
  assertNativeTooltipsOnly();
  expect(edit.type).toBe('button');
  expect(next.disabled).toBe(true);
  expect(within(messagesEl).getByText('2/2')).toBeDefined();
  previous.focus();
  expect(document.activeElement).toBe(previous);
  fireEvent.click(previous);
  expect(navigate).toHaveBeenCalledWith('user', 'a');
  fireEvent.click(edit);
  expect(navigate).toHaveBeenCalledWith('user', undefined);
  busy = true;
  renderer.refreshBranchButtonState();
  expect(edit.disabled).toBe(true);
  expect(previous.disabled).toBe(true);
  assertNativeTooltipsOnly();
  fireEvent.click(previous);
  expect(navigate).toHaveBeenCalledTimes(2);
  busy = false;
  renderer.refreshBranchButtonState();
  expect(previous.disabled).toBe(false);
  expect(next.disabled).toBe(true);
  assertNativeTooltipsOnly();
  expect(await axe(messagesEl)).toHaveNoViolations();
  renderer.dispose();
});

it('shows the tree action from the second live prompt before native IDs arrive and enables it without reloading', async () => {
  const messagesEl = document.body.createDiv();
  const navigate = vi.fn().mockResolvedValue(undefined);
  let busy = true;
  const renderer = new MessageRenderer(
    defaultHost,
    new Component(),
    messagesEl, undefined, undefined, () => ProviderRegistry.getCapabilities('pi'),
    { navigate, isBusy: () => busy },
  );
  const first: ChatMessage = { ...messages[0], treeBranches: ['native-u1'] };
  renderer.addMessage(first);
  renderer.refreshBranchButtons([first]);
  expect(within(messagesEl).queryByRole('button', { name: 'Branch from this prompt' })).toBeNull();
  const second: ChatMessage = { id: 'u2', role: 'user', content: 'Second prompt', timestamp: 2 };
  renderer.addMessage(second);
  let edit = within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(true);
  expect(edit.getAttribute('aria-description')).toContain('response');
  expect(edit.hasAttribute('title')).toBe(false);
  busy = false;
  second.userMessageId = 'native-u2';
  renderer.refreshActionButtons(second, [first, second], 1);
  edit = within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  fireEvent.click(edit);
  expect(navigate).toHaveBeenCalledWith('u2', undefined);
  second.treeBranches = ['native-u2'];
  renderer.renderMessages([first, second], () => 'Hello');
  expect(within(messagesEl).getAllByRole('button', { name: 'Branch from this prompt' })).toHaveLength(1);
  expect(await axe(messagesEl)).toHaveNoViolations();
  renderer.dispose();
});

it.each([true, false])('enables branches after switching and native history correlation (initial ID: %s)', async hasNativeId => {
  const messagesEl = document.body.createDiv();
  const inputEl = document.body.createEl('textarea');
  const state = new ChatState();
  const first: ChatMessage = { ...messages[0], treeBranches: ['native-u1'] };
  const second: ChatMessage = { id: 'u2', role: 'user', content: 'Second prompt', timestamp: 2,
    treeBranches: ['native-u2'], ...(hasNativeId ? { userMessageId: 'native-u2' } : {}) };
  const plugin = await createChatFeatureHost({ updateConversation: vi.fn(),
    getConversationById: vi.fn().mockResolvedValue(conversationRecord('pi-chat', { providerId: 'pi', messages: [first, second] })),
    getConversationSummary: () => conversationRecord('pi-chat', { providerId: 'pi' }), projects: createProjectsFake() });
  const native = new FakeBranchSession('pi', 'pi-session-1');
  native.branchState = { branches: { 'native-u1': ['native-u1'], 'native-u2': ['native-u2'] }, userMessageIds: { u1: 'native-u1', u2: 'native-u2' } };
  native.navigateConversationBranch.mockResolvedValue({ status: 'committed', messages: [first] });
  const { coordinator, registry } = createExecutionHarness({
    resolveBackend: () => ({ providerId: 'pi', createSession: () => native }),
  });
  await coordinator.bindConversation({ conversationId: 'pi-chat', providerId: 'pi' });
  await coordinator.prepare();
  onTestFinished(async () => { await coordinator.dispose(); await registry.dispose(); });
  const renderer: MessageRenderer = new MessageRenderer(plugin,
    new Component(),
    messagesEl, undefined, undefined, () => ProviderRegistry.getCapabilities('pi'), {
      navigate: (id, target) => controller.navigateBranch(id, target),
      isBusy: () => state.isRewinding,
    });
  let welcomeEl: HTMLElement | null = null;
  const controller = new ConversationController({ plugin, state, renderer,
    ...createConversationPorts({ state, getInputEl: () => inputEl, getImageContextManager: () => null }),
    getWelcomeEl: () => welcomeEl, setWelcomeEl: (el: HTMLElement | null) => { welcomeEl = el; },
    getLinkedContentController: () => new LinkedContentController({ app: plugin.app, getExcludedTags: () => [] }),
    getExecutionCoordinator: () => coordinator,
  });
  state.currentConversationId = 'pi-chat';
  await controller.loadActive();
  expect((within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }) as HTMLButtonElement).disabled).toBe(!hasNativeId);
  await controller.save();
  const edit = within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  edit.click();
  await waitFor(() => expect(inputEl.value).toBe('Second prompt'));
  expect(native.navigateConversationBranch).not.toHaveBeenCalled();
  expect(await controller.commitBranchDraft()).toMatchObject({ status: 'committed' });
  expect(native.navigateConversationBranch).toHaveBeenCalledWith(expect.objectContaining({ userMessageId: 'native-u2' }));
  expect(state.messages).toEqual([first]);
  renderer.dispose();
});

it('orders the Pi prompt toolbar as branches, tree, copy, time through live and replay refreshes', async () => {
  const messagesEl = document.body.createDiv();
  const fork = vi.fn().mockResolvedValue(undefined);
  let busy = true;
  const renderer = new MessageRenderer(defaultHost,
    new Component(),
    messagesEl, undefined, fork, () => ProviderRegistry.getCapabilities('pi'),
    { navigate: vi.fn(), isBusy: () => busy });
  onTestFinished(() => renderer.dispose());
  const first: ChatMessage = { ...messages[0], treeBranches: ['native-u1'] };
  const prompt: ChatMessage = { id: 'second', role: 'user', content: 'Try B', timestamp: 2 };
  const reply: ChatMessage = { id: 'reply-b', role: 'assistant', content: 'Answer B', timestamp: 3,
    assistantMessageId: 'native-reply-b' };
  renderer.addMessage(first);
  renderer.addMessage(prompt);
  let promptEl = messagesEl.querySelector<HTMLElement>('[data-message-id="second"]')!;
  expect(within(promptEl).queryByRole('button', { name: 'Fork conversation' })).toBeNull();
  prompt.userMessageId = 'native-b';
  prompt.treeBranches = ['native-a', 'native-b'];
  const history = [first, prompt, reply];
  renderer.addMessage(reply);
  busy = false;
  renderer.refreshActionButtons(prompt, history, 1);
  const assertOrder = () => {
    const toolbar = promptEl.querySelector('.claudian-message-actions')!;
    const labels = Array.from(toolbar.children).map(child => child.classList.contains('claudian-message-timestamp')
      ? 'time' : child.getAttribute('aria-label'));
    expect(labels).toEqual(['Previous branch', 'Branch 2 of 2', 'Next branch', 'Branch from this prompt', 'Copy message', 'time']);
    expect(within(toolbar as HTMLElement).queryByRole('button', { name: 'Fork conversation' })).toBeNull();
    const markers = promptEl.querySelectorAll('.claudian-branch-marker');
    expect(markers).toHaveLength(1);
    expect(markers[0].parentElement).toBe(promptEl.querySelector('.claudian-message-content'));
    expect(markers[0].getAttribute('aria-hidden')).toBe('true');
    expect(messagesEl.querySelector('[data-message-id="u1"] .claudian-branch-marker')).toBeNull();
  };
  assertOrder();
  for (const name of ['Previous branch', 'Branch from this prompt', 'Copy message']) {
    const action = within(promptEl).getByRole('button', { name });
    action.focus();
    expect(document.activeElement).toBe(action);
    renderer.refreshBranchButtons(history);
    expect(document.activeElement).toBe(within(promptEl).getByRole('button', { name }));
    assertOrder();
  }
  renderer.renderMessages(history, () => 'Hello');
  promptEl = messagesEl.querySelector<HTMLElement>('[data-message-id="second"]')!;
  assertOrder();
  expect(await axe(promptEl)).toHaveNoViolations();
  prompt.treeBranches = ['native-b'];
  renderer.refreshBranchButtons(history);
  expect(promptEl.querySelector('.claudian-branch-marker')).toBeNull();
  expect(within(promptEl).getByRole('button', { name: 'Branch from this prompt' })).toBeTruthy();
});

it('previews a branch without saving it and restores history when focus leaves the composer', async () => {
  const prompt: ChatMessage = { id: 'second', role: 'user', content: 'Try B', timestamp: 2,
    userMessageId: 'native-b', treeBranches: ['native-b'] };
  const history = [{ ...messages[0], treeBranches: ['native-u1'] }, prompt, messages[2]];
  const native = new FakeBranchSession('pi', 'preview-session');
  ProviderRegistry.register('pi', { ...piProviderRegistration,
    createExecutionBackend: () => ({ providerId: 'pi', createSession: () => native }),
  });
  onTestFinished(() => ProviderRegistry.register('pi', piProviderRegistration));
  const conversation: Conversation = { id: 'pi-chat', providerId: 'pi', title: 'History', messages: history,
    sessionId: null, createdAt: testDate().getTime(), lastActivityAt: testDate().getTime() };
  const pool = createSessionRuntimePool(() => plugin);
  const messaging = new SessionMessagingService({
    getHost: () => plugin, getActiveConversationId: () => 'pi-chat', refreshModelControls: () => undefined,
  });
  const plugin: ChatFeatureHost = await createChatFeatureHost({
    sessionRuntimes: pool, bindSessionTools: id => messaging.bindSessionTools(id), updateConversation: vi.fn(), projects: createProjectsFake(),
    getConversationById: async id => (id === conversation.id ? conversation : null),
    executionPersistence: {
      registerExecutionBinding: vi.fn(), releaseExecutionBinding: vi.fn(),
      assertConversationExecutionAuthority: vi.fn(), recordConversationActivity: vi.fn(),
      persistExecutionSnapshot: async () => true,
    },
  });
  const component = new Component();
  const tab = await createTabRuntime({
    plugin, component, containerEl: document.body.createDiv(), conversation,
    mentionDataProvider: new VaultMentionDataProvider(plugin.app), getProviderCatalogConfig: () => null,
    isRuntimeLive: () => true, openConversation: async () => undefined, startNewConversation: async () => undefined,
  });
  onTestFinished(async () => { await destroyTab(tab); await pool.dispose(); await messaging.dispose(); component.unload(); });
  const { state, renderer } = tab;
  const { messagesEl, inputComposerEl, inputEl } = tab.dom;
  const controller = tab.controllers.conversationController;
  await tab.executionCoordinator.bindConversation({ conversationId: 'pi-chat', providerId: 'pi' });
  await tab.executionCoordinator.prepare();
  await tab.session.runtime.model.hydrate();
  const send = inputComposerEl.createEl('button', { text: 'Send', attr: { type: 'button' } });
  const outside = document.body.createEl('button', { text: 'Outside', attr: { type: 'button' } });
  renderer.renderMessages(history, () => 'Hello');
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Branch from this prompt' }));
  await waitFor(() => expect(inputEl.value).toBe('Try B'));
  expect(messagesEl.querySelector('[data-message-id="second"]')).toBeNull();
  expect(state.messages).toEqual(history);
  expect(native.navigateConversationBranch).not.toHaveBeenCalled();
  await controller.save();
  expect(plugin.updateConversation).toHaveBeenLastCalledWith('pi-chat', expect.objectContaining({ messages: history }));
  send.focus();
  expect(inputEl.value).toBe('Try B');
  inputEl.focus();
  inputEl.value = 'Edited draft';
  outside.focus();
  expect(inputEl.value).toBe('');
  expect(messagesEl.querySelector('[data-message-id="second"]')).not.toBeNull();
  expect(messagesEl.querySelector('[data-message-id="a2"]')).not.toBeNull();
  expect(native.navigateConversationBranch).not.toHaveBeenCalled();

});

it('defers Markdown for collapsed thinking and notifications until their own disclosure opens', async () => {
  const { renderer, messagesEl } = setup();
  vi.mocked(MarkdownRenderer.render).mockClear();
  renderer.renderStoredMessage({ id: 'lazy', role: 'assistant', timestamp: testDate().getTime(), content: 'Answer',
    contentBlocks: [{ type: 'thinking', content: '**Reasoning**' },
      { type: 'task_notification', content: '**Notification**' }, { type: 'text', content: 'Answer' }],
  });
  expect(vi.mocked(MarkdownRenderer.render).mock.calls.map(call => call[1])).toEqual(['Answer']);
  fireEvent.click(within(messagesEl).getByRole('button', { name: 'Worked' }));
  const thinking = within(messagesEl).getByRole('button', { name: 'Thought' });
  fireEvent.keyDown(thinking, { key: 'Enter' });
  const notification = within(messagesEl).getByRole('button', { name: 'Task notification' });
  fireEvent.click(notification);
  fireEvent.click(notification);
  fireEvent.click(notification);
  await Promise.resolve();
  expect(vi.mocked(MarkdownRenderer.render).mock.calls.map(call => call[1])).toEqual(['Answer', '**Reasoning**', '**Notification**']);
  expect((await axe(messagesEl)).violations).toEqual([]);
  renderer.dispose();
});

it('reuses created message elements instead of searching the growing history for each response', () => {
  const { renderer, messagesEl } = setup();
  const query = vi.spyOn(messagesEl, 'querySelector');
  const history: ChatMessage[] = Array.from({ length: 100 }, (_, index) => ({
    id: `indexed-${index}`, role: index % 2 ? 'assistant' : 'user', content: `Message ${index}`, timestamp: testDate().getTime(),
  }));
  // The renderer may search copies of the history too, so watch every array of its length.
  const positionLookup = vi.spyOn(Array.prototype, 'indexOf');
  renderer.renderMessages(history, () => 'Hello');
  renderer.revealEarlierMessages(true);
  const historyLookups = positionLookup.mock.contexts.filter(context => Array.isArray(context) && context.length === history.length);
  positionLookup.mockRestore();
  expect(historyLookups).toHaveLength(0);
  expect(query.mock.calls.filter(([selector]) => selector.includes('data-message-id') || selector.includes('data-work-message-id'))).toHaveLength(0);
  expect(messagesEl.querySelectorAll('.claudian-message')).toHaveLength(100);
  renderer.dispose();
});

it.each([65, undefined])('localizes completed work disclosures (duration: %s)', async durationSeconds => {
  const englishLabel = durationSeconds === undefined ? t('chat.worked') : t('chat.zen.workedFor', { duration: '01:05' });
  setLocale('zh-CN');
  const { renderer, messagesEl } = setup();
  try {
    const expectedLabel = durationSeconds === undefined ? t('chat.worked') : t('chat.zen.workedFor', { duration: '01:05' });
    expect(expectedLabel).not.toBe(englishLabel);
    renderer.renderMessages([...messages.slice(0, 2), { ...messages[2], durationSeconds }], () => 'Hello');
    await Promise.resolve();
    const header = within(messagesEl).getByRole('button', { name: expectedLabel });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(within(messagesEl).getByText('Fixed the bug.')).toBeDefined();
  } finally {
    renderer.dispose();
    setLocale('en');
  }
});

it('localizes conversation branch controls', () => {
  const englishFromPrompt = t('chat.branching.fromPrompt');
  setLocale('zh-CN');
  const messagesEl = document.body.createDiv();
  const renderer = new MessageRenderer(
    defaultHost,
    new Component(),
    messagesEl, undefined, undefined, () => ProviderRegistry.getCapabilities('pi'),
    { navigate: vi.fn().mockResolvedValue(undefined), isBusy: () => false },
  );
  try {
    expect(t('chat.branching.fromPrompt')).not.toBe(englishFromPrompt);
    renderer.renderMessages([messages[0], { id: 'user', role: 'user', content: 'Try B', timestamp: 1,
      userMessageId: 'b', treeBranches: ['a', 'b'] }], () => 'Hello');
    for (const key of ['chat.branching.previous', 'chat.branching.next', 'chat.branching.fromPrompt'] as const) {
      expect(within(messagesEl).getByRole('button', { name: t(key) })).toBeDefined();
    }
    expect(within(messagesEl).getByLabelText(t('chat.branching.position', { index: 2, count: 2 }))).toBeDefined();
  } finally {
    renderer.dispose();
    setLocale('en');
  }
});

it('localizes task notifications and thinking while preserving message content', async () => {
  const englishTaskNotification = t('chat.taskNotification');
  setLocale('zh-CN');
  const { renderer, messagesEl } = setup();
  try {
    expect(t('chat.taskNotification')).not.toBe(englishTaskNotification);
    renderer.renderMessages([{
      id: 'notification', role: 'assistant', isAutomaticResponse: true,
      content: 'Task completed.', timestamp: testDate().getTime(),
      contentBlocks: [
        { type: 'task_notification', content: 'Background command completed.' },
        { type: 'thinking', content: 'Check the result.' },
        { type: 'text', content: 'Task completed.' },
      ],
    }], () => 'Hello');
    await Promise.resolve();
    fireEvent.click(within(messagesEl).getByRole('button', { name: t('chat.taskNotification') }));
    expect(within(messagesEl).getByText('Background command completed.')).toBeDefined();
    expect(within(messagesEl).getByRole('button', { name: t('chat.thinking.label') })).toBeDefined();
    expect(within(messagesEl).getByText('Task completed.')).toBeDefined();
  } finally {
    renderer.dispose();
    setLocale('en');
  }
});

it.each(['pending', 'expired'] as const)('localizes async question card chrome (%s)', async questionStatus => {
  const statusKey = questionStatus === 'pending' ? 'chat.questions.answerBelow' : 'chat.questions.expired';
  const englishStatus = t(statusKey);
  setLocale('zh-CN');
  const { renderer, messagesEl } = setup('codex');
  try {
    expect(t(statusKey)).not.toBe(englishStatus);
    const tool: ToolCallInfo = {
      id: 'async-question', name: 'AskUserQuestion', status: 'completed', questionStatus,
      input: { replyMode: 'user-message', questions: [{ question: 'Which check?', options: [{ label: 'Lint' }] }] },
    };
    renderer.renderStoredMessage({
      id: 'question-message', role: 'assistant', content: '', timestamp: testDate().getTime(), toolCalls: [tool],
    });
    await Promise.resolve();
    expect(within(messagesEl).getByText(t(statusKey))).toBeDefined();
    expect(within(messagesEl).getByText('Which check?')).toBeDefined();
    expect(within(messagesEl).getByText('Lint')).toBeDefined();
  } finally {
    renderer.dispose();
    setLocale('en');
  }
});

it('localizes citation disclosure names through expansion and collapse', async () => {
  const englishMemoryUsed = t('chat.citations.memoryUsed');
  setLocale('zh-CN');
  const { renderer, messagesEl } = setup('codex');
  try {
    expect(t('chat.citations.memoryUsed')).not.toBe(englishMemoryUsed);
    renderer.renderStoredMessage({
      id: 'cited', role: 'assistant', content: '', timestamp: testDate().getTime(),
      contentBlocks: [{ type: 'citations', citations: { kind: 'memory', entries: [{ path: 'MEMORY.md', lineStart: 1, lineEnd: 1, note: 'Provider note' }] } }],
    });
    await Promise.resolve();
    const baseLabel = `${t('chat.citations.memoryUsed')}, ${t('chat.citations.source', { count: 1 })}`;
    const header = within(messagesEl).getByRole('button', { name: t('chat.disclosure.expand', { label: baseLabel }) });
    fireEvent.click(header);
    expect(within(messagesEl).getByRole('button', { name: t('chat.disclosure.collapse', { label: baseLabel }) })).toBe(header);
    expect(within(messagesEl).getByText('MEMORY.md:1')).toBeDefined();
    fireEvent.click(header);
    expect(within(messagesEl).getByRole('button', { name: t('chat.disclosure.expand', { label: baseLabel }) })).toBe(header);
    expect(await axe(messagesEl)).toHaveNoViolations();
  } finally {
    renderer.dispose();
    setLocale('en');
  }
});
