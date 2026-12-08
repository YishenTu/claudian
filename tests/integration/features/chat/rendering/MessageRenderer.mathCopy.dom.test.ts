/** @vitest-environment jsdom */

import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { within } from '@testing-library/dom';
import { Component, MarkdownRenderer } from 'obsidian';
import type { Mock } from 'vitest';

import { MessageQuoteController } from '@/features/chat/input/MessageQuoteController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

function inlineMathHTML(renderedChars: string): string {
  return `<span class="math math-inline is-loaded"><mjx-container class="MathJax" jax="CHTML">`
    + `<mjx-math class="MJX-TEX"></mjx-math>`
    + `<mjx-assistive-mml unselectable="on" display="inline"><math>${renderedChars}</math></mjx-assistive-mml>`
    + `</mjx-container></span>`;
}

function blockMathHTML(renderedChars: string): string {
  return `<div class="math math-block is-loaded"><mjx-container class="MathJax" jax="CHTML" display="true">`
    + `<mjx-math display="true" class="MJX-TEX"></mjx-math>`
    + `<mjx-assistive-mml unselectable="on" display="block"><math>${renderedChars}</math></mjx-assistive-mml>`
    + `</mjx-container></div>`;
}

function selectRange(doc: Document, range: Range): Selection {
  const selection = doc.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

function dispatchCopy(target: EventTarget): { event: Event; data: Map<string, string> } {
  const data = new Map<string, string>();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      setData: (type: string, value: string) => {
        data.set(type, value);
      },
      getData: (type: string) => data.get(type) ?? '',
    },
  });
  target.dispatchEvent(event);
  return { event, data };
}

