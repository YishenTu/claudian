/**
 * @vitest-environment jsdom
 */
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { HIGHLIGHT_COLOR, installBrowserHighlights } from '@test/helpers/BrowserHighlights';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { fireEvent } from '@testing-library/dom';

import { showRangeHighlight, showSelectionHighlight } from '@/shared/components/SelectionHighlight';

const CHAR = 10;
const LINE = 24;
const TEXT = { top: 3, height: 18 };

/**
 * Lays out each `.cm-line` or `<p>` as 24px rows of 10px characters, wrapped after `columns`. Text boxes
 * are 18px tall, as a font's box is shorter than its line. The window shows `viewHeight` pixels of the
 * document, and scrolling an element moves the blocks inside it.
 */
function installLayout(columns = 100, viewHeight = 1000): void {
  const blocks = () => Array.from(document.querySelectorAll<HTMLElement>('.cm-line, p'));
  const rowsOf = (block: Element) => Math.max(1, Math.ceil((block.textContent?.length ?? 0) / columns));
  const topOf = (block: Element) => {
    const before = blocks().slice(0, blocks().indexOf(block as HTMLElement));
    const scrolled = block.closest<HTMLElement>('.scroller')?.scrollTop ?? 0;
    return before.reduce((rows, other) => rows + rowsOf(other), 0) * LINE - scrolled;
  };
  const rects = (block: Element, from: number, to: number): DOMRectList => {
    const boxes: DOMRect[] = [];
    for (let row = Math.floor(from / columns); row === 0 || row * columns < to; row++) {
      const first = row * columns;
      const start = Math.max(from, first) - first;
      const end = Math.min(to, first + columns) - first;
      boxes.push(new DOMRect(start * CHAR, topOf(block) + row * LINE + TEXT.top, (end - start) * CHAR, TEXT.height));
    }
    return boxes as unknown as DOMRectList;
  };
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
    const block = this.startContainer.parentElement!.closest('.cm-line, p')!;
    const prefix = document.createRange();
    prefix.setStart(block, 0);
    prefix.setEnd(this.startContainer, this.startOffset);
    const from = prefix.toString().length;
    return rects(block, from, from + this.toString().length);
  });
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return rects(this.closest('.cm-line, p')!, 0, 0);
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('claudian-selection-space')) return new DOMRect(0, 0, 5, LINE);
    if (this.classList.contains('claudian-selection-layer')) return new DOMRect(0, -(this.closest('.scroller')?.scrollTop ?? 0));
    if (!this.matches('.cm-line, p')) return new DOMRect(0, 0, 1000, viewHeight);
    return new DOMRect(0, topOf(this), 1000, rowsOf(this) * LINE);
  });
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
  vi.stubGlobal('innerHeight', viewHeight);
}

