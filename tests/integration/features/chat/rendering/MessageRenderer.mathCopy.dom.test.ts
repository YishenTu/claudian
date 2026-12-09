/** @vitest-environment jsdom */
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';
import type { Mock } from 'vitest';

import { MessageQuoteController } from '@/features/chat/input/MessageQuoteController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

const PARSED = '<p>Area <span class="math math-inline">x^2 &lt; \\alpha</span> here.</p>'
  + '<div class="math math-block">y = 1</div><p>After</p>';

/**
 * Obsidian appends the parsed Markdown before `render` returns, each formula's TeX as its `.math` text,
 * and typesets the formulas in a later post-processor; the CHTML glyphs it leaves carry no text.
 */
function renderParsedLikeObsidian(): void {
  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, target) => {
    target.insertAdjacentHTML('beforeend', PARSED);
    await Promise.resolve();
    for (const math of target.querySelectorAll('.math:not(.is-loaded)')) {
      math.replaceChildren(target.ownerDocument.createElement('mjx-container'));
      math.classList.add('is-loaded');
    }
  });
}

function select(start: [Node, number], end: [Node, number]): void {
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function copy(target: EventTarget): { prevented: boolean; data: Map<string, string> } {
  const data = new Map<string, string>();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => { data.set(type, value); } },
  });
  target.dispatchEvent(event);
  return { prevented: event.defaultPrevented, data };
}

describe('copying and quoting rendered math', () => {
  let messagesEl: HTMLElement;
  let contentEl: HTMLElement;
  let renderer: MessageRenderer;
  let quote: MessageQuoteController;
  let onQuote: Mock<(text: string) => void>;

  beforeAll(() => {
    // jsdom has no layout, so `innerText` is absent; the host's line breaks are covered by the Obsidian smoke.
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) { return this.textContent; },
    });
  });

  afterAll(() => {
    Reflect.deleteProperty(HTMLElement.prototype, 'innerText');
  });

  beforeEach(async () => {
    document.body.replaceChildren();
    const wrapperEl = document.body.createDiv({ cls: 'claudian-messages-wrapper' });
    messagesEl = wrapperEl.createDiv({ cls: 'claudian-messages' });
    contentEl = messagesEl.createDiv({ cls: 'claudian-message' }).createDiv();
    renderer = new MessageRenderer(
      await createChatFeatureHost({ settings: { mediaFolder: '' } }),
      new Component(),
      messagesEl,
    );
    onQuote = vi.fn();
    quote = new MessageQuoteController({ messagesEl, label: 'Quote', onQuote });
    renderParsedLikeObsidian();
    await renderer.renderContent(contentEl, 'Area $x^2 < \\alpha$ here.\n\n$$\ny = 1\n$$\n\nAfter');
  });

  afterEach(() => {
    quote.dispose();
    renderer.dispose();
    document.getSelection()?.removeAllRanges();
  });

  it('copies formulas as TeX, whole when the selection ends inside one', () => {
    const [inline, display] = contentEl.querySelectorAll('.math');
    expect(inline.classList.contains('is-loaded')).toBe(true);
    expect(inline.textContent).toBe('');

    select([contentEl.querySelector('p')!.firstChild!, 0], [inline.firstChild!, 0]);
    expect(copy(inline)).toEqual({ prevented: true, data: new Map([['text/plain', 'Area $x^2 < \\alpha$']]) });

    select([inline.nextSibling!, 0], [contentEl.lastChild!.firstChild!, 5]);
    expect(copy(display).data.get('text/plain')).toBe(' here.$$y = 1$$After');
  });

  it('leaves selections without a formula to native copy', () => {
    const after = contentEl.lastChild!.firstChild!;
    select([after, 0], [after, 5]);
    expect(copy(after)).toEqual({ prevented: false, data: new Map() });
  });

  it('quotes a selection holding only a formula as its TeX', () => {
    const display = contentEl.querySelector('.math-block')!;
    select([display, 0], [display, 1]);
    expect(document.getSelection()!.toString()).toBe('');
    display.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

    within(messagesEl.parentElement!).getByRole('button', { name: 'Quote' }).click();

    expect(onQuote).toHaveBeenCalledExactlyOnceWith('$$y = 1$$');
  });

  it('copies TeX from a lent content surface until it is disposed', async () => {
    const rootEl = document.body.createDiv();
    const surface = renderer.createContentSurface(rootEl);
    const el = rootEl.createDiv();
    renderParsedLikeObsidian();
    surface.renderMarkdown(el, 'Area $x^2 < \\alpha$ here.\n\n$$\ny = 1\n$$\n\nAfter');
    await vi.waitFor(() => expect(el.querySelectorAll('.math.is-loaded')).toHaveLength(2));
    const inline = el.querySelector('.math')!;

    select([inline, 0], [inline, 1]);
    expect(copy(inline).data.get('text/plain')).toBe('$x^2 < \\alpha$');

    surface.dispose();
    expect(copy(inline)).toEqual({ prevented: false, data: new Map() });
  });
});
