/** @vitest-environment jsdom */
// @test-ci {"inputs":["src/style/components/background-tasks.css"]}
import * as fs from 'node:fs';
import * as path from 'node:path';

import { axe } from '@test/helpers/accessibility';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import type { ProviderBackgroundTask, ProviderBackgroundTaskOutput } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ChatMessage } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { TranscriptTaskFocus } from '@/features/chat/rendering/TranscriptTaskFocus';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

const start = testDate().getTime();
let style: HTMLStyleElement;
const focuses: TranscriptTaskFocus[] = [];

function turn(index: number, toolCalls?: ChatMessage['toolCalls']): ChatMessage[] {
  return [
    { id: `u${index}`, role: 'user', content: `Prompt ${index}`, timestamp: start + index },
    { id: `a${index}`, role: 'assistant', content: `Answer ${index}`, timestamp: start + index,
      contentBlocks: [
        ...(toolCalls ?? []).map(tool => ({ type: 'tool_use' as const, toolId: tool.id })),
        { type: 'text' as const, content: `Answer ${index}` },
      ],
      ...(toolCalls ? { toolCalls } : {}) },
  ];
}

const agentCall: NonNullable<ChatMessage['toolCalls']>[number] = {
  id: 'tool-agent', name: 'Agent', input: { description: 'Survey the tests', prompt: 'Survey', run_in_background: true },
  status: 'completed',
  subagent: {
    id: 'tool-agent', description: 'Survey the tests', prompt: 'Survey', mode: 'async', asyncStatus: 'running',
    isExpanded: false, status: 'running', toolCalls: [],
  },
};
const shellCall: NonNullable<ChatMessage['toolCalls']>[number] = {
  id: 'tool-shell', name: 'Bash', input: { command: 'npm run dev', run_in_background: true },
  status: 'completed', result: 'Command running in background with ID: shell',
};

async function setup() {
  const wrapperEl = document.body.createDiv({ cls: 'claudian-messages-wrapper' });
  const messagesEl = wrapperEl.createDiv({ cls: 'claudian-messages' });
  let scrollTop = 0;
  Object.defineProperties(messagesEl, {
    scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
    scrollHeight: { configurable: true, get: () => 2000 },
    clientHeight: { configurable: true, get: () => 400 },
  });
  const renderer = new MessageRenderer(await createChatFeatureHost({ settings: { mediaFolder: '' } }), new Component(), messagesEl);
  renderer.renderMessages([...turn(0), ...turn(1, [agentCall]), ...turn(2, [shellCall]), ...turn(3)], () => 'Hello');
  return { wrapperEl, messagesEl, renderer };
}

function focus(options: ConstructorParameters<typeof TranscriptTaskFocus>[0]) {
  const created = new TranscriptTaskFocus(options);
  focuses.push(created);
  return created;
}

const shown = (el: Element | null) => {
  for (let node = el; node; node = node.parentElement) if (getComputedStyle(node).display === 'none') return false;
  return !!el;
};

beforeEach(() => {
  document.body.replaceChildren();
  style = document.head.appendChild(document.createElement('style'));
  style.textContent = '.claudian-hidden.claudian-hidden { display: none; }\n'
    + fs.readFileSync(path.join(process.cwd(), 'src/style/components/background-tasks.css'), 'utf8');
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el) => {
    (el as HTMLElement).createEl('p', { text: markdown });
  });
});

