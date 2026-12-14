/** @vitest-environment jsdom */
import { useTranscriptGeometry } from '@test/helpers/dom/transcriptGeometry';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent } from '@testing-library/dom';
import { Component } from 'obsidian';

import type { ChatMessage } from '@/core/types';
import type { AutoScrollMode } from '@/core/types/settings';
import { type LiveTranscriptOptions, MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  document.body.replaceChildren();
});

function transcript(): ChatMessage[] {
  return Array.from({ length: 6 }, (_, index) => [
    { id: `u${index}`, role: 'user' as const, content: `Prompt ${index}`, timestamp: testDate().getTime() },
    { id: `a${index}`, role: 'assistant' as const, content: `Answer ${index}`, timestamp: testDate().getTime(),
      completedAt: testDate().getTime(), contentBlocks: [{ type: 'text' as const, content: `Answer ${index}` }] },
  ]).flat();
}

/** A transcript whose messages grow by 300px when their late content (an image, a diagram, streamed text) lays out. */
async function createTranscript(autoScrollMode: AutoScrollMode, { viewportHeight = 400 } = {}) {
  const messagesEl = document.body.createDiv();
  const plugin = await createChatFeatureHost({ settings: { mediaFolder: '', autoScrollMode } });
  const renderer = new MessageRenderer(plugin, new Component(), messagesEl);
  cleanups.push(() => renderer.dispose());
  const grown = new Set<string>();
  const geometry = useTranscriptGeometry(messagesEl, {
    viewportHeight, rowHeight: row => 100 + (grown.has(row.dataset.messageId ?? '') ? 300 : 0),
  });
  const grow = (id: string) => { grown.add(id); geometry.layout(); };
  return { messagesEl, renderer, geometry, grow };
}

/** An opened transcript after the browser's first layout of it. */
async function openTranscript(autoScrollMode: AutoScrollMode) {
  const opened = await createTranscript(autoScrollMode);
  opened.renderer.renderMessages(transcript(), () => 'Welcome');
  await Promise.resolve();
  opened.geometry.layout();
  expect(opened.messagesEl.scrollTop).toBe(opened.geometry.bottom());
  return { ...opened, growLastReply: () => opened.grow('a5') };
}

const liveResponse = (id: string): LiveTranscriptOptions => ({
  isResponseOpen: messageId => messageId === id,
  isSubagentTracked: () => false,
  onToolRendered: () => undefined,
  renderSubagent: () => undefined,
  reservePendingSubagent: () => false,
});

it.each(['prompt', 'off', 'always'] as const)('follows late content growth after opening only as the setting allows (auto-scroll %s)', async autoScroll => {
  const { messagesEl, geometry, growLastReply } = await openTranscript(autoScroll);
  const before = messagesEl.scrollTop;

  growLastReply();

  expect(geometry.bottom()).toBe(before + 300);
  expect(messagesEl.scrollTop).toBe(autoScroll === 'off' ? before : geometry.bottom());
});

it('pauses for upward scrolls chained from a widget with no wheel event on the transcript', async () => {
  const { messagesEl, growLastReply } = await openTranscript('prompt');
  messagesEl.createEl('iframe', { cls: 'claudian-widget-frame' });
  const reading = messagesEl.scrollTop - 100;
  messagesEl.scrollTop = reading;
  fireEvent.scroll(messagesEl);
  growLastReply();
  expect(messagesEl.scrollTop).toBe(reading);
});

it('leaves a reader who scrolled up in place when late content grows', async () => {
  const { messagesEl, growLastReply } = await openTranscript('prompt');
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = 200;
  fireEvent.scroll(messagesEl);

  growLastReply();

  expect(messagesEl.scrollTop).toBe(200);
});

it('ignores wheel input without transcript movement and small upward jitter', async () => {
  const { messagesEl, geometry, growLastReply } = await openTranscript('prompt');
  fireEvent.wheel(messagesEl, { deltaX: 60 });
  fireEvent.wheel(messagesEl.lastElementChild!, { deltaY: -100 });
  fireEvent.wheel(messagesEl, { deltaY: -2 });
  messagesEl.scrollTop -= 2;
  fireEvent.scroll(messagesEl);

  growLastReply();

  expect(messagesEl.scrollTop).toBe(geometry.bottom());
});

