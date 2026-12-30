/** @vitest-environment jsdom */
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, within } from '@testing-library/dom';
import { Component } from 'obsidian';

import type { ChatMessage } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

const prompt = (id: string): ChatMessage => ({ id, role: 'user', content: `Prompt ${id}`, timestamp: testDate().getTime() });

let animated: Element[];

// jsdom implements neither Web Animations nor media queries.
beforeEach(() => {
  animated = [];
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true, value: function (this: HTMLElement) { animated.push(this); },
  });
});

afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  delete (window as Partial<Window>).matchMedia;
  document.body.replaceChildren();
});

async function setup() {
  const messagesEl = document.body.createDiv();
  return { messagesEl, renderer: new MessageRenderer(await createChatFeatureHost(), new Component(), messagesEl) };
}

it('animates a sent prompt inside its message, and nothing in replayed history', async () => {
  const { messagesEl, renderer } = await setup();
  renderer.renderMessages([prompt('old')], () => 'Hello');
  expect(within(messagesEl).getByText('Prompt old')).toBeTruthy();
  expect(animated).toEqual([]);

  renderer.addPrompt(prompt('new'));
  expect(animated).toHaveLength(1);
  expect(animated[0].textContent).toContain('Prompt new');
  // Follow measures the message itself, so moving it would misplace the reader.
  expect(animated[0].matches('[data-message-id]')).toBe(false);
  renderer.dispose();
});

it.each([[false, 1], [true, 0]])('animates an expanding disclosure, with reduced motion %s, %i times', async (reduced, times) => {
  window.matchMedia = (query => ({ matches: reduced && query.includes('reduce') })) as typeof window.matchMedia;
  const { messagesEl, renderer } = await setup();
  renderer.renderMessages([prompt('u'), {
    id: 'a', role: 'assistant', content: '', timestamp: testDate().getTime(),
    contentBlocks: [{ type: 'thinking', content: 'Weighing options' }],
  }], () => 'Hello');
  const header = within(messagesEl).getByRole('button', { name: /thought/i });

  fireEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(animated).toHaveLength(times);
  fireEvent.click(header);
  expect(animated).toHaveLength(times);
  renderer.dispose();
});
