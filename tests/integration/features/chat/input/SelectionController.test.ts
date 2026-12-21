// @vitest-environment jsdom
import { type EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { installBrowserHighlights } from '@test/helpers/BrowserHighlights';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { createObsidianEditor } from '@test/helpers/ObsidianEditor';
import { fireEvent, within } from '@testing-library/dom';
import { App, MarkdownView, TFile, WorkspaceLeaf } from 'obsidian';

import { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { ComposerSelections } from '@/features/chat/input/ComposerSelections';
import { SelectionController } from '@/features/chat/input/SelectionController';
import * as highlighting from '@/shared/components/SelectionHighlight';

/** The selection runs under the tab's shared poll cadence; the other sources stay idle. */
let polling: ComposerSelections | null = null;
function startPolling(source: SelectionController): ComposerSelections {
  const idle = { clear: vi.fn(), getContext: () => null, poll: vi.fn(), start: vi.fn(), stop: vi.fn() };
  polling = new ComposerSelections({ editor: source, browser: idle, canvas: idle });
  polling.start();
  return polling;
}
function stopPolling(): void {
  polling?.stop();
  polling = null;
}

describe('SelectionController', () => {
  let controller: SelectionController;
  let app: App;
  let contextTray: ComposerContextTray;
  let trayEl: HTMLElement;
  let inputEl: HTMLTextAreaElement;
  let focusScopeEl: HTMLElement;
  let editor: ReturnType<typeof createObsidianEditor>;
  let editorView: EditorView;
  let highlights: ReturnType<typeof installBrowserHighlights>;

  beforeEach(() => {
    vi.useFakeTimers();
    highlights = installBrowserHighlights();
    vi.spyOn(highlighting, 'showSelectionHighlight');
    trayEl = document.body.createDiv();
    contextTray = new ComposerContextTray(trayEl);
    vi.spyOn(contextTray, 'setItems');
    vi.spyOn(contextTray, 'clearItems');
    focusScopeEl = document.body.createDiv();
    inputEl = focusScopeEl.createEl('textarea', { attr: { 'aria-label': 'Message' } });
    editorView = new EditorView({
      parent: document.body.createDiv(),
      state: EditorState.create({ doc: 'selected text', selection: { anchor: 0, head: 13 } }),
    });
    editor = createObsidianEditor(editorView);
    const view = Object.assign(new MarkdownView(new WorkspaceLeaf()), {
      editor, file: Object.assign(new TFile(), { path: 'notes/test.md' }),
    });
    app = new App();
    app.workspace.getActiveViewOfType = vi.fn().mockReturnValue(view);
    controller = new SelectionController(app, contextTray, inputEl, focusScopeEl);
  });

  afterEach(() => {
    stopPolling();
    controller.stop();
    contextTray.destroy();
    editorView.destroy();
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('captures selection and updates indicator', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).not.toBeNull();
    expect(controller.getContext()).toEqual({
      notePath: 'notes/test.md',
      mode: 'selection',
      selectedText: 'selected text',
      lineCount: 1,
      startLine: 1,
    });
    expect(contextTray.setItems).toHaveBeenLastCalledWith('editor-selection', [
      expect.objectContaining({ label: 'test', detail: '1' }),
    ]);
    expect(within(trayEl).getByRole('button', { name: 'Remove test 1, 1 line' })).toBeDefined();

    controller.showHighlight();
    vi.advanceTimersToNextFrame();
    expect(highlights.get('claudian-selection')!.ranges.map(String)).toEqual(['selected text']);
    expect(highlighting.showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 13);
  });

  it('previews the selected text on hover and returns to it in its note on click', async () => {
    const view = app.workspace.getActiveViewOfType(MarkdownView)!;
    document.body.append(view.containerEl);
    view.containerEl.append(editorView.dom);
    const leaf = Object.assign(new WorkspaceLeaf(), { view });
    app.workspace.iterateAllLeaves = callback => { callback(leaf); };
    startPolling(controller);
    vi.advanceTimersByTime(250);
    const chip = within(trayEl).getByRole('button', { name: 'test 1, 1 line' });

    fireEvent.mouseEnter(chip);
    fireEvent.mouseMove(chip);
    vi.advanceTimersByTime(1000);
    const preview = within(document.body).getByRole('tooltip');
    expect(Array.from(preview.querySelectorAll('span'), part => part.textContent)).toEqual(['notes/test.md', '1', 'Click to open']);
    expect(preview.textContent).toContain('selected text');
    expect(chip.getAttribute('aria-describedby')).toBe(preview.id);

    const scrollTo = vi.spyOn(EditorView, 'scrollIntoView');
    // The agent can edit the note above the selection while the user is in the composer.
    inputEl.focus();
    editorView.dispatch({ changes: { from: 0, insert: 'New heading\n' } });
    fireEvent.click(chip);
    await vi.waitFor(() => expect(app.workspace.setActiveLeaf).toHaveBeenCalledWith(leaf, { focus: true }));
    expect(app.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
    const { from, to } = scrollTo.mock.calls[0][0] as EditorSelection['main'];
    expect(editorView.state.sliceDoc(from, to)).toBe('selected text');
    expect(editorView.hasFocus).toBe(true);
    expect(within(document.body).queryByRole('tooltip')).toBeNull();
    expect(controller.getContext()).toMatchObject({ selectedText: 'selected text' });
  });

  it.each(['closed', 'reused for another note', 'renamed'] as const)('opens only an existing note when the editor that held the selection was %s', async change => {
    const view = app.workspace.getActiveViewOfType(MarkdownView)!;
    document.body.append(view.containerEl);
    view.containerEl.append(editorView.dom);
    app.workspace.iterateAllLeaves = callback => { callback(Object.assign(new WorkspaceLeaf(), { view })); };
    const note = Object.assign(new TFile(), { path: 'notes/test.md', basename: 'test' });
    vi.spyOn(app.vault, 'getAbstractFileByPath').mockImplementation(path => change !== 'renamed' && path === note.path ? note : null);
    startPolling(controller);
    vi.advanceTimersByTime(250);
    if (change === 'closed') editorView.dom.remove();
    else view.file = Object.assign(new TFile(), { path: 'notes/other.md' });
    fireEvent.click(within(trayEl).getByRole('button', { name: 'test 1, 1 line' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.workspace.setActiveLeaf).not.toHaveBeenCalled();
    // Opening a path that no longer exists would create an empty note.
    expect(vi.mocked(app.workspace.openLinkText).mock.calls).toEqual(change === 'renamed' ? [] : [['notes/test.md', '', 'tab']]);
  });

  it('rereads the editor selection only after its document or selection changes', () => {
    const getSelection = vi.spyOn(editor, 'getSelection');
    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(getSelection).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(250 * 8);
    expect(getSelection).toHaveBeenCalledTimes(1);

    editorView.dispatch({ changes: { from: 0, to: 13, insert: 'changed\ntext' }, selection: { anchor: 0, head: 12 } });
    editorView.dispatch({ changes: { from: 12, insert: '!' }, selection: { anchor: 0, head: 13 } });
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).toEqual(expect.objectContaining({ selectedText: 'changed\ntext!', lineCount: 2 }));
    expect(contextTray.setItems).toHaveBeenLastCalledWith('editor-selection', [
      expect.objectContaining({ label: 'test', detail: '1–2' }),
    ]);

    editorView.dispatch({ selection: { anchor: 13, head: 0 } });
    vi.advanceTimersByTime(250 * 4);
    expect(getSelection).toHaveBeenCalledTimes(3);
    expect(controller.getContext()).toEqual(expect.objectContaining({ selectedText: 'changed\ntext!' }));

    // An edit that keeps the same selection object still rereads the text.
    const kept = editorView.state.selection;
    editorView.dispatch({ changes: { from: 0, to: 7, insert: 'CHANGED' }, selection: kept });
    expect(editorView.state.selection).toBe(kept);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).toEqual(expect.objectContaining({ selectedText: 'CHANGED\ntext!' }));

    const file = (app.workspace.getActiveViewOfType(MarkdownView) as MarkdownView).file as TFile;
    file.path = 'notes/renamed.md';
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).toEqual(expect.objectContaining({ notePath: 'notes/renamed.md' }));

    // A backwards selection ending at the next line's start includes the newline.
    editorView.dispatch({ changes: { from: 0, insert: 'title\n' }, selection: { anchor: 14, head: 6 } });
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).toMatchObject({ selectedText: 'CHANGED\n', startLine: 2, lineCount: 2 });
  });

  it('clears a deselected range and skips text reads while the cursor is idle', () => {
    const getSelection = vi.spyOn(editor, 'getSelection');
    startPolling(controller);
    vi.advanceTimersByTime(250);

    expect(controller.getContext()?.selectedText).toBe('selected text');
    controller.showHighlight();
    vi.advanceTimersToNextFrame();
    expect(highlights.has('claudian-selection')).toBe(true);
    getSelection.mockClear();
    editorView.dispatch({ selection: { anchor: 0 } });
    (document.activeElement as HTMLElement)?.blur();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).toBeNull();
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
    expect(highlights.has('claudian-selection')).toBe(false);
    vi.advanceTimersByTime(250 * 8);
    expect(getSelection).not.toHaveBeenCalled();
  });

  it('clears a sticky selection from the tray remove action', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);

    fireEvent.click(within(trayEl).getByRole('button', { name: 'Remove test 1, 1 line' }));

    expect(controller.getContext()).toBeNull();
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when focus moves into the chat sidebar', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    const sidebarButton = document.createElement('button');
    focusScopeEl.append(sidebarButton);
    sidebarButton.focus();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).not.toBeNull();
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when the owning chat view is active in a detached window', () => {
    const owningLeaf = new WorkspaceLeaf();
    app.workspace.getMostRecentLeaf = vi.fn().mockReturnValue(owningLeaf);
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      focusScopeEl,
      undefined,
      owningLeaf,
    );
    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    (document.activeElement as HTMLElement)?.blur();
    vi.advanceTimersByTime(250);

    expect(app.workspace.getMostRecentLeaf).toHaveBeenCalled();
    expect(controller.getContext()).not.toBeNull();
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('clears selection when a different chat leaf is active', () => {
    const owningLeaf = new WorkspaceLeaf();
    app.workspace.getMostRecentLeaf = vi.fn().mockReturnValue({});
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      focusScopeEl,
      undefined,
      owningLeaf,
    );
    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    (document.activeElement as HTMLElement)?.blur();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).toBeNull();
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when a relocated composer outside tab content has focus', () => {
    const contentScopeEl = document.body.createDiv();
    const composerScopeEl = document.body.createDiv();
    composerScopeEl.append(inputEl);
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      [contentScopeEl, composerScopeEl],
    );

    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    inputEl.focus();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).not.toBeNull();
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when shared footer controls have focus', () => {
    const contentScopeEl = document.body.createDiv();
    const composerScopeEl = document.body.createDiv();
    const footerScopeEl = document.body.createDiv();
    const historyButton = document.createElement('button');
    footerScopeEl.append(historyButton);
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      [contentScopeEl, composerScopeEl, footerScopeEl],
    );

    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    historyButton.focus();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).not.toBeNull();
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('shows selection highlight when focus enters shared footer controls', () => {
    const footerScopeEl = document.body.createDiv();
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      [focusScopeEl, footerScopeEl],
    );
    startPolling(controller);
    vi.advanceTimersByTime(250);
    vi.mocked(highlighting.showSelectionHighlight).mockClear();

    fireEvent.focusIn(footerScopeEl, { relatedTarget: null });

    expect(highlighting.showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 13);
  });

  it('does not re-show selection highlight when focus moves inside chat focus scopes', () => {
    const footerScopeEl = document.body.createDiv();
    const footerButton = document.createElement('button');
    footerScopeEl.append(footerButton);
    controller = new SelectionController(
      app,
      contextTray,
      inputEl,
      [focusScopeEl, footerScopeEl],
    );
    startPolling(controller);
    vi.advanceTimersByTime(250);
    vi.mocked(highlighting.showSelectionHighlight).mockClear();

    fireEvent.focusIn(focusScopeEl, { relatedTarget: footerButton });

    expect(highlighting.showSelectionHighlight).not.toHaveBeenCalled();
  });

  it('shows fake highlight when focus moves to another sidebar control in edit mode', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);

    const sidebarButton = document.createElement('button');
    focusScopeEl.append(sidebarButton);
    sidebarButton.focus();

    controller.showHighlight();

    vi.advanceTimersToNextFrame();
    expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['selected text']);
  });

  it('drops the highlight of the previous range when the user selects other text in the note', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);
    controller.showHighlight();
    vi.advanceTimersToNextFrame();
    expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['selected text']);

    editorView.focus();
    editorView.dispatch({ selection: { anchor: 0, head: 8 } });
    vi.advanceTimersByTime(250);
    expect(controller.getContext()?.selectedText).toBe('selected');
    expect(highlights.has('claudian-selection')).toBe(false);
  });

  it('clears selection when focus leaves markdown and the chat sidebar is not focused', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);
    expect(controller.getContext()).not.toBeNull();
    controller.showHighlight();
    vi.advanceTimersToNextFrame();
    expect(highlights.has('claudian-selection')).toBe(true);

    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    (document.activeElement as HTMLElement)?.blur();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).toBeNull();
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
    expect(highlights.has('claudian-selection')).toBe(false);
  });

  it('preserves selection when input focus arrives after a slow editor blur handoff', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);

    fireEvent.pointerDown(inputEl);
    editorView.dispatch({ selection: { anchor: 0 } });
    (document.activeElement as HTMLElement)?.blur();

    // Simulate delayed focus handoff under UI load.
    vi.advanceTimersByTime(1250);
    expect(controller.getContext()).not.toBeNull();

    inputEl.focus();
    vi.advanceTimersByTime(250);

    expect(controller.getContext()).not.toBeNull();
    expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['selected text']);
  });

  it('keeps the highlight of the focused chat when another chat releases the same selection', () => {
    const otherSidebar = document.body.createDiv();
    const otherInput = otherSidebar.createEl('textarea', { attr: { 'aria-label': 'Other message' } });
    const otherTray = new ComposerContextTray(otherSidebar.createDiv());
    const other = new SelectionController(app, otherTray, otherInput, otherSidebar);
    onTestFinished(() => { other.stop(); otherTray.destroy(); });
    controller.start();
    other.start();
    controller.poll();
    other.poll();
    expect(other.getContext()?.selectedText).toBe('selected text');

    inputEl.focus();
    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    controller.poll();
    other.poll();
    vi.advanceTimersToNextFrame();
    expect(other.getContext()).toBeNull();
    expect(controller.getContext()?.selectedText).toBe('selected text');
    expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['selected text']);
  });

  it('clears selection after handoff grace expires when input never receives focus', () => {
    startPolling(controller);
    vi.advanceTimersByTime(250);
    controller.showHighlight();
    vi.advanceTimersToNextFrame();
    expect(highlights.has('claudian-selection')).toBe(true);

    fireEvent.pointerDown(inputEl);
    editorView.dispatch({ selection: { anchor: 0 } });
    (document.activeElement as HTMLElement)?.blur();

    vi.advanceTimersByTime(1250);
    expect(controller.getContext()).not.toBeNull();

    vi.advanceTimersByTime(750);
    expect(controller.getContext()).toBeNull();
    expect(highlights.has('claudian-selection')).toBe(false);
  });

});