afterEach(() => {
  focuses.splice(0).forEach(created => created.exit());
  style.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shows an agent on its own with its card open, and goes back to where the reader was', async () => {
  const { wrapperEl, messagesEl, renderer } = await setup();
  // The reader scrolled up to read.
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 420;
  fireEvent.scroll(messagesEl);
  const card = renderer.openToolCall('tool-agent')!;
  const header = within(card).getAllByRole('button')[0]!;
  expect(header.getAttribute('aria-expanded')).toBe('false');
  const onExit = vi.fn();
  const task: ProviderBackgroundTask = { id: 'agent', kind: 'agent', description: 'Survey the tests', agentType: 'Explore', toolCallId: 'tool-agent', since: start };

  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-agent'), task,
    restoreReading: renderer.captureReadingPosition(), isLive: () => true, onExit });
  expect(shown(card)).toBe(true);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  for (const id of ['u0', 'a0', 'u1', 'u2', 'a2', 'u3', 'a3']) {
    expect(shown(messagesEl.querySelector(`[data-message-id="${id}"]`))).toBe(false);
  }
  // The answer beside the card in its own message hides too; only the card remains.
  expect(shown(within(messagesEl.querySelector<HTMLElement>('[data-message-id="a1"]')!).getByText('Answer 1'))).toBe(false);
  const back = within(wrapperEl).getByRole('button', { name: 'Back to conversation' });
  expect(document.activeElement).toBe(back);
  expect(messagesEl.scrollTop).toBe(0);
  expect(await axe(wrapperEl)).toHaveNoViolations();

  fireEvent.click(back);
  // Focus was on Back, so the caller is told to give it a new home.
  expect(onExit).toHaveBeenCalledExactlyOnceWith(true);
  expect(within(wrapperEl).queryByRole('button', { name: 'Back to conversation' })).toBeNull();
  for (const id of ['u0', 'a0', 'a1', 'u3', 'a3']) expect(shown(messagesEl.querySelector(`[data-message-id="${id}"]`))).toBe(true);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  expect(messagesEl.scrollTop).toBe(420);
});

it('follows a shell output tail while it runs and stops reading after it ends', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { wrapperEl, messagesEl, renderer } = await setup();
  const card = renderer.openToolCall('tool-shell')!;
  let live = true;
  const outputs: Array<ProviderBackgroundTaskOutput | null> = [
    { output: '', truncated: false },
    { output: 'ready on :3000', truncated: true },
    null,
  ];
  const readOutput = vi.fn(async () => outputs.shift() ?? null);
  const task: ProviderBackgroundTask = { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start };
  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-shell'), task, readOutput,
    restoreReading: renderer.captureReadingPosition(), isLive: () => live, onExit: vi.fn() });

  const output = messagesEl.querySelector<HTMLElement>('pre')!;
  expect(shown(output)).toBe(true);
  await vi.waitFor(() => expect(output.textContent).toBe('No output yet.'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(output.textContent).toBe('ready on :3000');
  expect(within(wrapperEl).getByText('Showing the end of a longer output.')).toBeTruthy();

  // The read after the task ended fails; the last output it showed stays.
  live = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(readOutput).toHaveBeenCalledTimes(3);
  expect(output.textContent).toBe('ready on :3000');
  await vi.advanceTimersByTimeAsync(5000);
  expect(readOutput).toHaveBeenCalledTimes(3);
});

it('leaves focus on its own when the transcript rerenders without the card', async () => {
  const { wrapperEl, messagesEl, renderer } = await setup();
  const onExit = vi.fn();
  const card = renderer.openToolCall('tool-agent')!;
  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-agent'),
    task: { id: 'agent', kind: 'agent', description: 'Survey the tests', toolCallId: 'tool-agent', since: start },
    restoreReading: renderer.captureReadingPosition(), isLive: () => true, onExit });

  renderer.renderMessages(turn(9), () => 'Hello');
  await waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
  expect(shown(messagesEl.querySelector('[data-message-id="u9"]'))).toBe(true);
  expect(within(wrapperEl).queryByRole('button', { name: 'Back to conversation' })).toBeNull();
});