it('pauses on several small steps upward within the old bottom buffer, until a new send', async () => {
  const { messagesEl, renderer, geometry, growLastReply } = await openTranscript('prompt');
  for (let index = 0; index < 3; index++) {
    fireEvent.wheel(messagesEl, { deltaY: -3 });
    messagesEl.scrollTop -= 3;
    fireEvent.scroll(messagesEl);
  }
  const reading = messagesEl.scrollTop;
  const arrival = renderer.follow.holdArrival();
  growLastReply();
  arrival();
  expect(messagesEl.scrollTop).toBe(reading);
  messagesEl.scrollTop = geometry.bottom();
  fireEvent.scroll(messagesEl);
  const bottom = messagesEl.scrollTop;
  renderer.addMessage({ id: 'late', role: 'assistant', content: '', timestamp: testDate().getTime() });
  geometry.resizeViewport(300);
  expect(geometry.bottom()).toBeGreaterThan(bottom);
  expect(messagesEl.scrollTop).toBe(bottom);
});

it.each([
  { reader: 'at the bottom', top: (bottom: number) => bottom, expected: (bottom: number) => bottom },
  { reader: 'reading further up', top: () => 200, expected: () => 200 },
])('keeps a reader $reader in place when the viewport shrinks', async ({ top, expected }) => {
  const { messagesEl, geometry } = await openTranscript('off');
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = top(geometry.bottom());
  fireEvent.scroll(messagesEl);

  // A multi-line draft grows the composer, taking height from the transcript.
  geometry.resizeViewport(250);

  expect(messagesEl.scrollTop).toBe(expected(geometry.bottom()));
});

it('stops following once its presentation is disposed', async () => {
  const { messagesEl, renderer, geometry } = await openTranscript('prompt');
  const saved = renderer.follow.capture();
  renderer.dispose();
  messagesEl.scrollTop = 0;
  // Content a later owner puts in the released element must not be scrolled by the old one.
  for (let index = 0; index < 10; index++) messagesEl.createDiv({ cls: 'claudian-message' });
  geometry.layout();
  geometry.resizeViewport(300);
  messagesEl.dispatchEvent(new Event('scroll'));

  renderer.follow.restore(saved);
  renderer.addPrompt({ id: 'sent', role: 'user', content: 'Sent', timestamp: testDate().getTime() });
  expect(geometry.bottom()).toBeGreaterThan(0);
  expect(messagesEl.scrollTop).toBe(0);
});

it('keeps a held arrival through first layout without enabling streaming follow', async () => {
  const { renderer, messagesEl, geometry, grow } = await createTranscript('off');
  renderer.renderMessages(transcript(), () => 'Welcome');
  const finishArrival = renderer.follow.holdArrival();
  await Promise.resolve();
  geometry.layout();
  grow('a5');
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom());
  finishArrival();
  expect(messagesEl.scrollTop).toBe(geometry.bottom());
  const landed = messagesEl.scrollTop;
  grow('a4');
  expect(messagesEl.scrollTop).toBe(landed);
});

it('does not let a delayed arrival take back a reader who scrolled up after following it', async () => {
  const { messagesEl, renderer, geometry, growLastReply } = await openTranscript('prompt');
  const captured = messagesEl.scrollTop;
  const followArrival = renderer.follow.holdArrival();
  // Earlier parts of the arrival render and are followed before it finishes.
  growLastReply();
  expect(messagesEl.scrollTop).toBe(geometry.bottom());
  fireEvent.wheel(messagesEl, { deltaY: -100 });
  messagesEl.scrollTop = captured + 100;
  fireEvent.scroll(messagesEl);

  followArrival();

  expect(messagesEl.scrollTop).toBe(captured + 100);
});

it.each([
  { opening: 'a visible transcript with a reply still streaming', hiddenArrival: false },
  { opening: 'a hidden transcript that receives an arrival before it is shown', hiddenArrival: true },
])('lands at the end of $opening, then follows growth only as the setting allows', async ({ hiddenArrival }) => {
  const { messagesEl, renderer, geometry, grow } = await createTranscript('off', { viewportHeight: hiddenArrival ? 0 : 400 });
  const messages = transcript();
  renderer.renderMessages(messages, () => 'Welcome', hiddenArrival ? undefined : liveResponse('a5'));
  if (hiddenArrival) {
    const followArrival = renderer.follow.holdArrival();
    renderer.addMessage({ id: 'late', role: 'assistant', content: '', timestamp: testDate().getTime() });
    followArrival();
  }
  // Layout follows the rendering task, after its mutations have been observed.
  await Promise.resolve();
  if (hiddenArrival) geometry.resizeViewport(400);
  else geometry.layout();
  expect(messagesEl.scrollTop).toBe(geometry.bottom());
  const landed = messagesEl.scrollTop;

  grow(hiddenArrival ? 'late' : 'a5');

  expect(geometry.bottom()).toBe(landed + 300);
  expect(messagesEl.scrollTop).toBe(landed);
});

function send(renderer: MessageRenderer) {
  renderer.addPrompt({ id: 'prompt', role: 'user', content: 'Current prompt', timestamp: testDate().getTime() });
  return renderer.addReply({ id: 'reply', role: 'assistant', content: '', timestamp: testDate().getTime() });
}