describe('chat rendered math copy and quote', () => {
  let wrapperEl: HTMLElement;
  let messagesEl: HTMLElement;
  let owner: Component;
  let renderer: MessageRenderer;
  let quoteController: MessageQuoteController;
  let onQuote: Mock<(text: string) => void>;

  beforeEach(async () => {
    document.body.replaceChildren();
    wrapperEl = document.body.createDiv({ cls: 'claudian-messages-wrapper' });
    messagesEl = wrapperEl.createDiv({ cls: 'claudian-messages' });
    owner = new Component();
    owner.load();
    renderer = new MessageRenderer(
      await createChatFeatureHost({ settings: { mediaFolder: '' } }),
      owner,
      messagesEl,
    );
    onQuote = vi.fn();
    quoteController = new MessageQuoteController({
      messagesEl,
      label: 'Quote',
      onQuote,
    });
  });

  afterEach(() => {
    quoteController.dispose();
    renderer.dispose();
    owner.unload();
    vi.restoreAllMocks();
    document.getSelection()?.removeAllRanges();
    document.body.replaceChildren();
  });

  async function renderAssistantMessage(markdown: string, renderedHTML: string): Promise<HTMLElement> {
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _md, el) => {
      el.innerHTML = renderedHTML;
    });
    const msgEl = messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content' });
    const textEl = contentEl.createDiv({ cls: 'claudian-text-block' });
    await renderer.renderContent(textEl, markdown);
    return textEl;
  }

  it('copies and quotes inline and display TeX commands instead of rendered math characters', async () => {
    const markdown = [
      String.raw`Euler's identity $e^{i\pi} + 1 = 0$ and normalized \(\frac{1}{2}\):`,
      '',
      '$$',
      String.raw`\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`,
      '$$',
      '',
      'Done.',
    ].join('\n');
    const html = [
      `<p>Euler's identity ${inlineMathHTML('<mi>e</mi><mi>i</mi><mi>π</mi><mo>+</mo><mn>1</mn><mo>=</mo><mn>0</mn>')} and normalized ${inlineMathHTML('<mn>1</mn><mn>2</mn>')}:</p>`,
      blockMathHTML('<mo>∫</mo><mn>0</mn><mo>∞</mo><mi>e</mi><mo>−</mo><mi>x</mi><mn>2</mn><mi>d</mi><mi>x</mi>'),
      '<p>Done.</p>',
    ].join('\n');
    const textEl = await renderAssistantMessage(markdown, html);

    const range = document.createRange();
    range.selectNodeContents(textEl);
    selectRange(document, range);

    const expected = [
      String.raw`Euler's identity $e^{i\pi} + 1 = 0$ and normalized $\frac{1}{2}$:`,
      '',
      '$$',
      String.raw`\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`,
      '$$',
      '',
      'Done.',
    ].join('\n');

    const { event, data } = dispatchCopy(textEl);
    expect(event.defaultPrevented).toBe(true);
    expect(data.get('text/plain')).toBe(expected);

    textEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    within(wrapperEl).getByRole('button', { name: 'Quote' }).click();
    expect(onQuote).toHaveBeenCalledWith(expected);
  });

  it('copies and quotes a single formula when selecting inside or around one math element', async () => {
    const textEl = await renderAssistantMessage(
      String.raw`Value $\alpha^2 + \beta^2$ here.`,
      `<p>Value ${inlineMathHTML('<mi>α</mi><mn>2</mn><mo>+</mo><mi>β</mi><mn>2</mn>')} here.</p>`,
    );
    const mathEl = textEl.querySelector('.math')!;
    const firstLeaf = mathEl.querySelector('mi')!.firstChild!;
    const lastLeaf = mathEl.querySelectorAll('mn')[1]!.firstChild!;

    const range = document.createRange();
    range.setStart(firstLeaf, 0);
    range.setEnd(lastLeaf, 1);
    selectRange(document, range);

    const { event, data } = dispatchCopy(mathEl);
    expect(event.defaultPrevented).toBe(true);
    expect(data.get('text/plain')).toBe(String.raw`$\alpha^2 + \beta^2$`);

    mathEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    within(wrapperEl).getByRole('button', { name: 'Quote' }).click();
    expect(onQuote).toHaveBeenCalledWith(String.raw`$\alpha^2 + \beta^2$`);
  });

  it('shows the Quote button and copies TeX even when a selected formula has no DOM text nodes', async () => {
    const textEl = await renderAssistantMessage(
      String.raw`Formula $\sum_{i=1}^n x_i$ end.`,
      '<p>Formula <span class="math math-inline is-loaded"><mjx-container><mjx-math></mjx-math></mjx-container></span> end.</p>',
    );
    const paragraph = textEl.querySelector('p')!;
    const range = document.createRange();
    range.setStart(paragraph, 1);
    range.setEnd(paragraph, 2);
    const selection = selectRange(document, range);
    expect(selection.toString()).toBe('');

    const { event, data } = dispatchCopy(paragraph);
    expect(event.defaultPrevented).toBe(true);
    expect(data.get('text/plain')).toBe(String.raw`$\sum_{i=1}^n x_i$`);

    paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    const quoteBtn = within(wrapperEl).getByRole('button', { name: 'Quote' });
    quoteBtn.click();
    expect(onQuote).toHaveBeenCalledWith(String.raw`$\sum_{i=1}^n x_i$`);
  });

  it('expands partial math boundary selections cleanly and excludes untouched adjacent math', async () => {
    const textEl = await renderAssistantMessage(
      String.raw`Before $a_1 + a_2$ middle $b_1 + b_2$ after`,
      `<p>Before ${inlineMathHTML('<mi>a</mi><mn>1</mn><mo>+</mo><mi>a</mi><mn>2</mn>')} middle ${inlineMathHTML('<mi>b</mi><mn>1</mn><mo>+</mo><mi>b</mi><mn>2</mn>')} after</p>`,
    );
    const [firstMath, secondMath] = Array.from(textEl.querySelectorAll('.math'));
    const firstPlus = firstMath.querySelector('mo')!.firstChild!;
    const secondB = secondMath.querySelector('mi')!.firstChild!;

    // Partial overlap with both formulas includes both TeX expressions whole.
    const partialBoth = document.createRange();
    partialBoth.setStart(firstPlus, 0);
    partialBoth.setEnd(secondB, 1);
    selectRange(document, partialBoth);
    expect(dispatchCopy(textEl).data.get('text/plain')).toBe(String.raw`$a_1 + a_2$ middle $b_1 + b_2$`);

    // Ending right at offset 0 of the second formula's first text node does not include it.
    const stopBeforeSecond = document.createRange();
    stopBeforeSecond.setStart(firstPlus, 0);
    stopBeforeSecond.setEnd(secondB, 0);
    selectRange(document, stopBeforeSecond);
    expect(dispatchCopy(textEl).data.get('text/plain')).toBe(String.raw`$a_1 + a_2$ middle `);

    // Starting at the very end of the first formula and ending before the second leaves pure prose untouched.
    const firstLast = firstMath.querySelectorAll('mn')[1]!.firstChild!;
    const proseOnly = document.createRange();
    proseOnly.setStart(firstLast, 1);
    proseOnly.setEnd(secondB, 0);
    selectRange(document, proseOnly);
    const proseCopy = dispatchCopy(textEl);
    expect(proseCopy.event.defaultPrevented).toBe(false);
  });

  it('does not intercept copy when selection contains no math or originates in an editable field', async () => {
    const textEl = await renderAssistantMessage(
      'Plain text without math.',
      '<p>Plain text without math.</p><textarea>editable $x$</textarea>',
    );
    const pText = textEl.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(pText, 0);
    range.setEnd(pText, 10);
    selectRange(document, range);

    expect(dispatchCopy(textEl).event.defaultPrevented).toBe(false);

    const textarea = textEl.querySelector('textarea')!;
    expect(dispatchCopy(textarea).event.defaultPrevented).toBe(false);
  });

  it('preserves hard breaks, lists, tables, and code indentation while skipping UI buttons', async () => {
    const markdown = [
      'Line 1  \nLine 2 $n$',
      '',
      '- First $a$',
      '- Second $b$',
      '',
      '| Sym | Val |',
      '| --- | --- |',
      '| $\\theta$ | 1 |',
      '',
      '```py',
      'def f(n):',
      '    return n',
      '```',
    ].join('\n');
    const html = [
      `<p>Line 1<br>Line 2 ${inlineMathHTML('<mi>n</mi>')}</p>`,
      `<ul><li>First ${inlineMathHTML('<mi>a</mi>')}</li><li>Second ${inlineMathHTML('<mi>b</mi>')}</li></ul>`,
      `<table><thead><tr><th>Sym</th><th>Val</th></tr></thead><tbody><tr><td>${inlineMathHTML('<mi>θ</mi>')}</td><td>1</td></tr></tbody></table>`,
      '<pre><code class="language-claudian-display-only-fence-0">def f(n):\n    return n</code><button class="copy-code-button">Copy</button></pre>',
    ].join('\n');
    const textEl = await renderAssistantMessage(markdown, html);
    renderer.addTextCopyButton(textEl, markdown);

    const range = document.createRange();
    range.selectNodeContents(textEl);
    selectRange(document, range);

    const expected = [
      'Line 1\nLine 2 $n$',
      'First $a$\nSecond $b$',
      'Sym\tVal\n$\\theta$\t1',
      'def f(n):\n    return n',
    ].join('\n\n');
    expect(dispatchCopy(textEl).data.get('text/plain')).toBe(expected);
  });

  it('handles footnotes reordering math elements without misaligning body formulas', async () => {
    const markdown = [
      '[^1]: Footnote math $a_1$.',
      '',
      'Body math $b_2$.[^1]',
    ].join('\n');
    const html = [
      `<p>Body math ${inlineMathHTML('<mi>b</mi><mn>2</mn>')}.<sup>1</sup></p>`,
      `<section class="footnotes"><ol><li>Footnote math ${inlineMathHTML('<mi>a</mi><mn>1</mn>')}.</li></ol></section>`,
    ].join('\n');
    const textEl = await renderAssistantMessage(markdown, html);

    const range = document.createRange();
    range.selectNodeContents(textEl);
    selectRange(document, range);

    expect(dispatchCopy(textEl).data.get('text/plain')).toBe('Body math $b_2$.1\n\nFootnote math $a_1$.');
  });

  it('annotates streaming blocks across frozen and finalized renders', async () => {
    vi.mocked(MarkdownRenderer.render)
      .mockImplementationOnce(async (_app, _md, el) => {
        el.innerHTML = `<p>First ${inlineMathHTML('<mi>x</mi>')}.</p>`;
      })
      .mockImplementationOnce(async (_app, _md, el) => {
        el.innerHTML = `<p>Second ${inlineMathHTML('<mi>y</mi>')}.</p>`;
      });

    const msgEl = messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const textEl = msgEl.createDiv({ cls: 'claudian-message-content' }).createDiv({ cls: 'claudian-text-block' });
    await renderer.renderStreamingContent(textEl, 'First $x$.\n\nSecond $y$.', { deferMath: false });
    await renderer.finishStreamingContent(textEl, 'First $x$.\n\nSecond $y$.');

    const range = document.createRange();
    range.selectNodeContents(textEl);
    selectRange(document, range);

    expect(dispatchCopy(textEl).data.get('text/plain')).toBe('First $x$.\n\nSecond $y$.');
  });

  it('falls back to embedded MathML TeX annotations when present', async () => {
    const msgEl = messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const textEl = msgEl.createDiv({ cls: 'claudian-message-content' }).createDiv({ cls: 'claudian-text-block' });
    textEl.innerHTML = '<p>Energy <span class="math math-inline"><mjx-container><mjx-assistive-mml><math><semantics><mi>E</mi>'
      + '<annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></mjx-assistive-mml></mjx-container></span>.</p>';

    const range = document.createRange();
    range.selectNodeContents(textEl);
    selectRange(document, range);

    expect(dispatchCopy(textEl).data.get('text/plain')).toBe('Energy $E = mc^2$.');
  });

  it('works in a pop-out window and cleans up copy listeners on dispose', async () => {
    const textEl = await renderAssistantMessage(
      String.raw`Popout $x^2$.`,
      `<p>Popout ${inlineMathHTML('<mi>x</mi><mn>2</mn>')}.</p>`,
    );
    const popout = createPopoutDocument();
    popout.body.append(wrapperEl);

    const range = popout.createRange();
    range.selectNodeContents(textEl);
    selectRange(popout, range);

    expect(dispatchCopy(textEl).data.get('text/plain')).toBe('Popout $x^2$.');

    renderer.dispose();
    expect(dispatchCopy(textEl).event.defaultPrevented).toBe(false);
  });

  it('supports math copy on lent content surfaces and removes its handler on dispose', async () => {
    const surfaceRoot = document.body.createDiv();
    const surface = renderer.createContentSurface(surfaceRoot);
    const target = surfaceRoot.createDiv();
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _md, el) => {
      el.innerHTML = `<p>Agent ${inlineMathHTML('<mi>λ</mi>')}.</p>`;
    });
    surface.renderMarkdown(target, String.raw`Agent $\lambda$.`);
    await Promise.resolve();
    await Promise.resolve();

    const range = document.createRange();
    range.selectNodeContents(target);
    selectRange(document, range);
    expect(dispatchCopy(target).data.get('text/plain')).toBe(String.raw`Agent $\lambda$.`);

    surface.dispose();
    expect(dispatchCopy(target).event.defaultPrevented).toBe(false);
  });
});
