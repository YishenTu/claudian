import type { App, ItemView } from 'obsidian';

import type { BrowserSelectionContext } from '@/core/prompt/browserContext';
import type { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { renderSelectionPreview, revealSelectionLeaf } from '@/features/chat/input/selectionSource';
import { t } from '@/i18n/i18n';

type BrowserLikeWebview = HTMLElement & {
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
};

/** Why a view counts as a browser: its view type names one, or it merely embeds a frame or webview. */
type BrowserEvidence = 'view-type' | 'embedded';

export class BrowserSelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private onUserSelectionChanged: (() => void) | null;
  private storedSelection: { source: ItemView; context: BrowserSelectionContext } | null = null;
  // A refresh can be outstanding while the previous selection is still displayed.
  private pollInFlight: symbol | null = null;

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onUserSelectionChanged?: () => void,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
  }

  /** One polling tick; ComposerSelections owns the cadence. */
  async poll(): Promise<void> {
    if (this.pollInFlight) return;
    const poll = Symbol();
    this.pollInFlight = poll;
    try {
      const browserView = this.#getActiveBrowserView();
      if (!browserView) {
        this.#clearWhenComposerIsNotFocused();
        return;
      }

      const url = this.#extractViewUrl(browserView.view, browserView.containerEl);
      const selectedText = await this.extractSelectedText(browserView.containerEl, browserView.evidence);
      if (this.pollInFlight !== poll) return;
      const active = this.#getActiveBrowserView();
      const sourceIsActive = active?.view === browserView.view && active.containerEl === browserView.containerEl;
      const currentView = this.app.workspace.getMostRecentLeaf?.()?.view as ItemView | undefined;
      const ownInputHandoff = !sourceIsActive
        && this.#isComposerFocused()
        && currentView?.containerEl?.contains(this.inputEl)
        && this.app.workspace.getLeavesOfType(browserView.viewType).some(leaf => leaf.view === browserView.view);
      if ((!sourceIsActive && !ownInputHandoff)
        || browserView.view.containerEl !== browserView.containerEl
        || this.#extractViewUrl(browserView.view, browserView.containerEl) !== url) return;
      if (selectedText) {
        const nextContext = this.#buildContext(browserView.view, browserView.viewType, browserView.containerEl, selectedText);
        if (!this.#isSameSelection(nextContext, this.storedSelection?.context ?? null)) {
          this.storedSelection = { source: browserView.view, context: nextContext };
          this.updateIndicator();
          this.onUserSelectionChanged?.();
        }
      } else {
        this.#clearWhenComposerIsNotFocused();
      }
    } catch {
      // Ignore transient polling errors to keep selection tracking resilient.
    } finally {
      if (this.pollInFlight === poll) this.pollInFlight = null;
    }
  }

  #getActiveBrowserView(): { view: ItemView; viewType: string; containerEl: HTMLElement; evidence: BrowserEvidence } | null {
    const activeLeaf = this.app.workspace.getMostRecentLeaf?.();
    const activeView = activeLeaf?.view as ItemView | undefined;
    const containerEl = (activeView as unknown as { containerEl?: HTMLElement } | undefined)?.containerEl;
    if (!activeView || !containerEl) return null;

    const viewType = activeView.getViewType?.() ?? '';
    const evidence = this.#browserEvidence(viewType, containerEl);
    if (!evidence) return null;

    return { view: activeView, viewType, containerEl, evidence };
  }

  #browserEvidence(viewType: string, containerEl: HTMLElement): BrowserEvidence | null {
    const normalized = viewType.toLowerCase();
    if (
      normalized.includes('surfing')
      || normalized.includes('browser')
      || normalized.includes('webview')
    ) {
      return 'view-type';
    }

    return containerEl.querySelector('iframe, webview') ? 'embedded' : null;
  }

  private async extractSelectedText(containerEl: HTMLElement, evidence: BrowserEvidence): Promise<string | null> {
    // A browser view's own document may hold page text or its inputs, so it is read first. When only an
    // embedded frame makes a view (a note, canvas or chat) browser-like, the host document is that view's
    // own content, not web content.
    if (evidence === 'view-type') {
      const docSelection = this.#extractSelectionFromDocument(containerEl.ownerDocument, containerEl);
      if (docSelection) return docSelection;
    }

    const frameSelection = this.#extractSelectionFromIframes(containerEl);
    if (frameSelection) return frameSelection;

    return await this.#extractSelectionFromWebviews(containerEl);
  }

  #extractSelectionFromDocument(doc: Document, scopeEl: HTMLElement): string | null {
    const selection = doc.getSelection();
    const selectedText = selection?.toString().trim();
    if (selectedText) {
      const anchorNode = selection?.anchorNode;
      const focusNode = selection?.focusNode;
      if ((anchorNode && scopeEl.contains(anchorNode)) || (focusNode && scopeEl.contains(focusNode))) {
        return selectedText;
      }
    }

    return this.#extractSelectionFromActiveInput(doc, scopeEl);
  }

  #extractSelectionFromActiveInput(doc: Document, scopeEl: HTMLElement): string | null {
    const activeEl = doc.activeElement;
    if (!activeEl || !scopeEl.contains(activeEl)) return null;

    if (activeEl.instanceOf(HTMLTextAreaElement) || activeEl.instanceOf(HTMLInputElement)) {
      const { value, selectionStart, selectionEnd } = activeEl;
      if (typeof selectionStart !== 'number' || typeof selectionEnd !== 'number' || selectionStart === selectionEnd) return null;
      return value.slice(selectionStart, selectionEnd).trim() || null;
    }

    return null;
  }

  #extractSelectionFromIframes(containerEl: HTMLElement): string | null {
    const iframes = Array.from(containerEl.querySelectorAll('iframe'));
    for (const iframe of iframes) {
      try {
        const frameDoc = iframe.contentDocument ?? iframe.contentWindow?.document;
        if (!frameDoc || !frameDoc.body) continue;

        const frameSelection = this.#extractSelectionFromDocument(frameDoc, frameDoc.body);
        if (frameSelection) return frameSelection;
      } catch {
        // Ignore inaccessible iframe contexts (cross-origin restrictions).
      }
    }
    return null;
  }

  async #extractSelectionFromWebviews(containerEl: HTMLElement): Promise<string | null> {
    const webviews = Array.from(containerEl.querySelectorAll<BrowserLikeWebview>('webview'));
    for (const webview of webviews) {
      if (typeof webview.executeJavaScript !== 'function') continue;
      try {
        const result = await webview.executeJavaScript(
          'window.getSelection ? window.getSelection().toString() : ""',
          true
        );
        if (typeof result === 'string' && result.trim()) {
          return result.trim();
        }
      } catch {
        // Ignore inaccessible webview contexts.
      }
    }
    return null;
  }

  #buildContext(
    view: ItemView,
    viewType: string,
    containerEl: HTMLElement,
    selectedText: string
  ): BrowserSelectionContext {
    const title = this.#extractViewTitle(view);
    const url = this.#extractViewUrl(view, containerEl);
    const source = url ? `browser:${url}` : `browser:${viewType || 'unknown'}`;

    return {
      source,
      selectedText,
      title,
      url,
    };
  }

  #extractViewTitle(view: ItemView): string | undefined {
    const displayText = view.getDisplayText?.();
    if (displayText?.trim()) return displayText.trim();

    const title = (view as unknown as { title?: unknown }).title;
    return typeof title === 'string' && title.trim() ? title.trim() : undefined;
  }

  #extractViewUrl(view: ItemView, containerEl: HTMLElement): string | undefined {
    const rawView = view as unknown as Record<string, unknown>;
    const directCandidates = [
      rawView.url,
      rawView.currentUrl,
      rawView.currentURL,
      rawView.src,
    ];

    for (const candidate of directCandidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }

    const embeddableEl = containerEl.querySelector<HTMLElement>('iframe[src], webview[src]');
    const embeddedSrc = embeddableEl?.getAttribute('src');
    if (embeddedSrc?.trim()) {
      return embeddedSrc.trim();
    }

    return undefined;
  }

  #isSameSelection(
    left: BrowserSelectionContext | null,
    right: BrowserSelectionContext | null
  ): boolean {
    if (!left || !right) return false;
    return left.source === right.source
      && left.selectedText === right.selectedText
      && left.title === right.title
      && left.url === right.url;
  }

  #isComposerFocused(): boolean {
    return this.inputEl.contains(this.inputEl.ownerDocument.activeElement) || this.contextTray.hasFocus;
  }

  #clearWhenComposerIsNotFocused(): void {
    if (this.#isComposerFocused()) return;
    if (this.storedSelection) {
      this.storedSelection = null;
      this.updateIndicator();
      this.onUserSelectionChanged?.();
    }
  }

  private updateIndicator(): void {
    if (this.storedSelection) {
      const { source, context } = this.storedSelection;
      const lineCount = context.selectedText.split(/\r?\n/).length;
      const name = context.title ?? context.url ?? context.source;
      this.contextTray.setItems('browser-selection', [{
        id: 'browser-selection',
        label: name,
        detail: t(lineCount === 1 ? 'chat.selectedContext.line' : 'chat.selectedContext.lines', { count: lineCount }),
        icon: 'globe',
        preview: el => renderSelectionPreview(el, context.selectedText, context.url ?? name),
        onActivate: () => { void revealSelectionLeaf(this.app, leaf => leaf.view === source); },
        onRemove: () => {
          this.clear();
          this.onUserSelectionChanged?.();
        },
      }]);
    } else {
      this.contextTray.clearItems('browser-selection');
    }
  }

  getContext(): BrowserSelectionContext | null {
    return this.storedSelection?.context ?? null;
  }

  clear(): void {
    this.pollInFlight = null;
    this.storedSelection = null;
    this.updateIndicator();
  }
}
