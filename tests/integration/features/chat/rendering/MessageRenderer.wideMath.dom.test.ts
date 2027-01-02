// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { ControlledResizeObserver, triggerResize } from '@test/helpers/dom/ResizeObserver';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { Component, MarkdownRenderer } from 'obsidian';

import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

const WIDE_FORMULA_WIDTH = 900;
const NARROW_FORMULA_WIDTH = 40;

const RESIZE: Omit<ResizeObserverEntry, 'target'> = {
  borderBoxSize: [],
  contentBoxSize: [],
  contentRect: new DOMRect(),
  devicePixelContentBoxSize: [],
};

function rectList(...rects: DOMRect[]): DOMRectList {
  return Object.assign(rects, { item: (index: number) => rects[index] ?? null });
}

describe('inline math wider than its text', () => {
  let messagesEl: HTMLElement;
  let contentEl: HTMLElement;
  let renderer: MessageRenderer;
  let style: HTMLStyleElement;
  let paneWidth: number;

  beforeEach(async () => {
    document.body.replaceChildren();
    style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    messagesEl = document.body.createDiv({ cls: 'claudian-messages' });
    contentEl = messagesEl.createDiv({ cls: 'claudian-message-content' }).createDiv();
    renderer = new MessageRenderer(
      await createChatFeatureHost({ settings: { mediaFolder: '' } }),
      new Component(),
      messagesEl,
    );
    vi.mocked(MarkdownRenderer.renderMarkdown).mockImplementationOnce(async (_markdown, target) => {
      target.insertAdjacentHTML('beforeend',
        '<p>Edges <span class="math math-inline">E</span> and <span class="math math-inline">x</span>.</p>');
    });
    // jsdom has no layout, so the widths the browser would report come from here.
    paneWidth = 300;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, paneWidth, 24));
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
      const natural = this.dataset.claudianTex === '$E$' ? WIDE_FORMULA_WIDTH : NARROW_FORMULA_WIDTH;
      // A formula that already scrolls no longer reports its natural width.
      const width = getComputedStyle(this).overflowX === 'auto' ? Math.min(natural, paneWidth) : natural;
      return rectList(new DOMRect(0, 0, width, 24));
    });
  });

  afterEach(() => {
    renderer.dispose();
    style.remove();
    vi.restoreAllMocks();
  });

  function resize(width: number): void {
    paneWidth = width;
    triggerResize(contentEl.querySelector('p')!, RESIZE);
  }

  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const scrolling = () => Array.from(contentEl.querySelectorAll('.math'))
    .filter(formula => getComputedStyle(formula).overflowX === 'auto')
    .map(formula => formula.getAttribute('data-claudian-tex'));

  it.each(['whole', 'streamed'])('scrolls only the overflowing formula of a %s render as the pane resizes', async (kind) => {
    const markdown = 'Edges $E$ and $x$.';
    if (kind === 'whole') await renderer.renderContent(contentEl, markdown);
    else await renderer.renderStreamingContent(contentEl, markdown, {});

    resize(300);
    await nextFrame();
    expect(scrolling()).toEqual(['$E$']);

    // A second pass measures the natural width again, not the one scrolling gave the formula.
    resize(299);
    await nextFrame();
    expect(scrolling()).toEqual(['$E$']);

    resize(1_000);
    await nextFrame();
    expect(scrolling()).toEqual([]);
  });

  it('keeps measuring after the transcript moves to another window', async () => {
    await renderer.renderContent(contentEl, 'Edges $E$ and $x$.');
    const frame = document.body.appendChild(document.createElement('iframe'));
    onTestFinished(() => frame.remove());
    const popout = frame.contentWindow as Window & typeof globalThis;
    popout.document.head.append(style);
    const popoutObservers: ControlledResizeObserver[] = [];
    popout.ResizeObserver = class extends ControlledResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        popoutObservers.push(this);
      }
    };

    popout.document.body.append(messagesEl);
    startNodeInsertAnimations(messagesEl);
    // Only the window that shows the transcript reports its resizes.
    for (const observer of popoutObservers) observer.deliver({ ...RESIZE, target: contentEl.querySelector('p')! });
    await new Promise(resolve => popout.requestAnimationFrame(resolve));

    expect(scrolling()).toEqual(['$E$']);
  });

  it.each(['with a measurement pending', 'with none pending'])('stops measuring once the render is released %s', async (when) => {
    await renderer.renderContent(contentEl, 'Edges $E$ and $x$.');
    const block = contentEl.querySelector('p')!;

    if (when === 'with a measurement pending') resize(300);
    renderer.dispose();
    if (when === 'with none pending') triggerResize(block, RESIZE);
    await nextFrame();

    expect(contentEl.contains(block)).toBe(true);
    expect(scrolling()).toEqual([]);
  });
});
