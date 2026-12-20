import type { EditorSelection, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { App, WorkspaceLeaf } from 'obsidian';
import { FileView, MarkdownView, TextFileView } from 'obsidian';

import type { EditorSelectionContext } from '@/core/prompt/editorContext';
import type { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { renderSelectionPreview, revealSelectionLeaf, scrollRangeIntoView, selectionSourceName } from '@/features/chat/input/selectionSource';
import { t } from '@/i18n/i18n';
import { hideSelectionHighlight, showSelectionHighlight } from '@/shared/components/SelectionHighlight';
import { getEditorView, getVaultFileByPath } from '@/utils/obsidianCompat';

const INPUT_HANDOFF_GRACE_MS = 1500;
const HIGHLIGHT_KEY = 'claudian-selection';
// Gates the ::highlight() rule while the highlight is registered: an ungated rule makes Chromium
// resolve a highlight style for every element on every restyle, even with no highlight registered.
const HIGHLIGHT_ACTIVE_CLASS = 'claudian-selection-highlight-active';

type CustomHighlightRegistry = {
  delete: (name: string) => boolean;
  set: (name: string, highlight: unknown) => void;
};
type CustomHighlightConstructor = new (...ranges: Range[]) => unknown;
type FocusScopeInput = HTMLElement | HTMLElement[];
/**
 * An edit-mode selection also keeps the immutable CodeMirror document and selection it was read from:
 * while both are unchanged, so is everything derived from them.
 */
type TrackedSelection = {
  notePath: string;
  selectedText: string;
  lineCount: number;
  startLine?: number;
  handoffUntil: number | null;
} & (
  | {
    kind: 'editor';
    from: number;
    to: number;
    editorView: EditorView;
    source: { doc: Text; selection: EditorSelection };
  }
  | { kind: 'preview'; domRanges: Range[]; highlightGate: HTMLElement | null }
);

export class SelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private focusScopeEls: HTMLElement[];
  private onUserSelectionChanged: (() => void) | null;
  private owningLeaf: WorkspaceLeaf | null;
  private storedSelection: TrackedSelection | null = null;
  // The focus listeners span any number of selections while the tab is active.
  private started = false;
  private readonly focusScopePointerDownHandler = () => {
    if (!this.storedSelection) return;
    this.storedSelection.handoffUntil = Date.now() + INPUT_HANDOFF_GRACE_MS;
  };
  private readonly focusScopeFocusInHandler = (event: FocusEvent) => {
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && this.#isNodeWithinFocusScopes(relatedTarget)) return;
    this.showHighlight();
  };

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    focusScopeEl?: FocusScopeInput,
    onUserSelectionChanged?: () => void,
    owningLeaf?: WorkspaceLeaf,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.focusScopeEls = this.#normalizeFocusScopes(focusScopeEl);
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
    this.owningLeaf = owningLeaf ?? null;
  }

  /** Tracks input handoff while polling runs; ComposerSelections owns the polling cadence. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.inputEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.addEventListener('focusin', this.focusScopeFocusInHandler);
    }
  }

  stop(): void {
    this.started = false;
    this.inputEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.removeEventListener('focusin', this.focusScopeFocusInHandler);
    }
    this.clear();
  }

  // ============================================
  // Selection Polling
  // ============================================

  /** One polling tick. */
  poll(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      // Other file views (source viewers, PDFs, plugin views) expose their text through the DOM.
      const fileView = this.app.workspace.getActiveViewOfType(FileView);
      if (fileView) {
        this.#pollDOMSelection(fileView);
        return;
      }
      // Keep the captured selection only while focus is transitioning into
      // the chat UI; any other leaf switch should drop stale prompt context.
      this.#releaseUnlessHandingOff();
      return;
    }

    // Reading/preview mode has no usable CM6 selection — use DOM selection instead
    if (view.getMode() === 'preview') {
      this.#pollDOMSelection(view);
      return;
    }

    const editor = view.editor;
    const editorView = getEditorView(editor);
    if (!editorView) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const notePath = view.file?.path || 'unknown';
    const source = { doc: editorView.state.doc, selection: editorView.state.selection };
    const s = this.storedSelection;
    if (s?.kind === 'editor' && s.editorView === editorView && s.notePath === notePath
      && s.source.doc === source.doc && s.source.selection === source.selection) {
      s.handoffUntil = null;
      return;
    }

    const selectedText = editor.getSelection();

    if (selectedText.trim()) {
      const fromPos = editor.getCursor('from');
      const toPos = editor.getCursor('to');
      const from = editor.posToOffset(fromPos);
      const to = editor.posToOffset(toPos);
      const startLine = fromPos.line + 1; // 1-indexed for display

      const lineCount = selectedText.split(/\r?\n/).length;

      const sameRange = s?.kind === 'editor'
        && s.editorView === editorView
        && s.from === from
        && s.to === to
        && s.notePath === notePath;
      const unchanged = sameRange
        && s.selectedText === selectedText
        && s.lineCount === lineCount
        && s.startLine === startLine;

      if (!unchanged) {
        if (s && !sameRange) {
          this.#clearHighlight();
        }
        this.storedSelection = {
          kind: 'editor', notePath, selectedText, lineCount, startLine, from, to, editorView, source, handoffUntil: null,
        };
        this.updateIndicator();
        this.onUserSelectionChanged?.();
      } else {
        s.source = source;
        s.handoffUntil = null;
      }
    } else {
      this.#releaseUnlessHandingOff();
    }
  }

  #pollDOMSelection(view: FileView): void {
    const containerEl = view.containerEl;
    if (!containerEl) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const selection = this.#getDocumentSelection(containerEl.ownerDocument);
    const selectedText = selection?.toString() ?? '';

    if (selectedText.trim()) {
      const anchorNode = selection?.anchorNode;
      const focusNode = selection?.focusNode;
      if (
        (!anchorNode || !containerEl.contains(anchorNode))
        && (!focusNode || !containerEl.contains(focusNode))
      ) {
        this.#releaseUnlessHandingOff();
        return;
      }

      const notePath = view.file?.path || 'unknown';
      const lineCount = selectedText.split(/\r?\n/).length;
      const domRanges = this.#cloneDOMRanges(selection);

      const stored = this.storedSelection;
      const unchanged = stored?.kind === 'preview'
        && stored.notePath === notePath
        && stored.selectedText === selectedText
        && stored.lineCount === lineCount
        && this.#rangeListsMatch(stored.domRanges, domRanges);

      if (!unchanged) {
        this.#clearHighlight();
        const startLine = this.#findSourceLine(view, selection);
        this.storedSelection = {
          kind: 'preview',
          handoffUntil: null,
          highlightGate: null,
          notePath,
          selectedText,
          lineCount,
          domRanges,
          ...(startLine !== undefined && { startLine }),
        };
        this.updateIndicator();
        this.onUserSelectionChanged?.();
      } else {
        stored.handoffUntil = null;
      }
    } else {
      this.#releaseUnlessHandingOff();
    }
  }

  /** Maps a selection to its 1-indexed source line only where the view renders its source verbatim. */
  #findSourceLine(view: FileView, selection: Selection | null): number | undefined {
    if (!(view instanceof TextFileView) || selection?.rangeCount !== 1) return undefined;

    const source = view.getViewData();
    const range = selection.getRangeAt(0);
    let node: Node | null = range.commonAncestorContainer;
    while (node && view.containerEl.contains(node)) {
      const text = node.textContent ?? '';
      // Ancestors only gain text, so none further up can match.
      if (text.length > source.length) return undefined;
      if (text === source) {
        const prefix = view.containerEl.ownerDocument.createRange();
        prefix.selectNodeContents(node);
        prefix.setEnd(range.startContainer, range.startOffset);
        return source.slice(0, prefix.toString().length).split(/\r?\n/).length;
      }
      node = node.parentNode;
    }
    return undefined;
  }

  /** A pop-out note's ranges only paint through its own window's highlight registry. */
  #highlightApi(doc: Document | null | undefined): {
    highlights: CustomHighlightRegistry | null;
    Highlight: CustomHighlightConstructor | null;
  } {
    const view = doc?.defaultView as unknown as {
      CSS?: { highlights?: CustomHighlightRegistry };
      Highlight?: CustomHighlightConstructor;
    } | null;
    return { highlights: view?.CSS?.highlights ?? null, Highlight: view?.Highlight ?? null };
  }

  #rangesMatch(a: Range, b: Range): boolean {
    return a.startContainer === b.startContainer
      && a.startOffset === b.startOffset
      && a.endContainer === b.endContainer
      && a.endOffset === b.endOffset;
  }

  #rangeListsMatch(left: Range[], right: Range[]): boolean {
    return left.length === right.length
      && left.every((range, index) => this.#rangesMatch(range, right[index]));
  }

  #selectionMatchesRanges(selection: Selection | null, ranges: Range[]): boolean {
    if (!selection || selection.rangeCount !== ranges.length) return false;
    for (let i = 0; i < ranges.length; i++) {
      if (!this.#rangesMatch(selection.getRangeAt(i), ranges[i])) {
        return false;
      }
    }
    return true;
  }

  #cloneDOMRanges(selection: Selection | null): Range[] {
    if (!selection) return [];
    const ranges: Range[] = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
    return ranges;
  }

  #getDocumentSelection(ownerDocument?: Document | null): Selection | null {
    if (ownerDocument && typeof ownerDocument.getSelection === 'function') {
      return ownerDocument.getSelection();
    }

    const fallbackDocument = this.inputEl.ownerDocument;
    if (fallbackDocument && typeof fallbackDocument.getSelection === 'function') {
      return fallbackDocument.getSelection();
    }

    return null;
  }

  #getActiveElement(ownerDocument?: Document | null): Element | null {
    return ownerDocument?.activeElement ?? this.inputEl.ownerDocument?.activeElement ?? null;
  }

  #normalizeFocusScopes(focusScopeEl?: FocusScopeInput): HTMLElement[] {
    const focusScopes = Array.isArray(focusScopeEl)
      ? focusScopeEl
      : [focusScopeEl ?? this.inputEl];
    return Array.from(new Set(focusScopes.filter(Boolean)));
  }

  #isNodeWithinFocusScopes(node: Node): boolean {
    return this.focusScopeEls.some((focusScopeEl) =>
      node === focusScopeEl || focusScopeEl.contains(node)
    );
  }

  #isFocusWithinChatSidebar(): boolean {
    // Zen can move the composer into another window than the tab content, so each scope
    // reads focus from its own document.
    const focused = this.focusScopeEls.some((focusScopeEl) => {
      const activeElement = focusScopeEl.ownerDocument.activeElement;
      return activeElement !== null && this.#isNodeWithinFocusScopes(activeElement);
    });
    if (focused) return true;

    return this.owningLeaf !== null
      && this.app.workspace.getMostRecentLeaf() === this.owningLeaf;
  }

  #isNativeEditorSelectionVisible(sel: Extract<TrackedSelection, { kind: 'editor' }>): boolean {
    const activeElement = this.#getActiveElement(sel.editorView.dom.ownerDocument) as Node | null;
    if (activeElement === null || !sel.editorView.dom.contains(activeElement)) {
      return false;
    }

    const cmSel = sel.editorView.state.selection.main;
    return cmSel.from === sel.from && cmSel.to === sel.to;
  }

  #isNativePreviewSelectionVisible(ranges: Range[]): boolean {
    if (this.#isFocusWithinChatSidebar()) {
      return false;
    }

    return this.#selectionMatchesRanges(this.#getDocumentSelection(ranges[0]?.startContainer.ownerDocument), ranges);
  }

  /** Drops the stored selection the user left, unless focus is moving into the chat input. */
  #releaseUnlessHandingOff(): void {
    if (!this.storedSelection) return;
    if (this.#isFocusWithinChatSidebar()) {
      this.storedSelection.handoffUntil = null;
      return;
    }
    if (this.storedSelection.handoffUntil !== null && Date.now() <= this.storedSelection.handoffUntil) {
      return;
    }

    this.clear();
    this.onUserSelectionChanged?.();
  }

  // ============================================
  // Highlight Management
  // ============================================

  showHighlight(): void {
    const sel = this.storedSelection;
    if (!sel) return;

    // Edit mode: prefer native CM6 unfocused selection (.cm-selectionBackground)
    if (sel.kind === 'editor') {
      if (this.#isNativeEditorSelectionVisible(sel)) {
        // Native is showing — clear any stale mock
        hideSelectionHighlight(sel.editorView);
        return;
      }
      // Native selection not visible (e.g., input has focus) — show mock
      showSelectionHighlight(sel.editorView, sel.from, sel.to);
      return;
    }

    // Preview mode: prefer native DOM selection (::selection)
    if (sel.domRanges.length) {
      if (this.#isNativePreviewSelectionVisible(sel.domRanges)) {
        // Native is showing — clear any stale mock
        this.#deletePreviewHighlight();
        return;
      }
      // Native selection not visible (e.g., input has focus) — show mock
      const validRanges = sel.domRanges.filter(r => r.startContainer.isConnected);
      const doc = validRanges[0]?.startContainer.ownerDocument;
      const { highlights, Highlight } = this.#highlightApi(doc);
      if (validRanges.length && Highlight && highlights) {
        this.#deletePreviewHighlight();
        highlights.set(HIGHLIGHT_KEY, new Highlight(...validRanges));
        sel.highlightGate = doc?.body ?? null;
        sel.highlightGate?.addClass(HIGHLIGHT_ACTIVE_CLASS);
      }
    }
  }

  #deletePreviewHighlight(): void {
    const sel = this.storedSelection;
    if (sel?.kind !== 'preview' || !sel.highlightGate) return;
    // The gate is the body of the document whose registry holds the highlight.
    this.#highlightApi(sel.highlightGate.ownerDocument).highlights?.delete(HIGHLIGHT_KEY);
    sel.highlightGate.removeClass(HIGHLIGHT_ACTIVE_CLASS);
    sel.highlightGate = null;
  }

  #clearHighlight(): void {
    if (this.storedSelection?.kind === 'editor') hideSelectionHighlight(this.storedSelection.editorView);
    else this.#deletePreviewHighlight();
  }

  // ============================================
  // Indicator
  // ============================================

  private updateIndicator(): void {
    if (this.storedSelection) {
      const { lineCount, notePath, selectedText, startLine } = this.storedSelection;
      const label = selectionSourceName(notePath);
      const amount = t(lineCount === 1 ? 'chat.selectedContext.line' : 'chat.selectedContext.lines', { count: lineCount });
      const detail = startLine === undefined
        ? amount
        : lineCount === 1 ? String(startLine) : `${startLine}–${startLine + lineCount - 1}`;
      this.contextTray.setItems('editor-selection', [{
        id: 'editor-selection',
        label,
        detail,
        ariaLabel: startLine === undefined ? undefined : `${label} ${detail}, ${amount}`,
        icon: 'text-select',
        preview: el => renderSelectionPreview(el, selectedText, notePath, startLine === undefined ? undefined : detail),
        onActivate: () => { void this.#returnToSource(); },
        onRemove: () => {
          this.clear();
          this.onUserSelectionChanged?.();
        },
      }]);
    } else {
      this.contextTray.clearItems('editor-selection');
    }
  }

  /** Returns to the captured text in its note. A preview's selection is restored, as the composer may have taken it. */
  async #returnToSource(): Promise<void> {
    const sel = this.storedSelection;
    if (!sel) return;
    const sourceEl = sel.kind === 'editor' ? sel.editorView.dom : sel.domRanges[0]?.startContainer;
    // Obsidian reuses a leaf's editor for the next note opened there, so the element alone does not identify the note.
    const isOpen = sourceEl?.isConnected && await revealSelectionLeaf(this.app, ({ view }) =>
      view instanceof FileView && view.file?.path === sel.notePath && view.containerEl.contains(sourceEl));
    if (!isOpen) {
      // Opening a path that no longer exists would create an empty note.
      if (getVaultFileByPath(this.app, sel.notePath)) await this.app.workspace.openLinkText(sel.notePath, '', 'tab');
      return;
    }
    if (sel.kind === 'editor') {
      // The editor keeps its selection while unfocused and moves it with edits, unlike the captured offsets.
      const { main } = sel.editorView.state.selection;
      sel.editorView.dispatch({ effects: EditorView.scrollIntoView(main, { y: 'center' }) });
      sel.editorView.focus();
      return;
    }
    const selection = this.#getDocumentSelection(sel.domRanges[0].startContainer.ownerDocument);
    selection?.removeAllRanges();
    for (const range of sel.domRanges) selection?.addRange(range);
    scrollRangeIntoView(sel.domRanges[0]);
  }

  // ============================================
  // Context Access
  // ============================================

  getContext(): EditorSelectionContext | null {
    if (!this.storedSelection) return null;
    return {
      notePath: this.storedSelection.notePath,
      mode: 'selection',
      selectedText: this.storedSelection.selectedText,
      lineCount: this.storedSelection.lineCount,
      ...(this.storedSelection.startLine !== undefined && { startLine: this.storedSelection.startLine }),
    };
  }

  // ============================================
  // Clear
  // ============================================

  clear(): void {
    this.#clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
  }
}