// Preview selections use real browser ranges; the browser highlight registry has no jsdom implementation.
describe('SelectionController preview ranges', () => {
  let app: App;
  let view: MarkdownView;
  let controller: SelectionController;
  let tray: ComposerContextTray;
  let trayEl: HTMLElement;
  let sidebar: HTMLElement;
  let input: HTMLTextAreaElement;
  let source: Text;
  let highlights: Map<string, { ranges: Range[] }>;

  function select(text: Text, from = 0, to = text.length) {
    document.getSelection()!.setBaseAndExtent(text, from, text, to);
    controller.poll();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    highlights = installBrowserHighlights();
    app = new App();
    view = new MarkdownView(new WorkspaceLeaf());
    view.file = Object.assign(new TFile(), { path: 'notes/reading.md' });
    vi.spyOn(view, 'getMode').mockReturnValue('preview');
    document.body.append(view.containerEl);
    source = view.containerEl.appendChild(document.createTextNode('  reading selection\nsecond line  '));
    app.workspace.getActiveViewOfType = vi.fn().mockReturnValue(view);
    sidebar = document.body.createDiv();
    trayEl = sidebar.createDiv();
    input = sidebar.createEl('textarea', { attr: { 'aria-label': 'Message' } });
    tray = new ComposerContextTray(trayEl);
    controller = new SelectionController(app, tray, input, sidebar);
    controller.start();
  });

  afterEach(() => {
    controller.stop();
    tray.destroy();
    document.getSelection()!.removeAllRanges();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('preserves raw preview text and omits source line metadata', () => {
    select(source);
    expect(controller.getContext()).toEqual({
      notePath: 'notes/reading.md', mode: 'selection',
      selectedText: '  reading selection\nsecond line  ', lineCount: 2,
    });
    expect(within(trayEl).getByRole('button', { name: 'Remove reading, 2 lines' })).toBeDefined();
  });

  it('returns to a preview selection and centres its text inside a long element', async () => {
    const leaf = Object.assign(new WorkspaceLeaf(), { view });
    app.workspace.iterateAllLeaves = callback => { callback(leaf); };
    Object.assign(view.containerEl.style, { overflowX: 'auto', overflowY: 'auto' });
    vi.spyOn(view.containerEl, 'scrollWidth', 'get').mockReturnValue(3000);
    vi.spyOn(view.containerEl, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(view.containerEl, 'scrollHeight', 'get').mockReturnValue(4000);
    vi.spyOn(view.containerEl, 'clientHeight', 'get').mockReturnValue(200);
    vi.spyOn(view.containerEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(2100, 1790, 80, 20)] as unknown as DOMRectList);
    select(source, 2, 9);
    document.getSelection()!.removeAllRanges();
    input.focus();
    fireEvent.click(within(trayEl).getByRole('button', { name: 'reading, 1 line' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.workspace.setActiveLeaf).toHaveBeenCalledWith(leaf, { focus: true });
    expect(document.getSelection()!.toString()).toBe('reading');
    // The text's vertical middle (1800) and its start (2100) land on the pane's middle (200 down, 150 across).
    expect(view.containerEl.scrollTop).toBe(1600);
    expect(view.containerEl.scrollLeft).toBe(1950);
  });

  it('highlights the captured range, whatever the native selection becomes', () => {
    select(source, 2, 19);
    controller.showHighlight();
    document.getSelection()!.setBaseAndExtent(source, 20, source, 31);
    controller.showHighlight();
    expect(highlights.get('claudian-selection')!.ranges[0].toString()).toBe('reading selection');

    const registered = highlights.get('claudian-selection');
    input.focus();
    expect(highlights.get('claudian-selection')).toBe(registered);
  });

  it.each(['input', 'sidebar'])('preserves the preview selection and highlight while %s has focus', target => {
    select(source, 2, 19);
    document.getSelection()!.removeAllRanges();
    const button = sidebar.createEl('button', { text: 'History' });
    (target === 'input' ? input : button).focus();
    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    controller.poll();
    expect(controller.getContext()?.selectedText).toBe('reading selection');
    expect(highlights.get('claudian-selection')!.ranges[0].toString()).toBe('reading selection');
  });

  it('keeps the preview selection while a composer moved into the note\'s pop-out window has focus', () => {
    // Zen moves only the composer next to a pop-out note; the tab content stays in the main window.
    const composer = document.body.createDiv();
    const composerInput = composer.createEl('textarea', { attr: { 'aria-label': 'Message' } });
    controller.stop();
    controller = new SelectionController(app, tray, composerInput, [sidebar, composer]);
    controller.start();
    const popout = createPopoutDocument();
    const popoutHighlights = installBrowserHighlights(popout.defaultView!);
    popout.body.append(view.containerEl, composer);
    popout.getSelection()!.setBaseAndExtent(source, 2, source, 19);
    controller.poll();
    expect(controller.getContext()?.selectedText).toBe('reading selection');

    fireEvent.pointerDown(composerInput);
    popout.getSelection()!.removeAllRanges();
    composerInput.focus();
    expect(popout.activeElement).toBe(composerInput);
    vi.advanceTimersByTime(2000);
    controller.poll();

    expect(controller.getContext()?.selectedText).toBe('reading selection');
    // While typing, the stand-in highlight paints in the note's own window.
    expect(popoutHighlights.get('claudian-selection')?.ranges[0].toString()).toBe('reading selection');
    expect(highlights.has('claudian-selection')).toBe(false);
  });

  it('clears selection, the tray and the highlight when deselected outside the chat', () => {
    select(source);
    input.focus();
    expect(highlights.has('claudian-selection')).toBe(true);
    input.blur();
    document.getSelection()!.removeAllRanges();
    controller.poll();
    expect(controller.getContext()).toBeNull();
    expect(within(trayEl).queryByRole('button')).toBeNull();
    expect(highlights.has('claudian-selection')).toBe(false);
  });

  it('only clones preview ranges when capturing a new selection', () => {
    const clone = vi.spyOn(Range.prototype, 'cloneRange');
    select(source, 2, 19);
    expect(clone).toHaveBeenCalledTimes(1);
    controller.poll();
    controller.poll();
    expect(clone).toHaveBeenCalledTimes(1);

    select(source, 20, 31);
    expect(clone).toHaveBeenCalledTimes(2);
    expect(controller.getContext()?.selectedText).toBe('second line');
  });

  it('refreshes the saved range when the same text is reselected elsewhere', () => {
    source.textContent = 'repeat repeat';
    select(source, 0, 6);
    select(source, 7, 13);
    input.focus();
    const range = highlights.get('claudian-selection')!.ranges[0];
    expect(range.startContainer).toBe(source);
    expect(range.startOffset).toBe(7);
    expect(range.endOffset).toBe(13);
    expect(range.toString()).toBe('repeat');
  });

  it.each([false, true])('accepts a cross-container selection with its %s endpoint in the preview', reverse => {
    const outside = document.body.appendChild(document.createTextNode('outside'));
    if (reverse) document.getSelection()!.setBaseAndExtent(source, 2, outside, 7);
    else document.getSelection()!.setBaseAndExtent(outside, 0, source, 2);
    controller.poll();
    expect(controller.getContext()).not.toBeNull();
    expect(controller.getContext()?.selectedText).toContain('reading selection');
  });

  it('ignores selections entirely outside the preview', () => {
    const outside = document.body.appendChild(document.createTextNode('outside'));
    select(outside);
    expect(controller.getContext()).toBeNull();
    expect(within(trayEl).queryByRole('button')).toBeNull();
  });

  it('replaces source line metadata when the same text is selected in preview mode', () => {
    const cm = new EditorView({ parent: document.body.createDiv(), state: EditorState.create({
      doc: 'reading selection', selection: { anchor: 0, head: 17 },
    }) });
    try {
      view.editor = createObsidianEditor(cm);
      vi.mocked(view.getMode).mockReturnValue('source');
      controller.poll();
      expect(controller.getContext()?.startLine).toBe(1);
      vi.mocked(view.getMode).mockReturnValue('preview');
      select(source, 2, 19);
      input.focus();
      expect(controller.getContext()).toEqual({
        notePath: 'notes/reading.md', mode: 'selection', selectedText: 'reading selection', lineCount: 1,
      });
      expect(highlights.get('claudian-selection')!.ranges[0].toString()).toBe('reading selection');
      expect(highlights.get('claudian-selection')!.ranges).toHaveLength(1);
    } finally { cm.destroy(); }
  });

  it('drops a removed preview rather than retaining its range and highlight', () => {
    select(source);
    input.focus();
    expect(highlights.has('claudian-selection')).toBe(true);
    view.containerEl.remove();
    input.blur();
    vi.mocked(app.workspace.getActiveViewOfType).mockReturnValue(null);
    controller.poll();
    expect(controller.getContext()).toBeNull();
    expect(highlights.has('claudian-selection')).toBe(false);
  });
});
