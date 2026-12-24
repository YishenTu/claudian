/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { holdResponse } from '@test/helpers/ConversationPorts';
import { holdAnimationFrames } from '@test/helpers/dom/animationFrames';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createHarness, releaseSideChatHarnesses, type SideChatDOMHarness } from '@test/helpers/features/chat/SideChatDOMHarness';
import type { FakeSideSession } from '@test/helpers/features/chat/SideChatSessionHarness';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { MarkdownRenderer, Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage, Conversation, ToolCallInfo } from '@/core/types';
import { BackgroundTasksControl } from '@/features/chat/background-tasks/BackgroundTasksControl';
import type { BackgroundTaskList } from '@/features/chat/background-tasks/ChatBackgroundTask';
import { SessionModel } from '@/features/chat/sessions/SessionModel';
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
    id: 'tool-agent', agentId: 'agent', description: 'Survey the tests', prompt: 'Survey', mode: 'async', asyncStatus: 'running',
    isExpanded: false, status: 'running', toolCalls: [innerShell],
  },
};
const shellCall: ToolCallInfo = {
  id: 'tool-shell', name: 'Bash', input: { command: 'npm run dev', run_in_background: true },
  status: 'completed', result: 'Command running in background with ID: shell',
};

const agentTask: ProviderBackgroundTask = { id: 'agent', kind: 'agent', agentId: 'agent', description: 'Survey the tests', agentType: 'Explore', toolCallId: 'tool-agent', since: start };
const shellTask: ProviderBackgroundTask = { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start + 1 };
const innerTask: ProviderBackgroundTask = { id: 'inner', kind: 'shell', description: 'npm test', parentId: 'agent', toolCallId: 'tool-inner', since: start + 2 };
const unlocatedTask: ProviderBackgroundTask = { id: 'watch', kind: 'monitor', description: 'Watch the log', since: start + 3 };

let harness: SideChatDOMHarness;
let session: FakeSideSession;

function reply(id: string, toolCalls: ToolCallInfo[]): ChatMessage[] {
  return [
    { id: `u-${id}`, role: 'user', content: `Prompt ${id}`, timestamp: start },
    // A provider message id makes the reply a completed checkpoint a side chat can fork from.
    { id: `a-${id}`, role: 'assistant', content: `Answer ${id}`, timestamp: start, toolCalls, assistantMessageId: `native-${id}`,
      contentBlocks: [...toolCalls.map(tool => ({ type: 'tool_use' as const, toolId: tool.id })), { type: 'text' as const, content: `Answer ${id}` }] },
  ];
}

/** The session reports a new live set, as a provider does through its level signal. */
function report(tasks: ProviderBackgroundTask[]): void {
  session.backgroundTasks = tasks;
  session.emitSessionEvent({ type: 'background_tasks_changed' });
}

const composer = () => harness.tab.dom.inputComposerEl;
// Hidden included: an agent's view hides the pill without removing it.
const pill = () => composer().querySelector<HTMLButtonElement>('button.claudian-background-tasks-pill');
const panel = () => within(composer()).queryByRole('region', { name: 'Background tasks' });
const detail = () => composer().querySelector<HTMLElement>('.claudian-agent-detail');

