/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { createHarness, releaseSideChatHarnesses, type SideChatDOMHarness } from '@test/helpers/features/chat/SideChatDOMHarness';
import type { FakeSideSession } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { MarkdownRenderer, Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage, ToolCallInfo } from '@/core/types';
import { BackgroundTasksControl } from '@/features/chat/background-tasks/BackgroundTasksControl';
import type { ChatBackgroundTask } from '@/features/chat/background-tasks/ChatBackgroundTask';
import { SideChatPanel } from '@/features/chat/side-chat/SideChatPanel';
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

const agentTask: ProviderBackgroundTask = { id: 'agent', kind: 'agent', description: 'Survey the tests', agentType: 'Explore', toolCallId: 'tool-agent', since: start };
const shellTask: ProviderBackgroundTask = { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start + 1 };
const innerTask: ProviderBackgroundTask = { id: 'inner', kind: 'shell', description: 'npm test', parentId: 'agent', toolCallId: 'tool-inner', since: start + 2 };
const unlocatedTask: ProviderBackgroundTask = { id: 'watch', kind: 'monitor', description: 'Watch the log', since: start + 3 };

let harness: SideChatDOMHarness;
let session: FakeSideSession;

function reply(id: string, toolCalls: ToolCallInfo[]): ChatMessage[] {
  return [
    { id: `u-${id}`, role: 'user', content: `Prompt ${id}`, timestamp: start },
    { id: `a-${id}`, role: 'assistant', content: `Answer ${id}`, timestamp: start, toolCalls,
      contentBlocks: [...toolCalls.map(tool => ({ type: 'tool_use' as const, toolId: tool.id })), { type: 'text' as const, content: `Answer ${id}` }] },
  ];
}

/** The session reports a new live set, as a provider does through its level signal. */
function report(tasks: ProviderBackgroundTask[]): void {
  session.backgroundTasks = tasks;
  session.emitSessionEvent({ type: 'background_tasks_changed' });
}

const composer = () => harness.tab.dom.inputComposerEl;
const pill = () => within(composer()).queryByRole('button', { name: /running/i });
const panel = () => within(composer()).queryByRole('region', { name: 'Background tasks' });

beforeEach(async () => {
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
  harness = await createHarness();
  // Focus needs a connected composer.
  document.body.appendChild(harness.tab.dom.contentEl);
  const messages = [...reply('agent', [agentCall]), ...reply('shell', [shellCall])];
  harness.tab.state.messages = messages;
  harness.tab.renderer.renderMessages(messages, () => 'Hello');
  harness.tab.dom.messagesEl.scrollTo = vi.fn();
  await harness.tab.session.runtime.executionCoordinator.prepare();
  session = harness.backend.sessions.at(-1)!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await releaseSideChatHarnesses();
});

it('shows a pill only while the session reports live tasks, counting nested ones, and leaves the DOM when none remain', async () => {
  expect(pill()).toBeNull();
  expect(composer().querySelector('.claudian-background-tasks-pill')).toBeNull();

  report([agentTask, shellTask, innerTask]);
  expect(pill()?.textContent).toBe('3 Running');
  expect(pill()?.getAttribute('aria-expanded')).toBe('false');
  expect(panel()).toBeNull();

  report([]);
  expect(pill()).toBeNull();
  // Hidden, the control leaves the DOM so a lent chip slot collapses while empty.
  expect(composer().querySelector('.claudian-background-tasks-pill, .claudian-background-tasks-panel')).toBeNull();
});