it('hands going back to the next task entered, so Back returns to where the reader first was', async () => {
  const { wrapperEl, messagesEl, renderer } = await setup();
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 300;
  fireEvent.scroll(messagesEl);
  const restoreReading = vi.fn(renderer.captureReadingPosition());
  const agentCard = renderer.openToolCall('tool-agent')!;
  const firstExit = vi.fn();
  const first = focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: agentCard, findTarget: () => agentCard,
    task: { id: 'agent', kind: 'agent', description: 'Survey the tests', toolCallId: 'tool-agent', since: start },
    restoreReading, isLive: () => true, onExit: firstExit });

  const shellCard = renderer.openToolCall('tool-shell')!;
  const handed = first.handOff();
  expect(firstExit).toHaveBeenCalledExactlyOnceWith(false);
  expect(restoreReading).not.toHaveBeenCalled();
  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: shellCard, findTarget: () => shellCard,
    task: { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start },
    restoreReading: handed, isLive: () => true, onExit: vi.fn() });
  expect(shown(shellCard)).toBe(true);
  expect(shown(agentCard)).toBe(false);
  expect(within(wrapperEl).getAllByRole('button', { name: 'Back to conversation' })).toHaveLength(1);

  fireEvent.click(within(wrapperEl).getByRole('button', { name: 'Back to conversation' }));
  expect(restoreReading).toHaveBeenCalledTimes(1);
  expect(messagesEl.scrollTop).toBe(300);
});

it('moves to the replacement when the card rerenders in place, output panel and all', async () => {
  const { wrapperEl, messagesEl, renderer } = await setup();
  const card = renderer.openToolCall('tool-shell')!;
  const onExit = vi.fn();
  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-shell'),
    task: { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start },
    readOutput: async () => ({ output: 'ready', truncated: false }),
    restoreReading: renderer.captureReadingPosition(), isLive: () => true, onExit });
  const output = messagesEl.querySelector<HTMLElement>('.claudian-task-focus-output')!;

  // A card view replaces a card by inserting the new one before the old and removing the old.
  const replacement = card.cloneNode(true) as HTMLElement;
  card.parentElement!.insertBefore(replacement, card);
  card.remove();

  await waitFor(() => expect(replacement.nextElementSibling).toBe(output));
  expect(onExit).not.toHaveBeenCalled();
  expect(shown(replacement)).toBe(true);
  expect(shown(output)).toBe(true);
  expect(shown(messagesEl.querySelector('[data-message-id="u0"]'))).toBe(false);
});

it('reads no output while the transcript is hidden, and catches up once it shows', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { wrapperEl, messagesEl, renderer } = await setup();
  const card = renderer.openToolCall('tool-shell')!;
  let live = true;
  const readOutput = vi.fn(async () => ({ output: live ? 'running' : 'exited', truncated: false }));
  focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-shell'),
    task: { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start },
    readOutput, restoreReading: renderer.captureReadingPosition(), isLive: () => live, onExit: vi.fn() });
  await vi.waitFor(() => expect(readOutput).toHaveBeenCalledTimes(1));

  // The tab goes to the background, and the task ends there.
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, get: () => 0 });
  live = false;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(readOutput).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);

  // Shown again: one read shows how it finished, then reading stops.
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, get: () => 400 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(readOutput).toHaveBeenCalledTimes(2);
  expect(messagesEl.querySelector('pre')?.textContent).toBe('exited');
  await vi.advanceTimersByTimeAsync(5000);
  expect(readOutput).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('leaves no output timer behind when it exits while the transcript is hidden', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { wrapperEl, messagesEl, renderer } = await setup();
  const card = renderer.openToolCall('tool-shell')!;
  const created = focus({ messagesEl, barParentEl: wrapperEl, follow: renderer.follow, target: card, findTarget: () => renderer.openToolCall('tool-shell'),
    task: { id: 'shell', kind: 'shell', description: 'npm run dev', toolCallId: 'tool-shell', since: start },
    readOutput: async () => ({ output: 'running', truncated: false }),
    restoreReading: renderer.captureReadingPosition(), isLive: () => true, onExit: vi.fn() });
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, get: () => 0 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(vi.getTimerCount()).toBe(1);
  created.exit();
  expect(vi.getTimerCount()).toBe(0);
});