beforeEach(async () => {
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
  harness = await createHarness({ subagentAdapter: claudeProviderRegistration.subagentAdapter });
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

/** Replaces the transcript the control reads its agents from. */
function setTranscript(messages: ChatMessage[]): void {
  harness.tab.state.messages = messages;
}

it('counts running tasks, leaving out work an agent launched, then the agents a conversation ran once nothing runs', async () => {
  report([agentTask, shellTask, innerTask]);
  expect(pill()?.textContent).toBe('2 Running');
  expect(pill()?.dataset.state).toBe('running');
  // Just the mark and the count; aria-expanded carries whether the panel is open.
  expect(Array.from(pill()!.children, child => child.className)).toEqual(['claudian-background-tasks-pill-icon', 'claudian-background-tasks-pill-text']);
  expect(pill()?.getAttribute('aria-expanded')).toBe('false');
  expect(panel()).toBeNull();

  // The agent's record outlives its task; the shell leaves with its own.
  report([]);
  expect(pill()?.textContent).toBe('Agents (1)');
  expect(pill()?.dataset.state).toBe('idle');
});

it('leaves the DOM while nothing runs and the transcript ran no agents', () => {
  setTranscript(reply('shell', [shellCall]));
  expect(pill()).toBeNull();
  report([shellTask]);
  expect(pill()?.textContent).toBe('1 Running');
  report([]);
  // Hidden, the control leaves the DOM so a lent chip slot collapses while empty.
  expect(composer().querySelector('.claudian-background-tasks-pill, .claudian-background-tasks-panel')).toBeNull();
});

it('lists running work and ended agents in one list, marking what runs, newest ended agent first', async () => {
  const lintCall: ToolCallInfo = {
    id: 'tool-lint', name: 'Agent', input: { description: 'Lint the docs', prompt: 'Lint' }, status: 'completed', result: 'Clean',
  };
  setTranscript([...harness.tab.state.messages, ...reply('lint', [lintCall])]);
  report([agentTask]);
  fireEvent.click(pill()!);
  expect(within(panel()!).queryByRole('button', { name: /^Finished/ })).toBeNull();
  // Every row starts with the same gutter, which holds the spinner while the task runs.
  const labels = () => Array.from(panel()!.querySelectorAll('.claudian-background-tasks-menu > ul > li'), (row) => {
    const gutter = row.querySelector(':scope > div > .claudian-background-task-main')!.firstElementChild!;
    expect(gutter.classList.contains('claudian-background-task-gutter')).toBe(true);
    return [row.querySelector('.claudian-background-task-label')?.textContent, gutter.classList.contains('claudian-background-task-spinner')];
  });
  expect(labels()).toEqual([['Survey the tests', true], ['Lint the docs', false]]);
  const lintRow = within(panel()!).getByText('Lint the docs').closest('li')!;
  expect(within(lintRow).getByText('Completed')).toBeTruthy();
  expect(within(lintRow).queryByRole('button', { name: /^Stop/ })).toBeNull();

  report([]);
  expect(labels()).toEqual([['Lint the docs', false], ['Survey the tests', false]]);
  const rows = Array.from(panel()!.querySelectorAll('.claudian-background-tasks-menu > ul > li'));
  // Nothing tracks the record that still says running.
  expect(within(rows[1] as HTMLElement).getByText('Orphaned')).toBeTruthy();
  expect(await axe(panel()!)).toHaveNoViolations();
});

it('opens a panel above the pill listing each task, but not work an agent launched', async () => {
  report([shellTask, innerTask, agentTask]);
  fireEvent.click(pill()!);

  expect(pill()?.getAttribute('aria-expanded')).toBe('true');
  const region = panel()!;
  expect(region.compareDocumentPosition(pill()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const topLevel = Array.from(region.querySelectorAll('.claudian-background-tasks-menu > ul > li'));
  // Oldest first, whatever order the provider reported.
  expect(topLevel.map(item => item.querySelector('.claudian-background-task-label')?.textContent)).toEqual(['Survey the tests', 'npm run dev']);
  expect(within(topLevel[0] as HTMLElement).getByText('Explore')).toBeTruthy();
  expect(within(region).queryByText('npm test')).toBeNull();
  expect(await axe(region)).toHaveNoViolations();
  // The provider reporting the same set again leaves the rows under the pointer alone.
  report([{ ...shellTask }, { ...innerTask }, { ...agentTask }]);
  const rows = Array.from(region.querySelectorAll('.claudian-background-tasks-menu > ul > li'));
  expect(rows).toHaveLength(topLevel.length);
  rows.forEach((row, index) => expect(row).toBe(topLevel[index]));

  fireEvent.keyDown(within(region).getByRole('button', { name: 'Stop npm run dev' }), { key: 'Escape' });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(pill());
});

it('lists shells and monitors as plain rows that do not lead back to the transcript', async () => {
  report([agentTask, shellTask, unlocatedTask]);
  fireEvent.click(pill()!);
  for (const description of ['npm run dev', 'Watch the log']) {
    const row = within(panel()!).getByText(description).closest('li')!;
    expect(row.querySelector('.claudian-background-task-main')?.tagName).toBe('DIV');
    expect(within(row).queryByTitle(/^Show the tool call/)).toBeNull();
  }
  expect(await axe(panel()!)).toHaveNoViolations();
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
  expect(within(panel()!).queryByRole('button', { name: /Stop.*Survey the tests/ })).toBeNull();
  expect(within(within(panel()!).getByText('Survey the tests').closest('li')!).getByText('Orphaned')).toBeTruthy();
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
  setTranscript(reply('shell', [shellCall]));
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
  const tasks: BackgroundTaskList = { parent: null, waiting: [], running: [{
    key: 'shell', origin: { kind: 'provider', taskId: 'shell' }, kind: 'shell', description: 'npm run dev', facts: [],
    state: { phase: 'running', since: start }, run: null, agent: null,
  }], finished: [] };
  const control = new BackgroundTasksControl(document.body.createDiv(), { getTasks: () => tasks, stop: vi.fn(), openSession: vi.fn(), returnFocus: vi.fn(), getAgent: () => null, getProgress: () => null, clearFinished: vi.fn(), restoreAgent: vi.fn(), getNestedAgent: () => null, resolveAgentCall: () => null, attachContent: () => ({ renderMarkdown: vi.fn(), release: vi.fn(), dispose: vi.fn() }) });
  const collapse = (): void => sideChat.setExpanded(false);
  if (order === 'before') collapse();
  control.setPanelHost(document.body.createDiv());
  control.setChipHost(chipRow);
  control.refresh();
  if (order === 'after') collapse();
  expect([...chipRow.children].map(child => child.className)).toEqual([expect.stringContaining('claudian-side-chat'), expect.stringContaining('claudian-background-tasks-pill')]);
  control.destroy();
});

it('follows a foreground agent the provider never lists, from its spawn to its result', async () => {
  harness.tab.dom.inputEl.value = 'Survey again';
  const sent = harness.tab.controllers.inputController.sendMessage();
  await vi.waitFor(() => expect(session.requests).toHaveLength(1));
  session.emitOutput({
    type: 'tool_started', toolCallId: 'fg-agent', toolScope: { kind: 'main' }, name: 'Agent',
    input: { description: 'Check links', prompt: 'Check', run_in_background: false },
  });
  await vi.waitFor(() => expect(pill()?.textContent).toBe('1 Running'));
  fireEvent.click(pill()!);
  expect(within(panel()!).getByText('Check links')).toBeTruthy();
  // Claudian cannot stop work its provider does not list.
  expect(within(panel()!).queryByRole('button', { name: 'Stop Check links' })).toBeNull();

  session.emitOutput({ type: 'tool_completed', toolCallId: 'fg-agent', toolScope: { kind: 'main' }, content: 'All links resolve' });
  await vi.waitFor(() => expect(pill()?.textContent).toBe('Agents (2)'));
  session.complete();
  await sent;
  expect(panel()!.querySelectorAll('[data-task-agent]')).toHaveLength(2);
});

it('reads the agents of a transcript that is loaded, rewound or cleared', () => {
  harness.tab.state.clearMessages();
  expect(pill()).toBeNull();
  harness.tab.state.messages = [...reply('agent', [agentCall]), ...reply('shell', [shellCall])];
  expect(pill()?.textContent).toBe('Agents (1)');
  harness.tab.state.truncateAt('u-agent');
  expect(pill()).toBeNull();
});


it('opens a finished agent\'s history below the lists: its prompt, the tools it called and its result', async () => {
  const lintCall: ToolCallInfo = {
    id: 'tool-lint', name: 'Agent', input: { description: 'Lint the docs', prompt: 'Lint every page' }, status: 'completed',
    subagent: { id: 'tool-lint', description: 'Lint the docs', prompt: 'Lint every page', status: 'completed', isExpanded: false,
      result: 'Two broken links', toolCalls: [{ id: 'grep', name: 'Grep', input: { pattern: 'http' }, status: 'completed', result: 'docs/a.md' }] },
  };
  setTranscript(reply('lint', [lintCall]));
  harness.tab.renderer.renderMessages(harness.tab.state.messages, () => 'Hello');
  fireEvent.click(pill()!);
  const row = within(panel()!).getByTitle('Open Lint the docs');
  fireEvent.click(row);

  const region = detail()!;
  expect(within(region).getByRole('heading', { name: 'Lint the docs' })).toBeTruthy();
  expect(within(region).getByText('Completed')).toBeTruthy();
  expect(within(region).getByText('Lint every page')).toBeTruthy();
  expect(region.querySelector('[data-tool-id="grep"]')).not.toBeNull();
  expect(within(region).getByText('Two broken links')).toBeTruthy();
  expect(await axe(panel()!)).toHaveNoViolations();
  // The history stands on its own; it does not send the reader back to the transcript.
  expect(within(region).queryByRole('button', { name: /^Show the tool call/ })).toBeNull();
});

it('keeps a running agent\'s history current and open after it finishes', async () => {
  harness.tab.dom.inputEl.value = 'Survey again';
  const sent = harness.tab.controllers.inputController.sendMessage();
  await vi.waitFor(() => expect(session.requests).toHaveLength(1));
  session.emitOutput({
    type: 'tool_started', toolCallId: 'fg-agent', toolScope: { kind: 'main' }, name: 'Agent',
    input: { description: 'Check links', prompt: 'Check every link', run_in_background: false },
  });
  await vi.waitFor(() => expect(pill()?.textContent).toBe('1 Running'));
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Check links'));
  expect(within(detail()!).getByText('Running')).toBeTruthy();

  session.emitOutput({
    type: 'tool_started', toolCallId: 'child-read', toolScope: { kind: 'subagent', subagentId: 'fg-agent' },
    name: 'Read', input: { file_path: 'docs/index.md' },
  });
  await vi.waitFor(() => expect(detail()!.querySelector('[data-tool-id="child-read"]')).not.toBeNull());
  // An expanded tool survives the agent's next update.
  const toolHeader = detail()!.querySelector<HTMLElement>('[data-tool-id="child-read"] .claudian-tool-header')!;
  fireEvent.click(toolHeader);
  session.emitOutput({ type: 'tool_completed', toolCallId: 'child-read', toolScope: { kind: 'subagent', subagentId: 'fg-agent' }, content: '# Index' });
  // The result names the agent natively, which must not move its row or close its history.
  session.emitOutput({
    type: 'tool_completed', toolCallId: 'fg-agent', toolScope: { kind: 'main' },
    content: 'All links resolve\nagentId: a1b2c3 (use SendMessage to continue)\n<usage>total_tokens: 10</usage>',
  });
  await vi.waitFor(() => expect(within(detail()!).getByText('Completed')).toBeTruthy());
  expect(harness.tab.state.messages.flatMap(message => message.toolCalls ?? []).find(tool => tool.id === 'fg-agent')?.subagent?.agentId).toBe('a1b2c3');
  expect(detail()!.querySelector('[data-tool-id="child-read"] .claudian-tool-header')).toBe(toolHeader);
  expect(toolHeader.getAttribute('aria-expanded')).toBe('true');
  expect(detail()!.querySelector('.claudian-agent-detail-result .claudian-text-block')?.textContent).toMatch(/^All links resolve/);
  session.complete();
  await sent;
  expect(detail()).not.toBeNull();
});

it('backs out with Escape from the history to its row, then from the panel to the pill', () => {
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  within(detail()!).getByRole('button', { name: 'Back to tasks' }).focus();

  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(detail()).toBeNull();
  expect(document.activeElement).toBe(within(panel()!).getByTitle('Open Survey the tests'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(pill());
});

it('leaves the composer while the layout does not present it, closing an open agent and keeping out of Escape', () => {
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  const control = harness.tab.controllers.backgroundTasks;

  control.setPresented(false);
  expect([pill(), panel(), detail()]).toEqual([null, null, null]);
  expect(composer().classList.contains('claudian-input-composer--agent-view')).toBe(false);
  expect(control.handleEscape()).toBe(false);
  control.openAgent('tool-agent');
  expect(detail()).toBeNull();

  control.setPresented(true);
  expect(pill()!.hidden).toBe(false);
  expect(panel()).toBeNull();
});

it('takes focus when an agent opens, so Escape goes back from wherever it was opened', () => {
  harness.tab.renderer.renderMessages(harness.tab.state.messages, () => 'Hello');
  report([]);
  const card = harness.tab.dom.messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-agent"]')!;
  fireEvent.click(within(card).getByRole('button', { name: 'Open Survey the tests in the task panel', hidden: true }));
  expect(document.activeElement).toBe(detail());
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(detail()).toBeNull();

  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  expect(document.activeElement).toBe(detail());
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(detail()).toBeNull();
  expect(document.activeElement).toBe(within(panel()!).getByTitle('Open Survey the tests'));
});

it('closes the history when its agent leaves the transcript', () => {
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  expect(detail()).not.toBeNull();
  setTranscript(reply('shell', [shellCall]));
  expect(detail()).toBeNull();
});

it('gives the list, pill and composer back when the open agent leaves but others stay', () => {
  const lintCall: ToolCallInfo = { id: 'tool-lint', name: 'Agent', input: { description: 'Lint the docs', prompt: 'Lint' }, status: 'completed', result: 'Clean' };
  const kept = reply('lint', [lintCall]);
  setTranscript([...kept, ...harness.tab.state.messages]);
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  setTranscript(kept);
  expect(detail()).toBeNull();
  expect(panel()!.querySelector<HTMLElement>('.claudian-background-tasks-menu')!.hidden).toBe(false);
  expect(pill()!.hidden).toBe(false);
  expect(harness.tab.dom.inputComposerEl.classList.contains('claudian-input-composer--agent-view')).toBe(false);
});

it('reads a continued agent as one conversation, each prompt in order, with no run headings', () => {
  const run = (id: string, prompt: string, result: string): ToolCallInfo => ({
    id, name: 'Agent', input: { description: 'Review', prompt }, status: 'completed',
    subagent: { id, agentId: 'reviewer', description: 'Review', prompt, status: 'completed', result, isExpanded: false, toolCalls: [] },
  });
  setTranscript([...reply('first', [run('run-1', 'Review A', 'A is fine')]), ...reply('second', [run('run-2', 'Now review B', 'B needs work')])]);
  fireEvent.click(pill()!);

  fireEvent.click(within(panel()!).getByTitle('Open Review'));
  expect(Array.from(detail()!.querySelectorAll('.claudian-agent-detail-prompt, .claudian-agent-detail-result'), el => el.textContent))
    .toEqual(['Review A', 'A is fine', 'Now review B', 'B needs work']);
  expect(within(detail()!).queryByText(/^Run \d/)).toBeNull();
});

it('shares the lower part of the composer with the side chat: one open at a time, one at full height', async () => {
  const side = harness.tab.controllers.sideChatController;
  const chatPanelEl = document.body.createDiv({ cls: 'claudian-chat-panel' });
  harness.tab.controllers.fullHeight.setHost(chatPanelEl);
  const started = side.handleCommandSubmission('Explore settings', []);
  await vi.waitFor(() => expect(harness.backend.sessions.length).toBeGreaterThan(1));
  harness.backend.latest.establishChild('child-session');
  harness.backend.latest.complete();
  await started;
  expect(side.isExpanded).toBe(true);
  report([]);

  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  expect(side.isExpanded).toBe(false);
  expect(side.destination).toBe('main');

  const fullHeight = within(detail()!).getByRole('button', { name: 'Full height' });
  fireEvent.click(fullHeight);
  expect(fullHeight.getAttribute('aria-pressed')).toBe('true');
  expect(chatPanelEl.classList.contains('claudian-chat-panel--agent-detail-full-height')).toBe(true);

  // Expanding the side chat closes the history and gives the transcript's space back.
  side.expand();
  expect(detail()).toBeNull();
  expect(chatPanelEl.className).toBe('claudian-chat-panel');
  harness.tab.controllers.fullHeight.setHost(null);
});

it('opens an agent\'s history from its transcript card, which stays an ordinary tool card', () => {
  report([]);
  const card = harness.tab.dom.messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-agent"]')!;
  expect(card.classList.contains('claudian-tool-call')).toBe(true);
  // The agent's own steps show in the panel, not nested in the card.
  expect(card.querySelector('[data-tool-id="tool-inner"]')).toBeNull();

  // The card sits in a folded work history.
  const open = within(card).getByRole('button', { name: 'Open Survey the tests in the task panel', hidden: true });
  fireEvent.click(open);
  expect(within(detail()!).getByRole('heading', { name: 'Survey the tests' })).toBeTruthy();
  // Opening it again keeps it open.
  fireEvent.click(open);
  expect(detail()).not.toBeNull();
});

it('updates an open history from its agent\'s output without rebuilding the task list', async () => {
  harness.tab.dom.inputEl.value = 'Survey again';
  const sent = harness.tab.controllers.inputController.sendMessage();
  await vi.waitFor(() => expect(session.requests).toHaveLength(1));
  session.emitOutput({
    type: 'tool_started', toolCallId: 'fg-agent', toolScope: { kind: 'main' }, name: 'Agent',
    input: { description: 'Check links', prompt: 'Check', run_in_background: false },
  });
  session.emitOutput({
    type: 'tool_started', toolCallId: 'child-read', toolScope: { kind: 'subagent', subagentId: 'fg-agent' },
    name: 'Read', input: { file_path: 'docs/index.md' },
  });
  await vi.waitFor(() => expect(pill()?.textContent).toBe('1 Running'));
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Check links'));
  const lists = vi.spyOn(SessionModel.prototype, 'listBackgroundTasks');
  // A burst of activity reads and draws the agent once, on the frame after it, from its latest record.
  const frames = holdAnimationFrames(composer().ownerDocument.defaultView!);
  const reads = vi.spyOn(SessionModel.prototype, 'transcriptAgent');
  const childStatus = () => detail()!.querySelector('[data-tool-id="child-read"] .claudian-tool-status')?.getAttribute('aria-label');
  const childRecord = () => harness.tab.state.messages.flatMap(message => message.toolCalls ?? [])
    .find(tool => tool.id === 'fg-agent')?.subagent?.toolCalls.find(tool => tool.id === 'child-read');

  for (let chunk = 1; chunk <= 3; chunk++) {
    session.emitOutput({ type: 'tool_output', toolCallId: 'child-read', toolScope: { kind: 'subagent', subagentId: 'fg-agent' }, content: `line ${chunk}\n` });
  }
  session.emitOutput({ type: 'tool_completed', toolCallId: 'child-read', toolScope: { kind: 'subagent', subagentId: 'fg-agent' }, content: '# Index' });
  await vi.waitFor(() => expect(childRecord()?.status).toBe('completed'));
  expect(childStatus()).toBe('Status: running');
  frames.release();
  expect(childStatus()).toBe('Status: completed');
  expect(reads).toHaveBeenCalledTimes(1);
  expect(lists).not.toHaveBeenCalled();

  session.emitOutput({ type: 'tool_completed', toolCallId: 'fg-agent', toolScope: { kind: 'main' }, content: 'All links resolve' });
  await vi.waitFor(() => expect(pill()?.textContent).toBe('Agents (2)'));
  expect(lists).toHaveBeenCalled();
  session.complete();
  await sent;
});

const failedCall: ToolCallInfo = {
  id: 'tool-failed', name: 'Agent', input: { description: 'Deploy the docs', prompt: 'Deploy' }, status: 'error', result: 'Build broke',
};

it('counts only running work in the pill; a failed agent shows in the list', async () => {
  setTranscript([...harness.tab.state.messages, ...reply('failed', [failedCall])]);
  report([shellTask]);
  expect(pill()?.textContent).toBe('1 Running');
  report([]);
  expect(pill()?.textContent).toBe('Agents (2)');
  fireEvent.click(pill()!);
  expect(within(within(panel()!).getByText('Deploy the docs').closest('li')!).getByText('Error')).toBeTruthy();
  expect(await axe(composer())).toHaveNoViolations();
});

it('covers the lower part with an agent\'s view, pill and composer included, and goes back to the list', async () => {
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  const list = panel()!.querySelector<HTMLElement>('.claudian-background-tasks-menu')!;
  expect(list.hidden).toBe(true);
  expect(harness.tab.dom.inputComposerEl.classList.contains('claudian-input-composer--agent-view')).toBe(true);
  expect(pill()!.hidden).toBe(true);
  expect(await axe(composer())).toHaveNoViolations();

  fireEvent.click(within(detail()!).getByRole('button', { name: 'Back to tasks' }));
  expect(detail()).toBeNull();
  expect(list.hidden).toBe(false);
  expect(harness.tab.dom.inputComposerEl.classList.contains('claudian-input-composer--agent-view')).toBe(false);
  expect(pill()!.hidden).toBe(false);
  expect(document.activeElement).toBe(within(panel()!).getByTitle('Open Survey the tests'));
});

it('clears the finished agents until one runs again or is opened from its card', () => {
  setTranscript([...harness.tab.state.messages, ...reply('failed', [failedCall])]);
  report([]);
  fireEvent.click(pill()!);
  const clear = within(panel()!).getByRole('button', { name: 'Clear finished' });
  clear.focus();
  fireEvent.click(clear);
  // With nothing left to list, the control leaves and focus returns to the composer.
  expect(pill()).toBeNull();
  expect(panel()).toBeNull();
  expect(harness.tab.dom.inputEl.contains(document.activeElement)).toBe(true);

  const card = harness.tab.dom.messagesEl.querySelector<HTMLElement>('[data-tool-id="tool-agent"]')!;
  fireEvent.click(within(card).getByRole('button', { name: 'Open Survey the tests in the task panel', hidden: true }));
  expect(within(detail()!).getByRole('heading', { name: 'Survey the tests' })).toBeTruthy();
  expect(pill()?.textContent).toBe('Agents (1)');
  fireEvent.click(within(detail()!).getByRole('button', { name: 'Back to tasks' }));
  fireEvent.click(within(panel()!).getByRole('button', { name: 'Clear finished' }));

  // A new run of the same agent lists it again.
  const followUp: ToolCallInfo = { ...agentCall, id: 'tool-agent-2', subagent: { ...agentCall.subagent!, id: 'tool-agent-2', status: 'completed', asyncStatus: 'completed', result: 'More' } };
  setTranscript([...harness.tab.state.messages, ...reply('again', [followUp])]);
  expect(pill()?.textContent).toBe('Agents (1)');
});

it('names each agent row by its task, with its provider\'s facts on a line below', () => {
  const lintCall: ToolCallInfo = {
    id: 'tool-lint', name: 'Agent', input: { description: 'Lint the docs', prompt: 'Lint', subagent_type: 'Explore', model: 'haiku' }, status: 'completed', result: 'Clean',
  };
  setTranscript([...harness.tab.state.messages, ...reply('lint', [lintCall])]);
  report([agentTask]);
  fireEvent.click(pill()!);
  // A live task the transcript call does not describe falls back to the type its provider lists.
  const live = within(panel()!).getByText('Survey the tests').closest('li')!;
  expect(live.querySelector('.claudian-background-task-facts')?.textContent).toBe('Explore');
  const lint = within(panel()!).getByText('Lint the docs').closest('li')!;
  expect(lint.querySelector('.claudian-background-task-facts')?.textContent).toBe('Explore · haiku');
  fireEvent.click(within(lint).getByTitle('Open Lint the docs'));
  expect(detail()!.querySelector('.claudian-agent-detail-status')?.textContent).toBe('Completed · Explore · haiku');
});

it('opens an agent the open agent started in its place, and backs out to its parent', async () => {
  const inner: ToolCallInfo = { id: 'tool-inner-agent', name: 'Agent', input: { description: 'Check one page', prompt: 'Check' }, status: 'completed', result: 'Page ok' };
  const outer: ToolCallInfo = {
    id: 'tool-outer', name: 'Agent', input: { description: 'Check the site', prompt: 'Check all' }, status: 'completed', result: 'Site ok',
    subagent: { id: 'tool-outer', description: 'Check the site', prompt: 'Check all', status: 'completed', isExpanded: false, toolCalls: [inner], result: 'Site ok' },
  };
  setTranscript(reply('outer', [outer]));
  harness.tab.renderer.renderMessages(harness.tab.state.messages, () => 'Hello');
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Check the site'));
  // Agents an agent started show only inside it.
  expect(panel()!.querySelectorAll('.claudian-background-tasks-list li')).toHaveLength(1);

  fireEvent.click(within(detail()!).getByRole('button', { name: 'Open Check one page in the task panel', hidden: true }));
  expect(within(detail()!).getByRole('heading', { name: 'Check one page' })).toBeTruthy();
  expect(document.activeElement).toBe(detail());
  expect(await axe(detail()!)).toHaveNoViolations();

  fireEvent.keyDown(detail()!, { key: 'Escape' });
  expect(within(detail()!).getByRole('heading', { name: 'Check the site' })).toBeTruthy();
  fireEvent.click(within(detail()!).getByRole('button', { name: 'Open Check one page in the task panel', hidden: true }));
  fireEvent.click(within(detail()!).getByRole('button', { name: 'Back to Check the site' }));
  expect(within(detail()!).getByRole('heading', { name: 'Check the site' })).toBeTruthy();

  // A nested agent its parent no longer records gives way to the parent.
  fireEvent.click(within(detail()!).getByRole('button', { name: 'Open Check one page in the task panel', hidden: true }));
  setTranscript(reply('outer', [{ ...outer, subagent: { ...outer.subagent!, toolCalls: [] } }]));
  expect(within(detail()!).getByRole('heading', { name: 'Check the site' })).toBeTruthy();
});

it('marks a stopped agent cancelled in its card and row, and does not count it as failed', () => {
  const stopped: ToolCallInfo = {
    id: 'tool-stopped', name: 'Agent', input: { description: 'Index the vault', prompt: 'Index' }, status: 'error', result: 'Stopped',
    subagent: { id: 'tool-stopped', description: 'Index the vault', prompt: 'Index', status: 'cancelled', mode: 'async', asyncStatus: 'cancelled', isExpanded: false, toolCalls: [], result: 'Stopped' },
  };
  setTranscript(reply('stopped', [stopped]));
  harness.tab.renderer.renderMessages(harness.tab.state.messages, () => 'Hello');
  report([]);
  expect(pill()?.textContent).toBe('Agents (1)');
  const status = harness.tab.dom.messagesEl.querySelector('[data-tool-id="tool-stopped"] .claudian-tool-status')!;
  expect(status.classList.contains('status-cancelled')).toBe(true);
  expect(status.getAttribute('aria-label')).toBe('Status: cancelled');
  fireEvent.click(pill()!);
  expect(within(within(panel()!).getByText('Index the vault').closest('li')!).getByText('Cancelled')).toBeTruthy();
});

it('puts the pill and its panel above the input when the composer itself holds them', () => {
  report([shellTask]);
  fireEvent.click(pill()!);
  const input = harness.tab.dom.inputContainerEl;
  expect(Array.from(composer().children).slice(-3)).toEqual([panel(), pill(), input]);
});

it('names the panel by its heading, so hovering it shows no tooltip', () => {
  report([shellTask]);
  fireEvent.click(pill()!);
  // Obsidian shows any aria-label as a hover tooltip.
  expect(panel()!.hasAttribute('aria-label')).toBe(false);
});

it('opens an image in an agent\'s result as the transcript does, from the panel itself', () => {
  report([]);
  fireEvent.click(pill()!);
  fireEvent.click(within(panel()!).getByTitle('Open Survey the tests'));
  const result = detail()!.querySelector<HTMLElement>('.claudian-agent-detail-result')!;
  const button = result.createEl('button', { cls: 'claudian-previewable-image', attr: { type: 'button' } });
  button.createEl('img', { attr: { src: 'app://local/chart.png', alt: 'chart' } });
  fireEvent.click(button);
  expect(document.querySelector('.claudian-image-modal')).not.toBeNull();
  document.querySelector('.claudian-image-modal-overlay')?.remove();
});

describe('linked sessions', () => {
  const childOf = (parentId: string) => ({ origin: { kind: 'session-tool', conversationId: parentId } }) as const;

  /** Lists these sessions beside the tab's own, as the repository would. */
  function listSessions(records: Conversation[], own: Partial<Conversation> = {}): void {
    vi.spyOn(harness.plugin, 'getConversationList').mockReturnValue([
      conversationRecord('conversation-1', own), ...records,
    ].map(record => ({ ...record, messageCount: 0, preview: '' })));
    refresh();
  }
  const refresh = () => harness.tab.controllers.backgroundTasks.refresh();
  const runtime = (id: string) => harness.plugin.sessionRuntimes.ensure({ conversationId: id, providerId: 'claude', draftModel: null });
  const rows = () => Array.from(panel()!.querySelectorAll<HTMLElement>('.claudian-background-tasks-menu > ul > li'));
  const labels = () => rows().map(row => row.querySelector('.claudian-background-task-label')?.textContent);
  const row = (title: string) => within(panel()!).getByText(title).closest('li')!;

  beforeEach(() => setTranscript(reply('agent', [agentCall])));

  it('lists the sessions this one created with its agents, those that need the user first, and no others', async () => {
    runtime('asking').attention.setActionRequired(true);
    runtime('unread').attention.markReviewRequired();
    const release = holdResponse(runtime('working').turns);
    report([shellTask]);
    listSessions([
      conversationRecord('idle', childOf('conversation-1')),
      conversationRecord('unread', childOf('conversation-1')),
      conversationRecord('working', childOf('conversation-1')),
      conversationRecord('asking', childOf('conversation-1')),
      conversationRecord('archived', { ...childOf('conversation-1'), isArchived: true }),
      conversationRecord('forked', { origin: { kind: 'fork', conversationId: 'conversation-1' } }),
      conversationRecord('grandchild', childOf('idle')),
      conversationRecord('unrelated'),
    ]);

    expect(pill()?.textContent).toBe('Needs input (1) · 2 Running');
    fireEvent.click(pill()!);
    expect(labels()).toEqual(['asking', 'npm run dev', 'working', 'unread', 'Survey the tests', 'idle']);
    expect(within(row('asking')).getByText('Needs input')).toBeTruthy();
    expect(within(row('unread')).getByText('Unread')).toBeTruthy();
    expect(within(row('idle')).getByText('Idle')).toBeTruthy();
    expect(within(panel()!).getAllByRole('button', { name: /^Stop/ }).map(button => button.getAttribute('aria-label')))
      .toEqual(['Stop npm run dev', 'Stop working']);
    expect(await axe(panel()!)).toHaveNoViolations();

    await release();
    runtime('asking').attention.setActionRequired(false);
    report([]);
    // Sessions count as agents once nothing runs.
    expect(pill()?.textContent).toBe('Agents (5)');
  });

  it('marks the session that created this one, listing it first without counting its work as this session\'s', async () => {
    setTranscript([]);
    const release = holdResponse(runtime('planner').turns);
    listSessions([conversationRecord('planner', { title: 'Plan the release' })], childOf('planner'));

    expect(pill()?.textContent).toBe('Agents (1)');
    fireEvent.click(pill()!);
    expect(within(row('Plan the release')).getByText(/^Parent · /)).toBeTruthy();
    // Neither a time, a Stop nor the pill tells that it works, so its row does.
    expect(within(row('Plan the release')).getByRole('button', { name: /^Running/ })).toBeTruthy();
    expect(within(row('Plan the release')).queryByRole('button', { name: /^Stop/ })).toBeNull();
    expect(within(panel()!).queryByRole('button', { name: 'Clear finished' })).toBeNull();

    report([shellTask]);
    expect(labels()).toEqual(['Plan the release', 'npm run dev']);
    expect(pill()?.textContent).toBe('1 Running');
    await release();
  });

  it('opens a session from its row', () => {
    listSessions([conversationRecord('child', { ...childOf('conversation-1'), title: 'Write the notes' })]);
    fireEvent.click(pill()!);
    fireEvent.click(within(panel()!).getByTitle('Open Write the notes'));
    expect(harness.openedConversations).toEqual(['child']);
  });

  it('stops a session\'s main work and discards the messages waiting for it', async () => {
    const child = runtime('child');
    await child.ensureModel();
    const release = holdResponse(child.turns);
    const signal = new AbortController().signal;
    await child.mailbox!.deliver({ message: { sender: { kind: 'user' }, text: 'Next' }, signal });
    listSessions([conversationRecord('child', childOf('conversation-1'))]);
    fireEvent.click(pill()!);
    fireEvent.click(within(panel()!).getByRole('button', { name: 'Stop child' }));

    expect(child.turns.cancelRequested).toBe(true);
    expect(child.mailbox!.hasPending).toBe(false);
    await release();
    expect(within(row('child')).queryByRole('button', { name: /^Stop/ })).toBeNull();
  });

  it('offers Stop for each main turn of a session whose side chat keeps running, and never for the side chat', async () => {
    const record = conversationRecord('child', { ...childOf('conversation-1'), sessionId: 'child-session', messages: reply('child', []) });
    harness.otherConversations.set('child', record);
    const child = runtime('child');
    await child.ensureModel();
    listSessions([record]);
    const request = harness.backend.nextRequest(({ toolPolicy }) => toolPolicy.kind === 'provider-default');
    void child.sideChat.handleCommandSubmission('Explore', []);
    await request;
    fireEvent.click(pill()!);
    const stop = () => within(row('child')).queryByRole('button', { name: /^Stop/ });
    expect(pill()?.textContent).toBe('1 Running');
    expect(stop()).toBeNull();

    const first = holdResponse(child.turns);
    fireEvent.click(stop()!);
    await first();
    expect(stop()).toBeNull();

    const second = holdResponse(child.turns);
    expect(stop()?.getAttribute('aria-label')).toBe('Stop child');
    expect(stop()?.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(stop()!);
    expect(child.turns.cancelRequested).toBe(true);
    await second();
    expect(pill()?.textContent).toBe('1 Running');
  });

  it('clears idle sessions with the finished agents until they are active again', () => {
    const child = conversationRecord('child', childOf('conversation-1'));
    listSessions([child]);
    fireEvent.click(pill()!);
    fireEvent.click(within(panel()!).getByRole('button', { name: 'Clear finished' }));
    expect(pill()).toBeNull();

    listSessions([{ ...child, title: 'Renamed' }]);
    expect(pill()).toBeNull();
    listSessions([{ ...child, lastActivityAt: child.lastActivityAt + 1 }]);
    expect(pill()?.textContent).toBe('Agents (1)');
  });
});
