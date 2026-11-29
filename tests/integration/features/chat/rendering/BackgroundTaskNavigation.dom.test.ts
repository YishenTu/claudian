/** @vitest-environment jsdom */
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage, ToolCallInfo } from '@/core/types';
import { BackgroundTaskNavigation } from '@/features/chat/rendering/BackgroundTaskNavigation';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

const start = testDate().getTime();
const innerShell: ToolCallInfo = {
  id: 'tool-inner', name: 'Bash', input: { command: 'npm test', run_in_background: true }, status: 'completed',
};
const agentCall: ToolCallInfo = {
  id: 'tool-agent', name: 'Agent', input: { description: 'Survey the tests', prompt: 'Survey', run_in_background: true },
  status: 'completed',
  subagent: {
    id: 'tool-agent', description: 'Survey the tests', prompt: 'Survey', mode: 'async', asyncStatus: 'running',
    isExpanded: false, status: 'running', toolCalls: [innerShell],
  },
};
const shellCall: ToolCallInfo = {
  id: 'tool-shell', name: 'Bash', input: { command: 'npm run dev', run_in_background: true },
  status: 'completed', result: 'Command running in background with ID: shell',
};

function reply(id: string, toolCalls: ToolCallInfo[]): ChatMessage[] {
  return [
    { id: `u-${id}`, role: 'user', content: `Prompt ${id}`, timestamp: start },
    { id: `a-${id}`, role: 'assistant', content: `Answer ${id}`, timestamp: start, toolCalls,
      contentBlocks: [...toolCalls.map(tool => ({ type: 'tool_use' as const, toolId: tool.id })), { type: 'text' as const, content: `Answer ${id}` }] },
  ];
}

const agentTask: ProviderBackgroundTask = { id: 'agent', kind: 'agent', description: 'Survey the tests', toolCallId: 'tool-agent', since: start };
const shellTask: ProviderBackgroundTask = { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start };
const innerTask: ProviderBackgroundTask = { id: 'inner', kind: 'shell', description: 'npm test', parentId: 'agent', toolCallId: 'tool-inner', since: start };

async function setup() {
  const wrapperEl = document.body.createDiv();
  const messagesEl = wrapperEl.createDiv();
  messagesEl.scrollTo = vi.fn();
  // A shown transcript; jsdom has no layout.
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, get: () => 400 });
  const renderer = new MessageRenderer(await createChatFeatureHost({ settings: { mediaFolder: '' } }), new Component(), messagesEl);
  const messages = [...reply('agent', [agentCall]), ...reply('shell', [shellCall])];
  renderer.renderMessages(messages, () => 'Hello');
  const readOutput = vi.fn(async () => ({ output: 'ready', truncated: false }));
  const returnFocus = vi.fn();
  const navigation = new BackgroundTaskNavigation({
    renderer, getMessages: () => messages, messagesEl, barParentEl: wrapperEl,
    getTasks: () => [agentTask, shellTask, innerTask], readOutput, returnFocus,
  });
  return { wrapperEl, messagesEl, renderer, navigation, readOutput, returnFocus };
}

const backButtons = (root: HTMLElement) => within(root).queryAllByRole('button', { name: 'Back to conversation' });

beforeEach(() => {
  document.body.replaceChildren();
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('reveals the card that launched a task, or the subagent card for a call the subagent made', async () => {
  const { messagesEl, navigation } = await setup();
  const shellCard = messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-shell"]')!;
  const agentCard = messagesEl.querySelector<HTMLElement>('[data-async-subagent-id="tool-agent"]')!;

  expect(navigation.reveal('tool-shell')).toBe(true);
  expect(shellCard.hasClass('claudian-tool-located')).toBe(true);
  expect(agentCard.hasClass('claudian-tool-located')).toBe(false);

  // The shell inside the subagent has no card of its own in the transcript; its subagent stands in.
  expect(messagesEl.querySelector('[data-tool-id="tool-inner"]')).toBeNull();
  expect(navigation.reveal('tool-inner')).toBe(true);
  expect(agentCard.hasClass('claudian-tool-located')).toBe(true);

  expect(navigation.reveal('tool-unknown')).toBe(false);
});

it('shows a task on its own, reads output only for shells, and returns focus when its view closes', async () => {
  const { wrapperEl, messagesEl, navigation, readOutput, returnFocus } = await setup();
  const agentCard = messagesEl.querySelector<HTMLElement>('[data-async-subagent-id="tool-agent"]')!;

  expect(navigation.enter(agentTask)).toBe(true);
  expect(navigation.focusedTaskId).toBe('agent');
  expect(agentCard.hasClass('claudian-task-focus-target')).toBe(true);
  expect(readOutput).not.toHaveBeenCalled();

  // A task the transcript cannot show leaves the current view alone.
  expect(navigation.enter({ ...shellTask, id: 'gone', toolCallId: 'tool-gone' })).toBe(false);
  expect(navigation.focusedTaskId).toBe('agent');

  // Another task takes over the one view; a shell's output is read.
  expect(navigation.enter(shellTask)).toBe(true);
  expect(navigation.focusedTaskId).toBe('shell');
  expect(backButtons(wrapperEl)).toHaveLength(1);
  expect(agentCard.hasClass('claudian-task-focus-target')).toBe(false);
  await vi.waitFor(() => expect(readOutput).toHaveBeenCalledWith('shell'));

  fireEvent.click(backButtons(wrapperEl)[0]!);
  expect(navigation.focusedTaskId).toBeNull();
  expect(returnFocus).toHaveBeenCalledExactlyOnceWith('shell');
});

it('shows a call a subagent made through its subagent card, and leaves the view to locate a task', async () => {
  const { wrapperEl, messagesEl, navigation } = await setup();
  const agentCard = messagesEl.querySelector<HTMLElement>('[data-async-subagent-id="tool-agent"]')!;

  expect(navigation.enter(innerTask)).toBe(true);
  expect(agentCard.hasClass('claudian-task-focus-target')).toBe(true);

  // Locating works on the whole conversation.
  expect(navigation.reveal('tool-shell')).toBe(true);
  expect(navigation.focusedTaskId).toBeNull();
  expect(backButtons(wrapperEl)).toHaveLength(0);
  expect(messagesEl.hasClass('claudian-transcript--task-focus')).toBe(false);
});

it('ends the task view when a response starts or the conversation changes, and not otherwise', async () => {
  const { navigation } = await setup();
  expect(navigation.enter(agentTask)).toBe(true);
  navigation.noteSessionChange('streaming', false);
  navigation.noteSessionChange('work', true);
  navigation.noteSessionChange('tasks', true);
  expect(navigation.focusedTaskId).toBe('agent');

  navigation.noteSessionChange('streaming', true);
  expect(navigation.focusedTaskId).toBeNull();

  expect(navigation.enter(agentTask)).toBe(true);
  navigation.noteSessionChange('conversation', false);
  expect(navigation.focusedTaskId).toBeNull();
});
