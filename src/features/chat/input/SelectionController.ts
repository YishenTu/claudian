import type { EditorSelection, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { App, WorkspaceLeaf } from 'obsidian';
import { FileView, MarkdownView, TextFileView } from 'obsidian';

import type { EditorSelectionContext } from '@/core/prompt/editorContext';
import type { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { renderSelectionPreview, revealSelectionLeaf, scrollContainer, scrollRangeIntoView, selectionSourceName } from '@/features/chat/input/selectionSource';
import { t } from '@/i18n/i18n';
import { selectionMatchesRanges, showRangeHighlight, showSelectionHighlight } from '@/shared/components/SelectionHighlight';
import { getEditorView, getVaultFileByPath } from '@/utils/obsidianCompat';

const INPUT_HANDOFF_GRACE_MS = 1500;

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
  /** Removes this selection's stand-in, once one has been shown. */
  hideHighlight: (() => void) | null;
} & (
  | {
    kind: 'editor';
    from: number;
    to: number;
    editorView: EditorView;
    source: { doc: Text; selection: EditorSelection };
  }
  | { kind: 'preview'; domRanges: Range[]; host: HTMLElement }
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

    const { doc, selection } = editorView.state;
    if (selection.main.empty) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const notePath = view.file?.path || 'unknown';
    const stored = this.storedSelection;
    const sameNote = stored?.kind === 'editor' && stored.editorView === editorView && stored.notePath === notePath;
    if (sameNote && stored.source.doc === doc && stored.source.selection === selection) {
      stored.handoffUntil = null;
      return;
    }

    const selectedText = editor.getSelection();
    if (!selectedText.trim()) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const { from, to } = selection.main;
    const startLine = doc.lineAt(from).number;
    const sameRange = sameNote && stored.from === from && stored.to === to;
    if (sameRange && stored.selectedText === selectedText && stored.startLine === startLine) {
      stored.source = { doc, selection };
      stored.handoffUntil = null;
      return;
    }

    if (stored && !sameRange) this.storedSelection?.hideHighlight?.();
    this.storedSelection = {
      kind: 'editor',
      notePath,
      selectedText,
      startLine,
      lineCount: doc.lineAt(to).number - startLine + 1,
      from,
      to,
      editorView,
      source: { doc, selection },
      handoffUntil: null,
      hideHighlight: sameRange ? stored.hideHighlight : null,
    };
    this.updateIndicator();
    this.onUserSelectionChanged?.();
  }

  #pollDOMSelection(view: FileView): void {
    const containerEl = view.containerEl;
    if (!containerEl) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const selection = containerEl.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed
      || (!containerEl.contains(selection.anchorNode) && !containerEl.contains(selection.focusNode))) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const selectedText = selection.toString();
    if (!selectedText.trim()) {
      this.#releaseUnlessHandingOff();
      return;
    }

    const notePath = view.file?.path || 'unknown';
    const stored = this.storedSelection;
    if (stored?.kind === 'preview' && stored.notePath === notePath
      && stored.selectedText === selectedText && selectionMatchesRanges(selection, stored.domRanges)) {
      stored.handoffUntil = null;
      return;
    }

    this.storedSelection?.hideHighlight?.();
    const startLine = this.#findSourceLine(view, selection);
    this.storedSelection = {
      kind: 'preview',
      handoffUntil: null,
      host: scrollContainer(selection.getRangeAt(0).commonAncestorContainer, containerEl),
      hideHighlight: null,
      notePath,
      selectedText,
      lineCount: selectedText.split(/\r?\n/).length,
      domRanges: this.#cloneDOMRanges(selection),
      ...(startLine !== undefined && { startLine }),
    };
    this.updateIndicator();
    this.onUserSelectionChanged?.();
  }

  /** Maps a selection to its 1-indexed source line only where the view renders its source verbatim. */
  #findSourceLine(view: FileView, selection: Selection): number | undefined {
    if (!(view instanceof TextFileView) || selection.rangeCount !== 1) return undefined;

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

  #cloneDOMRanges(selection: Selection): Range[] {
    const ranges: Range[] = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
    return ranges;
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
    if (sel.kind === 'editor') sel.hideHighlight = showSelectionHighlight(sel.editorView, sel.from, sel.to);
    else sel.hideHighlight = showRangeHighlight(sel.domRanges, sel.host);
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
    const selection = sel.domRanges[0].startContainer.ownerDocument?.getSelection();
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
    this.storedSelection?.hideHighlight?.();
    this.storedSelection = null;
    this.updateIndicator();
  }
}