/** Painted boxes as [left, top, right, bottom], top to bottom. */
function gaps(): number[][] {
  return Array.from(document.querySelectorAll<HTMLElement>('.claudian-selection-gap'), ({ style }) => {
    const [left, top, width, height] = [style.left, style.top, style.width, style.height].map(parseFloat);
    expect(style.backgroundColor).toBe(HIGHLIGHT_COLOR);
    return [left, top, left + width, top + height];
  }).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

describe('SelectionHighlight', () => {
  let highlights: ReturnType<typeof installBrowserHighlights>;
  let editorView: EditorView | null = null;
  const tinted = () => highlights.get('claudian-selection')?.ranges.map(String) ?? [];

  function createEditorView(doc = 'hello world'): EditorView {
    const parent = document.body.appendChild(document.createElement('div'));
    return editorView = new EditorView({ state: EditorState.create({ doc }), parent });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    highlights = installBrowserHighlights();
    const style = document.head.appendChild(document.createElement('style'));
    // jsdom reports no initial value for overflow.
    style.textContent = `* { overflow: visible; } .cm-line, p { display: block; line-height: ${LINE}px; padding: 0; margin: 0; border: 0 solid; }`;
  });

  afterEach(() => {
    editorView?.destroy();
    editorView = null;
    document.getSelection()!.removeAllRanges();
    document.head.replaceChildren();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('dispatches once per highlight change, including initial installation', () => {
    const view = createEditorView();
    const dispatch = vi.spyOn(view, 'dispatch');

    showSelectionHighlight(view, 0, 5);
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['hello']);
    expect.soft(dispatch).toHaveBeenCalledTimes(1);

    dispatch.mockClear();
    showSelectionHighlight(view, 0, 5);
    expect.soft(dispatch).not.toHaveBeenCalled();

    showSelectionHighlight(view, 6, 11);
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['world']);

    view.dispatch({ changes: { from: 0, insert: '!' } });
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['world']);
    dispatch.mockClear();
    const hide = showSelectionHighlight(view, 7, 12);
    expect(dispatch).not.toHaveBeenCalled();

    hide();
    expect(tinted()).toEqual([]);
    dispatch.mockClear();
    hide();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('fills whole rows and a space at each selected line break, and nothing past the end', () => {
    const view = createEditorView('one\n\ntwo\nthree');
    installLayout();

    // From after "o" to the start of "three", so every break before it is selected.
    showSelectionHighlight(view, 1, 9);
    vi.advanceTimersToNextFrame();
    expect(gaps()).toEqual([
      [10, 0, 35, 3], [30, 3, 35, 21], [10, 21, 35, 24],
      [0, 24, 5, 27], [0, 27, 5, 45], [0, 45, 5, 48],
      [0, 48, 35, 51], [30, 51, 35, 69], [0, 69, 35, 72],
    ]);
    expect(view.contentDOM.textContent).toBe('onetwothree');

    const hide = showSelectionHighlight(view, 1, 3);
    vi.advanceTimersToNextFrame();
    expect(gaps()).toEqual([[10, 0, 30, 3], [10, 21, 30, 24]]);

    hide();
    expect(gaps()).toEqual([]);
  });

  it('continues wrapped rows with a space until the row the selection ends on', () => {
    const view = createEditorView('abcdefgh');
    installLayout(5);

    showSelectionHighlight(view, 2, 7);
    vi.advanceTimersToNextFrame();
    expect(gaps()).toEqual([
      [20, 0, 55, 3], [50, 3, 55, 21], [20, 21, 55, 24],
      [0, 24, 20, 27], [0, 45, 20, 48],
    ]);
  });

  it('fills tabs itself only while no native selection makes the browser paint them', () => {
    const view = createEditorView('\tab');
    installLayout();
    const tab = [0, 3, 10, 21];

    showSelectionHighlight(view, 0, 3);
    vi.advanceTimersToNextFrame();
    expect(gaps()).toContainEqual(tab);

    document.getSelection()!.selectAllChildren(view.contentDOM);
    document.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersToNextFrame();
    expect(gaps()).toHaveLength(2);
    expect(gaps()).not.toContainEqual(tab);
  });

  it('hides the native selection only while it covers the same text', () => {
    const view = createEditorView();
    const nativeHidden = () => view.contentDOM.classList.contains('claudian-selection-native-hidden');
    view.dispatch({ selection: { anchor: 5, head: 0 } });

    const hide = showSelectionHighlight(view, 0, 5);
    expect(nativeHidden()).toBe(true);
    view.dispatch({ selection: { anchor: 6, head: 11 } });
    expect(nativeHidden()).toBe(false);
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    hide();
    expect(nativeHidden()).toBe(false);
  });

  it('lets only the latest owner of an editor highlight remove it', () => {
    const view = createEditorView();
    const hideFirst = showSelectionHighlight(view, 0, 5);
    const hideSecond = showSelectionHighlight(view, 0, 5);
    vi.advanceTimersToNextFrame();

    hideFirst();
    expect(tinted()).toEqual(['hello']);
    hideSecond();
    expect(tinted()).toEqual([]);
  });

  it('drops the old range when the editor state is replaced and highlights the new one', () => {
    const view = createEditorView();
    showSelectionHighlight(view, 0, 5);
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['hello']);

    // Obsidian reuses one EditorView per leaf and swaps in a fresh state when
    // another note is opened, which drops previously appended configuration.
    view.setState(EditorState.create({ doc: 'second note' }));
    expect(tinted()).toEqual([]);

    showSelectionHighlight(view, 0, 6);
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['second']);
  });

  function createScroller(lines: number) {
    const host = document.body.appendChild(document.createElement('div'));
    host.className = 'scroller';
    for (let line = 0; line < lines; line++) host.appendChild(document.createElement('p')).textContent = `line ${line}`;
    const range = document.createRange();
    range.selectNodeContents(host);
    return { host, range };
  }

  it('paints only the rows near the visible part of a long selection, and follows scrolling', () => {
    const { host, range } = createScroller(500);
    installLayout(100, 5 * LINE);
    const rowTops = () => [...new Set(gaps().map(([, top]) => Math.floor(top / LINE)))].sort((a, b) => a - b);

    const hide = showRangeHighlight([range], host);
    expect(rowTops()).toEqual(expect.arrayContaining([0, 1, 2, 3, 4]));
    expect(rowTops().length).toBeLessThan(20);

    host.scrollTop = 300 * LINE;
    fireEvent.scroll(host);
    vi.advanceTimersToNextFrame();
    expect(rowTops()).toEqual(expect.arrayContaining([300, 301, 302, 303, 304]));
    expect(rowTops().length).toBeLessThan(20);
    hide();
  });

  it('adds nothing around text without line height, as in formulas', () => {
    installLayout();
    const { host, range } = createScroller(1);
    host.querySelector('p')!.style.lineHeight = '0';
    host.querySelector('p')!.getBoundingClientRect = () => new DOMRect(0, 12, 1000, 0);

    showRangeHighlight([range], host);
    vi.advanceTimersToNextFrame();
    expect(tinted()).toEqual(['line 0']);
    expect(gaps()).toEqual([]);
  });

  it('cuts padding to layout units, so a row close to half a pixel rounds as the browser rounds it', () => {
    installLayout();
    vi.stubGlobal('devicePixelRatio', 2);
    const { host, range } = createScroller(1);
    const block = host.querySelector('p')!;
    block.style.paddingTop = '1.2px';
    // Measured in Obsidian: layout puts the row at 240.484 device pixels, but adding 1.2px gives 240.494.
    block.getBoundingClientRect = () => new DOMRect(0, 119.046875, 1000, 25.1953125);
    vi.spyOn(Range.prototype, 'getClientRects')
      .mockReturnValue([new DOMRect(0, 122.7421875, 60, 19)] as unknown as DOMRectList);

    showRangeHighlight([range], host);
    vi.advanceTimersToNextFrame();
    expect(gaps()).toEqual([[0, 120, 60, 122.5], [0, 141.5, 60, 144]]);
  });

  it('does not measure again while the user types elsewhere', () => {
    const { host, range } = createScroller(3);
    const input = document.body.appendChild(document.createElement('div'));
    input.textContent = 'typing';
    installLayout();
    const hide = showRangeHighlight([range], host);
    const measure = vi.mocked(Range.prototype.getClientRects);
    expect(measure).toHaveBeenCalled();
    measure.mockClear();

    document.getSelection()!.collapse(input.firstChild, 3);
    document.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersToNextFrame();
    expect(measure).not.toHaveBeenCalled();
    hide();
  });

  it('stops painting once its text is gone from the window', () => {
    const { host, range } = createScroller(3);
    installLayout();
    showRangeHighlight([range], host);
    expect(highlights.size).toBe(1);

    host.remove();
    // The browser reports a removed element as resized to nothing.
    triggerResize(host, {} as Omit<ResizeObserverEntry, 'target'>);
    vi.advanceTimersToNextFrame();
    expect(highlights.size).toBe(0);
  });

  it('repaints rendered text when it changes, and leaves the highlights of other hosts alone', async () => {
    const [first, second] = ['alpha', 'beta'].map((text) => {
      const host = document.body.appendChild(document.createElement('div'));
      const paragraph = host.appendChild(document.createElement('p'));
      paragraph.textContent = text;
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      return { host, paragraph, range };
    });
    installLayout();

    const hideFirst = showRangeHighlight([first.range], first.host);
    const hideSecond = showRangeHighlight([second.range], second.host);
    expect(tinted()).toEqual(['alpha', 'beta']);
    expect(gaps()).toEqual([[0, 0, 50, 3], [0, 21, 50, 24], [0, 24, 40, 27], [0, 45, 40, 48]]);

    (second.paragraph.firstChild as Text).appendData('!!');
    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    expect(gaps().slice(2)).toEqual([[0, 24, 60, 27], [0, 45, 60, 48]]);

    hideFirst();
    expect(tinted()).toEqual(['beta!!']);
    hideSecond();
    expect(highlights.size).toBe(0);
    expect(gaps()).toEqual([]);
  });
});
