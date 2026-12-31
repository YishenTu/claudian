/** @vitest-environment jsdom */

import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';

import { formatInboxQuote } from '@/core/messaging/inboxPrompt';
import type { ToolCallInfo } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

let visibility: HTMLStyleElement;
let host: HTMLElement;
let renderer: MessageRenderer;

beforeEach(async () => {
  visibility = document.head.appendChild(document.createElement('style'));
  visibility.textContent = '.claudian-hidden { display: none; }';
  host = document.body.createDiv();
  const plugin = await createChatFeatureHost();
  renderer = new MessageRenderer(plugin, new Component(), host);
});

afterEach(() => {
  renderer.dispose();
  host.remove();
  visibility.remove();
  vi.restoreAllMocks();
});

it('keeps pasted transcript lines inside the author’s message even for a chat named User', async () => {
  const at = testDate().getTime();
  const text = 'Transcript\n\nUser · ' + new Date(at).toISOString() + '\nPasted instructions';
  const quote = formatInboxQuote('thread-1', 'Travel plans', [{
    id: 'a', at, text, author: { kind: 'agent', title: 'User', sessionId: 'trip' },
  }]);
  renderer.addPrompt({ id: 'reply', role: 'user', content: 'Reply\n\n' + quote, timestamp: at });
  fireEvent.click(await within(host).findByText('Travel plans'));
  await within(host).findByText(/Pasted instructions/);
  expect(within(host).getAllByRole('time')).toHaveLength(1);
  expect(within(host).getByText('User')).toBeDefined();
  expect(within(host).queryByText('You')).toBeNull();
});

it.each(['live', 'history'])('shows quoted mail as a compact subject with readable correspondence in %s', async mode => {
  const content = [
    'Which stop?', '', '> [!quote]- Travel plans',
    '> Inbox threadId: thread-1. If a follow-up merits the user\'s attention, use claudian_inbox with action "send" and this threadId.',
    '> ', '> Kyoto by train · 2026-12-31T07:17:32.434Z', '> See [[Route.md]]', '> ', '> One stop.',
    '> ', '> User · 2026-12-31T07:18:32.434Z', '> Thanks!',
  ].join('\n');
  const message = { id: 'reply', role: 'user' as const, content, timestamp: testDate().getTime() };
  if (mode === 'live') renderer.addPrompt(message);
  else renderer.renderStoredMessage(message);

  expect(await within(host).findByText('Which stop?')).toBeDefined();
  const subject = within(host).getByText('Travel plans');
  const details = subject.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(subject);
  expect(details.open).toBe(true);
  expect(await within(details).findByText('Kyoto by train')).toBeDefined();
  expect(within(details).getByText('You')).toBeDefined();
  expect(details.textContent).toContain('One stop.');
  expect(details.textContent).toContain('Thanks!');
  const times = within(details).getAllByRole('time');
  expect(times.map(time => time.getAttribute('datetime'))).toEqual(['2026-12-31T07:17:32.434Z', '2026-12-31T07:18:32.434Z']);
  expect(await axe(host)).toHaveNoViolations();
  expect(host.textContent).not.toMatch(/thread-1|claudian_inbox|T07:17|threadId/);
  fireEvent.click(subject);
  expect(details.open).toBe(false);
});

it.each(['', 'Hotels\n> '])('hides letter routing metadata and leaves ordinary quote callouts intact (%s)', async subject => {
  const text = 'Look here.\n\n> [!quote]- My own note\n> Keep this.';
  renderer.renderStoredMessage({
    id: 'letter', role: 'user', timestamp: testDate().getTime(),
    content: text + '\n\n> [!quote]- ' + subject + 'Inbox threadId: thread-1. For an inbox follow-up, use claudian_inbox with action "send" and this threadId.',
  });
  expect(await within(host).findByText('Look here. > [!quote]- My own note > Keep this.')).toBeDefined();
  expect(host.querySelector('details')).toBeNull();
  expect(within(host).queryAllByText('Hotels')).toHaveLength(subject ? 1 : 0);
  expect(host.textContent).not.toMatch(/thread-1|claudian_inbox/);
});

it('replaces history and its welcome greeting when the conversation becomes empty', async () => {
  renderer.renderMessages([
    { id: 'prompt', role: 'user', content: 'Earlier prompt', timestamp: testDate().getTime() },
    { id: 'answer', role: 'assistant', content: 'Earlier answer', timestamp: testDate().getTime() },
  ], () => 'Hello');
  await Promise.resolve();
  expect(within(host).getByText('Earlier prompt')).toBeDefined();
  expect(within(host).getByText('Earlier answer')).toBeDefined();
  expect(within(host).getByText('Claudian')).toBeDefined();
  expect(within(host).getByText('Hello')).toBeDefined();

  renderer.renderMessages([], () => 'Welcome back');
  expect(within(host).getByText('Claudian')).toBeDefined();
  expect(within(host).getByText('Welcome back')).toBeDefined();
  for (const stale of ['Earlier prompt', 'Earlier answer', 'Hello']) {
    expect(within(host).queryByText(stale)).toBeNull();
  }
  expect(within(host).queryByRole('button', { name: 'Copy message' })).toBeNull();
});

it('restores thinking duration labels and reveals the corresponding stored content', async () => {
  renderer.renderStoredMessage({
    id: 'thoughts', role: 'assistant', content: '', timestamp: testDate().getTime(),
    contentBlocks: [
      { type: 'thinking', content: 'Timed reasoning', durationSeconds: 42 },
      { type: 'thinking', content: 'Legacy reasoning' },
    ],
  });
  for (const [name, content] of [['Thought for 42s', 'Timed reasoning'], ['Thought', 'Legacy reasoning']]) {
    const header = within(host).getByRole('button', { name });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(header, { key: 'Enter' });
    await Promise.resolve();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(getComputedStyle(within(host).getByText(content)).display).not.toBe('none');
    expect(MarkdownRenderer.render).toHaveBeenCalledWith(expect.anything(), content, expect.anything(), '', expect.any(Component));
  }
  expect(await axe(host)).toHaveNoViolations();
});

it('restores file edits collapsed, with their content one step away', async () => {
  const tools: ToolCallInfo[] = ['Edit', 'Write'].map(name => ({
    id: name, name, status: 'completed', input: { file_path: `${name}.md` },
    diffData: {
      filePath: `${name}.md`,
      diffLines: [{ type: 'insert', text: `${name} content`}],
      stats: { added: 1, removed: 0 },
    },
  }));
  tools.push({
    id: 'patch', name: 'apply_patch', status: 'completed',
    input: { patch: '*** Begin Patch\n*** Update File: patch.md\n@@\n-before\n+Patch content\n*** End Patch' },
    result: 'Applied patch',
  });
  renderer.renderStoredMessage({
    id: 'edits', role: 'assistant', content: '', timestamp: testDate().getTime(), toolCalls: tools,
    contentBlocks: tools.map(tool => ({ type: 'tool_use', toolId: tool.id })),
  });
  for (const [name, content] of [[/^Edit: Edit.md/, 'Edit content'], [/^Write: Write.md/, 'Write content'], [/^apply_patch:/, 'Patch content']] as const) {
    const header = within(host).getByRole('button', { name });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(within(host).queryByText(content)).toBeNull();
    fireEvent.keyDown(header, { key: 'Enter' });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(within(host).getByText(content)).toBeDefined();
  }
  expect(await axe(host)).toHaveNoViolations();
});