it('opens a panel above the pill listing each task under the task that launched it', async () => {
  report([shellTask, innerTask, agentTask]);
  fireEvent.click(pill()!);

  expect(pill()?.getAttribute('aria-expanded')).toBe('true');
  const region = panel()!;
  expect(region.compareDocumentPosition(pill()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const topLevel = Array.from(region.querySelectorAll(':scope > ul > li'));
  // Oldest first, whatever order the provider reported.
  expect(topLevel.map(item => item.querySelector('.claudian-background-task-label')?.textContent)).toEqual(['Survey the tests', 'npm run dev']);
  expect(within(topLevel[0] as HTMLElement).getByText('Explore')).toBeTruthy();
  const nested = topLevel[0]!.querySelector(':scope > ul');
  expect(within(nested as HTMLElement).getByText('npm test')).toBeTruthy();
  expect(await axe(region)).toHaveNoViolations();

  fireEvent.keyDown(within(region).getByRole('button', { name: 'Stop npm run dev' }), { key: 'Escape' });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(pill());
});

it('locates the launching card, or the subagent card for a call the subagent made, and reports a missing one', async () => {
  report([agentTask, shellTask, innerTask, unlocatedTask]);
  fireEvent.click(pill()!);
  const messagesEl = harness.tab.dom.messagesEl;
  const shellCard = messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-shell"]')!;
  const agentCard = messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-agent"]')!;

  // The card sits in a folded work history, which locating opens.
  expect(shellCard.closest('[hidden]')).not.toBeNull();
  fireEvent.click(within(panel()!).getByTitle('Show the tool call for npm run dev'));
  expect(shellCard.classList.contains('claudian-tool-located')).toBe(true);
  expect(shellCard.closest('[hidden]')).toBeNull();
  fireEvent.click(within(panel()!).getByTitle('Show the tool call for npm test'));
  expect(agentCard.classList.contains('claudian-tool-located')).toBe(true);
  // A task with no card offers no locate control at all.
  expect(within(panel()!).queryByTitle('Show the tool call for Watch the log')).toBeNull();
  expect(within(panel()!).getByText('Watch the log')).toBeTruthy();

  harness.tab.renderer.renderMessages([], () => 'Hello');
  fireEvent.click(within(panel()!).getByTitle('Show the tool call for npm run dev'));
  expect(Notice).toHaveBeenCalledWith("That task's tool call is not in this conversation.");
});

it('stops one task through the session, shows it stopping until it leaves, and reports a failed stop', async () => {
  let rejectStop!: (error: Error) => void;
  session.stopResults.push(new Promise<void>((_resolve, reject) => { rejectStop = reject; }));
  report([agentTask, shellTask]);
  fireEvent.click(pill()!);

  const stop = within(panel()!).getByRole('button', { name: 'Stop npm run dev' });
  stop.focus();
  fireEvent.click(stop);
  expect(session.stoppedTasks).toEqual(['shell']);
  const stopping = within(panel()!).getByRole('button', { name: 'Stopping npm run dev' });
  expect(stopping?.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(stopping);
  fireEvent.click(stopping);
  expect(session.stoppedTasks).toEqual(['shell']);

  rejectStop(new Error('not running'));
  await vi.waitFor(() => expect(Notice).toHaveBeenCalledWith('Could not stop npm run dev.'));
  expect(within(panel()!).getByRole('button', { name: 'Stop npm run dev' })).toBeTruthy();

  // A stop that succeeds lasts until the provider drops the task.
  fireEvent.click(within(panel()!).getByRole('button', { name: 'Stop Survey the tests' }));
  await vi.waitFor(() => expect(session.stoppedTasks).toEqual(['shell', 'agent']));
  expect(within(panel()!).getByRole('button', { name: 'Stopping Survey the tests' })).toBeTruthy();
  report([shellTask]);
  expect(within(panel()!).queryByText('Survey the tests')).toBeNull();
});

it('keeps focus on a row action across a list refresh in a pop-out window', () => {
  report([shellTask]);
  fireEvent.click(pill()!);
  within(panel()!).getByRole('button', { name: 'Stop npm run dev' }).focus();
  // A pop-out's elements come from another window, so this window's HTMLElement does not match them.
  vi.stubGlobal('HTMLElement', class PopOutRealm {});
  try {
    report([shellTask, unlocatedTask]);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(document.activeElement).toBe(within(panel()!).getByRole('button', { name: 'Stop npm run dev' }));
});

it('returns focus to the composer when the last task ends under it', () => {
  report([shellTask]);
  fireEvent.click(pill()!);
  within(panel()!).getByRole('button', { name: 'Stop npm run dev' }).focus();

  report([]);
  expect(panel()).toBeNull();
  expect(harness.tab.dom.inputEl.contains(document.activeElement)).toBe(true);
});

it.each(['before', 'after'])('keeps the pill after a side-chat chip that collapses into the row %s it', order => {
  const chipRow = document.body.createDiv({ cls: 'claudian-side-chat-chip-slot' });
  const sideChat = new SideChatPanel(document.body.createDiv(), { onExpand: vi.fn(), onCollapse: vi.fn(), onDiscard: vi.fn() });
  sideChat.setCollapsedHost(chipRow);
  const tasks: ChatBackgroundTask[] = [{ key: 'shell', origin: { kind: 'provider', taskId: 'shell' }, kind: 'shell', description: 'npm run dev', since: start, toolCallId: null, children: [] }];
  const control = new BackgroundTasksControl(document.body.createDiv(), { getTasks: () => tasks, stop: vi.fn(), locate: () => true, returnFocus: vi.fn() });
  const collapse = (): void => sideChat.setExpanded(false);
  if (order === 'before') collapse();
  control.setPanelHost(document.body.createDiv());
  control.setChipHost(chipRow);
  control.refresh();
  if (order === 'after') collapse();
  expect([...chipRow.children].map(child => child.className)).toEqual([expect.stringContaining('claudian-side-chat'), 'claudian-background-tasks-pill']);
  control.destroy();
});
