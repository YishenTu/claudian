import { StateEffect, StateField } from '@codemirror/state';
import type { ViewUpdate } from '@codemirror/view';
import { EditorView, ViewPlugin } from '@codemirror/view';

import { SelectionPainter } from '@/shared/components/SelectionPainter';

/** While the native selection still covers the same text, hide it so the tint is not painted twice. */
const NATIVE_HIDDEN_CLASS = 'claudian-selection-native-hidden';

interface TextRange { from: number; to: number }

const setHighlight = StateEffect.define<TextRange | null>();
const highlightPainter = ViewPlugin.fromClass(class {
  painter: SelectionPainter | null = null;

  constructor(readonly view: EditorView) {
    this.schedule();
  }

  // CodeMirror redraws a line's text for decoration changes it does not report as geometry changes,
  // so every update of a highlighted editor measures again.
  update({ state }: ViewUpdate): void {
    if (state.field(highlightField)) this.schedule();
    else this.destroy();
  }

  destroy(): void {
    this.painter?.destroy();
    this.painter = null;
  }

  schedule(): void {
    this.view.requestMeasure({
      key: this,
      read: (view): (() => void) | null => {
        const highlight = view.state.field(highlightField, false);
        if (!highlight) return null;
        if (!this.painter?.isInWindow) this.destroy();
        this.painter ??= new SelectionPainter(view.scrollDOM, () => this.schedule());
        return this.painter.measure([renderedRange(view, highlight)]);
      },
      write: draw => {
        if (this.painter) draw?.();
      },
    });
  }
});

const highlightField = StateField.define<TextRange | null>({
  create: () => null,
  update(range, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setHighlight)) return effect.value;
    }
    if (!range || !transaction.docChanged) return range;
    const from = transaction.changes.mapPos(range.from, 1);
    const to = transaction.changes.mapPos(range.to, -1);
    return from < to ? { from, to } : null;
  },
  provide: field => [
    EditorView.contentAttributes.compute([field, 'selection'], (state): Record<string, string> => {
      const range = state.field(field);
      const { main } = state.selection;
      return range && main.from === range.from && main.to === range.to ? { class: NATIVE_HIDDEN_CLASS } : {};
    }),
    highlightPainter,
  ],
});

/** Positions CodeMirror has not rendered resolve to the edge of the text that exists in the DOM. */
function renderedRange(view: EditorView, { from, to }: TextRange): Range {
  const range = view.dom.ownerDocument.createRange();
  const start = view.domAtPos(from);
  const end = view.domAtPos(to);
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/**
 * The latest highlight in each editor or host. Several chats and an inline edit can highlight the same
 * text, so showing one takes over, and only its owner can remove it.
 */
const shown = new WeakMap<HTMLElement, { ranges?: Range[]; hide: () => void }>();

/** Highlights a range of an editor and returns its removal. */
export function showSelectionHighlight(editorView: EditorView, from: number, to: number): () => void {
  // Obsidian can replace the state (and its extensions) while reusing the same view.
  const current = editorView.state.field(highlightField, false);
  if (current?.from !== from || current.to !== to) {
    const show = setHighlight.of({ from, to });
    editorView.dispatch({
      effects: current === undefined ? [StateEffect.appendConfig.of(highlightField), show] : show,
    });
  }
  const hide = () => {
    if (shown.get(editorView.dom)?.hide !== hide) return;
    shown.delete(editorView.dom);
    if (editorView.state.field(highlightField, false)) editorView.dispatch({ effects: setHighlight.of(null) });
  };
  shown.set(editorView.dom, { hide });
  return hide;
}

/** Highlights ranges in rendered text outside an editor until removed or until that text leaves the window. */
export function showRangeHighlight(ranges: Range[], host: HTMLElement): () => void {
  const current = shown.get(host);
  if (current?.ranges === ranges) return current.hide;
  current?.hide();
  const doc = host.ownerDocument;
  const win = doc.defaultView!;
  let frame: number | null = null;
  const painter = new SelectionPainter(host, () => {
    hideNative();
    frame ??= win.requestAnimationFrame(() => {
      frame = null;
      paint();
    });
  });

  const paint = () => {
    // Removing the text collapses its ranges into whatever remains around it.
    if (painter.isInWindow && ranges.some(range => !range.collapsed)) painter.measure(ranges)();
    else hide();
  };
  const hideNative = () => {
    const native = doc.getSelection();
    host.classList.toggle(NATIVE_HIDDEN_CLASS, native !== null && selectionMatchesRanges(native, ranges));
  };
  const hide = () => {
    if (shown.get(host)?.hide !== hide) return;
    shown.delete(host);
    if (frame !== null) win.cancelAnimationFrame(frame);
    host.classList.remove(NATIVE_HIDDEN_CLASS);
    painter.destroy();
  };
  shown.set(host, { ranges, hide });
  hideNative();
  paint();
  return hide;
}

export function selectionMatchesRanges(selection: Selection, ranges: Range[]): boolean {
  return selection.rangeCount === ranges.length && ranges.every((range, index) => {
    const other = selection.getRangeAt(index);
    return other.startContainer === range.startContainer && other.startOffset === range.startOffset
      && other.endContainer === range.endContainer && other.endOffset === range.endOffset;
  });
}
