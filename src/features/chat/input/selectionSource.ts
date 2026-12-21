import type { App, WorkspaceLeaf } from 'obsidian';

import { t } from '@/i18n/i18n';

/** A source file's name as the tab header shows it. */
export function selectionSourceName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.(?:md|canvas)$/i, '');
}

export function renderSelectionPreview(cardEl: HTMLElement, selectedText: string, source: string, lines?: string): void {
  // The card clips after a few lines, so a huge selection must not be laid out in full.
  cardEl.createDiv({ cls: 'claudian-hover-card-text', text: selectedText.slice(0, 2000) });
  const footerEl = cardEl.createDiv({ cls: 'claudian-hover-card-footer' });
  footerEl.createSpan({ cls: 'claudian-hover-card-title', text: source });
  if (lines) footerEl.createSpan({ cls: 'claudian-hover-card-detail', text: lines });
  footerEl.createSpan({ cls: 'claudian-hover-card-detail', text: t('chat.selectedContext.open') });
}

/** Brings the leaf that holds a selection forward. Returns false when it is no longer open. */
export async function revealSelectionLeaf(app: App, holds: (leaf: WorkspaceLeaf) => boolean): Promise<boolean> {
  let source: WorkspaceLeaf | undefined;
  app.workspace.iterateAllLeaves(leaf => {
    if (!source && holds(leaf)) source = leaf;
  });
  if (!source) return false;
  await app.workspace.revealLeaf(source);
  app.workspace.setActiveLeaf(source, { focus: true });
  return true;
}

const SCROLLS = /auto|scroll/;

/** The element the selected text scrolls with, which a layer painted over that text must belong to. */
export function scrollContainer(node: Node, boundary: HTMLElement): HTMLElement {
  for (let el = node.instanceOf(HTMLElement) ? node : node.parentElement; el && boundary.contains(el); el = el.parentElement) {
    const { overflowY } = el.win.getComputedStyle(el);
    if (SCROLLS.test(overflowY) && el.scrollHeight > el.clientHeight) return el;
  }
  return boundary;
}

export function scrollRangeIntoView(range: Range): void {
  const { startContainer } = range;
  const element = startContainer.instanceOf(Element) ? startContainer : startContainer.parentElement;
  if (!element) return;
  element.scrollIntoView({ block: 'center' });
  // A source view can render a whole file in one element, so the text itself still has to be centred.
  const textRect = range.getClientRects()[0];
  if (!textRect) return;
  let down = true;
  let across = true;
  for (let pane: Element | null = element; pane && (down || across); pane = pane.parentElement) {
    const { overflowX, overflowY } = pane.win.getComputedStyle(pane);
    const paneRect = pane.getBoundingClientRect();
    if (down && pane.scrollHeight > pane.clientHeight && SCROLLS.test(overflowY)) {
      pane.scrollTop += textRect.top + textRect.height / 2 - (paneRect.top + paneRect.height / 2);
      down = false;
    }
    if (across && pane.scrollWidth > pane.clientWidth && SCROLLS.test(overflowX)) {
      if (textRect.left < paneRect.left || textRect.right > paneRect.right) {
        pane.scrollLeft += textRect.left - (paneRect.left + paneRect.width / 2);
      }
      across = false;
    }
  }
}