it('retains the last three lines of a viewport-filling prompt above the new reply', async () => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('prompt');
  messagesEl.style.paddingTop = '12px';
  messagesEl.style.lineHeight = '20px';
  geometry.resizeViewport(300);
  grow('prompt');
  const reply = send(renderer);
  await Promise.resolve();
  grow('reply');
  expect(reply.getBoundingClientRect().top).toBe(72);
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom());
});

it('reveals a new turn with an invisible question answer and stops at the reply', async () => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('prompt');
  messagesEl.scrollTop = 200;
  fireEvent.scroll(messagesEl);
  const timestamp = testDate().getTime();
  renderer.addPrompt({ id: 'answer', role: 'user', content: 'Answer', displayContent: '', timestamp });
  renderer.addMessage({ id: 'notification', role: 'assistant', content: '', isAutomaticResponse: true,
    contentBlocks: [{ type: 'task_notification', content: 'Job finished' }], timestamp });
  const reply = renderer.addReply({ id: 'reply', role: 'assistant', content: '', timestamp });
  expect(messagesEl.scrollTop).toBe(geometry.bottom());
  await Promise.resolve();
  geometry.resizeViewport(250);
  grow('reply');
  expect(reply.getBoundingClientRect().top).toBe(0);
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom());
});

it.each(['arrival', 'composer'])('never pulls a reader back to a prompt on %s with auto-scroll off', async action => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('off');
  send(renderer);
  await Promise.resolve();
  grow('reply');
  messagesEl.scrollTop = geometry.bottom();
  fireEvent.scroll(messagesEl);
  const end = messagesEl.scrollTop;
  if (action === 'composer') geometry.resizeViewport(250);
  else renderer.addMessage({ id: 'late', role: 'assistant', content: 'More', timestamp: testDate().getTime() });
  expect(messagesEl.scrollTop).toBeGreaterThanOrEqual(end);
});

it('keeps the same text in view when a diagram above the reader grows, including across relocation', async () => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('prompt');
  messagesEl.scrollTop = 450;
  fireEvent.scroll(messagesEl);
  const reading = messagesEl.querySelector('[data-message-id="u2"]')!;
  expect(reading.getBoundingClientRect().top).toBe(-50);
  grow('a0');
  expect(reading.getBoundingClientRect().top).toBe(-50);
  const saved = renderer.follow.capture();
  messagesEl.scrollTop = 0;
  grow('a1');
  renderer.follow.restore(saved);
  expect(reading.getBoundingClientRect().top).toBe(-50);
  geometry.resizeViewport(280);
  expect(reading.getBoundingClientRect().top).toBe(-50);
});

it('keeps a new prompt bound when Zen finishes restoring the previous history', async () => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('prompt');
  const saved = renderer.follow.capture();
  renderer.follow.restore(saved);
  send(renderer);
  await Promise.resolve();
  renderer.follow.restore(saved);
  grow('reply');
  expect(messagesEl.querySelector('[data-message-id="prompt"]')!.getBoundingClientRect().top).toBe(0);
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom());
});

it('reapplies the prompt limit after a temporary small Zen viewport', async () => {
  const { renderer, messagesEl, geometry, grow } = await openTranscript('prompt');
  send(renderer);
  await Promise.resolve();
  const saved = renderer.follow.capture();
  geometry.resizeViewport(150);
  renderer.follow.restore(saved);
  geometry.resizeViewport(400);
  renderer.follow.restore(saved);
  grow('reply');
  expect(messagesEl.querySelector('[data-message-id="prompt"]')!.getBoundingClientRect().top).toBe(0);
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom());
});

it('counts actual small trackpad steps across renders and ignores wheel events inside a code block', async () => {
  const { renderer, messagesEl, geometry } = await openTranscript('prompt');
  const code = messagesEl.lastElementChild!.createEl('pre');
  for (let i = 0; i < 3; i++) {
    fireEvent.wheel(code, { deltaY: -40 });
    fireEvent.scroll(code);
    geometry.layout();
  }
  renderer.addMessage({ id: 'before', role: 'assistant', content: '', timestamp: testDate().getTime() });
  expect(messagesEl.scrollTop).toBe(geometry.bottom());
  for (let i = 0; i < 3; i++) {
    fireEvent.wheel(messagesEl, { deltaY: -3 });
    messagesEl.scrollTop -= 3;
    fireEvent.scroll(messagesEl);
    renderer.addMessage({ id: 'chunk-' + i, role: 'assistant', content: '', timestamp: testDate().getTime() });
    geometry.layout();
  }
  expect(messagesEl.scrollTop).toBeLessThan(geometry.bottom() - 90);
});
