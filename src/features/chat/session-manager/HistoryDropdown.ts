import { setIcon } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import {
  archiveScopeOptions,
  beginInlineRenameNextFrame,
  bindSessionSearchInput,
  createSessionHeaderAction,
  IDLE_SEARCH_COMPOSITION,
  SessionListRender,
  type SessionSearchComposition,
  type SessionSurfaceNavigation,
  type SessionSurfaceShared,
} from '@/features/chat/session-manager/SessionSurfaceShared';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
import { t } from '@/i18n/i18n';

const VIEW_HEIGHT_SHARE = 0.6;
const OPENABLE_ROW_SELECTOR = '.claudian-history-item-content[role="button"]';
const ACTIVE_ROW_CLASS = 'claudian-history-item--keyboard-active';
/** Menus and dialogs the rows open; focus moving into them keeps the menu. */
const OWNED_OVERLAY_SELECTOR = '.menu, .modal-container, .suggestion-container';

/** Unique ids for `aria-controls` and `aria-activedescendant`, across every view's dropdown. */
let nextElementId = 0;

export interface HistoryDropdownDeps {
  plugin: ChatFeatureHost;
  navigation: Pick<SessionSurfaceNavigation, 'getConversationStatus' | 'openConversation' | 'startProjectConversation'>;
  shared: SessionSurfaceShared;
  /** Zen can lend the menu while a collapsed sidebar keeps the wide layout, which has no narrow tabs. */
  isWide(): boolean;
}

/** The drop-up's search; each opening of the menu starts a fresh one. */
interface DropdownSearch {
  query: string;
  /** Filtering shows matches inside expanded groups without changing the saved expansion. */
  readonly collapse: SessionGroupCollapse;
  /** The row Enter opens; while filtering, the first match unless the arrow keys chose another. */
  activeConversationId: string | null;
}

interface SearchBar {
  input: HTMLInputElement;
  clearButton: HTMLElement;
  archiveButton: HTMLElement;
}

function newSearch(): DropdownSearch {
  return {
    query: '',
    collapse: new SessionGroupCollapse({ projectsStartExpanded: true }),
    activeConversationId: null,
  };
}

/**
 * The compact layout's history button and drop-up session menu: a search field over the list, tab-aware open
 * states, open-in-new-tab, close-on-select, archive navigation, and the same projects section as the sidebar.
 * Zen mode can borrow the whole control; it keeps dismissing on outside presses and focus moves in whichever
 * window holds it.
 */
export class HistoryDropdown {
  private view: {
    containerEl: HTMLElement;
    buttonEl: HTMLElement;
    menuEl: HTMLElement;
    listHostEl: HTMLElement;
    searchBar: SearchBar;
    unbindOutsidePress: () => void;
  } | null = null;
  /** While the menu is open, watches its button: a host can hide the control, such as zen during a prompt. */
  private buttonWatch: ResizeObserver | null = null;
  /** Where the control sits: where it was mounted, or with a host that borrowed it until that host returns it. */
  private placement:
    | { readonly phase: 'home' }
    | { readonly phase: 'lent'; readonly home: { parentEl: HTMLElement | null; nextSibling: Node | null } }
    = { phase: 'home' };
  private search = newSearch();
  /** Composition belongs to the persistent field, so it outlives the search an opening discards. */
  private readonly input: { composition: SessionSearchComposition } = { composition: IDLE_SEARCH_COMPOSITION };
  private readonly list = new SessionListRender();
  private readonly collapse: SessionGroupCollapse;

  constructor(private readonly deps: HistoryDropdownDeps) {
    this.collapse = new SessionGroupCollapse({ host: deps.plugin });
  }

  /** True while the search composes IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.input.composition.phase === 'composing';
  }

  /** Builds the history button and its drop-up menu inside `parentEl`. */
  mount(parentEl: HTMLElement): void {
    const historyContainer = parentEl.createDiv({
      cls: 'claudian-history-container claudian-nav-dropup-container',
    });
    const historyBtn = historyContainer.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-history-btn',
      attr: { type: 'button', 'aria-expanded': 'false' },
    });
    setIcon(historyBtn, 'history');
    historyBtn.setAttribute('aria-label', 'Chat history');

    const menuEl = historyContainer.createDiv({
      cls: 'claudian-history-menu claudian-nav-dropup-menu',
      attr: { id: `claudian-history-menu-${nextElementId++}` },
    });
    historyBtn.setAttribute('aria-controls', menuEl.id);
    const searchBar = this.buildSearchBar(menuEl);
    const listHostEl = menuEl.createDiv({
      cls: 'claudian-history-menu-list',
      attr: { id: `claudian-history-list-${nextElementId++}` },
    });
    searchBar.input.setAttribute('aria-controls', listHostEl.id);
    // Presses dismiss before their click, which some host surfaces never let reach the document.
    const dismissOnOutsidePress = (event: PointerEvent) => this.dismissFor(event);
    const unbindOutsidePress = bindToOwnerDocument(historyContainer, (doc) => {
      doc.addEventListener('pointerdown', dismissOnOutsidePress, true);
      return () => doc.removeEventListener('pointerdown', dismissOnOutsidePress, true);
    });
    historyContainer.addEventListener('focusout', event => this.dismissForFocusMove(event));
    this.view = {
      containerEl: historyContainer, buttonEl: historyBtn, menuEl, listHostEl, searchBar, unbindOutsidePress,
    };

    // The click still reaches the document, so other popups close.
    historyBtn.addEventListener('click', () => this.toggle());
  }

  markDirty(): void {
    this.list.invalidate();
  }

  /** The button and its menu, which move together when lent. */
  get controlEl(): HTMLElement | null {
    return this.view?.containerEl ?? null;
  }

  get isLent(): boolean {
    return this.placement.phase === 'lent';
  }

  /** The window holding the control, which moves with it when lent. */
  get ownerWindow(): Window | null {
    return this.view?.containerEl.ownerDocument.defaultView ?? null;
  }

  /** Renders a stale list only while the menu is open; a hidden menu renders when opened. */
  renderIfVisible(): void {
    if (this.isVisible()) this.render();
  }

  /**
   * Moves the control into `hostEl` until the returned release puts it back where it was mounted. Either move
   * closes the menu, whose list and listeners stay with the control. The release returns the control only while
   * this lend is current, and reports whether it did.
   */
  lend(hostEl: HTMLElement): () => boolean {
    const containerEl = this.view?.containerEl;
    if (!containerEl) return () => false;
    const home = this.placement.phase === 'lent'
      ? this.placement.home
      : { parentEl: containerEl.parentElement, nextSibling: containerEl.nextSibling };
    const lent = { phase: 'lent', home } as const;
    this.close();
    hostEl.appendChild(containerEl);
    this.placement = lent;
    return () => {
      if (this.placement !== lent) return false;
      this.placement = { phase: 'home' };
      this.close();
      const nextSibling = home.nextSibling?.parentNode === home.parentEl ? home.nextSibling : null;
      home.parentEl?.insertBefore(containerEl, nextSibling);
      return true;
    };
  }

  /**
   * Brings the open menu up to date: a stale list renders whole; otherwise only rows whose session status changed
   * are re-presented and group headers patched in place. A hidden menu renders when opened.
   */
  refresh(): void {
    const listHostEl = this.view?.listHostEl;
    if (!listHostEl || !this.isVisible()) {
      this.list.invalidate();
      return;
    }
    if (this.list.dirty || !this.deps.shared.browser.refreshStatus(listHostEl)) {
      this.list.invalidate();
      this.render();
      return;
    }
    // Replaced rows drop the keyboard choice's mark.
    this.presentActiveRow();
  }

  toggle(): void {
    if (!this.view) return;

    if (this.isVisible()) {
      this.close();
    } else {
      this.discardSearch();
      this.fitToView(this.view.menuEl);
      this.setVisible(true);
      this.render();
      // A list kept from an outside dismissal skips the render, so clear its keyboard choice here.
      this.presentActiveRow();
      this.view?.searchBar.input.focus();
    }
  }

  /** Clears a query, else closes the open menu; returns whether Escape was consumed. */
  handleEscape(): boolean {
    if (!this.isVisible()) return false;
    if (this.search.query) {
      this.setQuery('');
      this.view?.searchBar.input.focus();
      return true;
    }
    this.close();
    this.view?.buttonEl.focus();
    return true;
  }

  /** Ends the search without rendering, for an opening or a switch to another list. */
  discardSearch(): void {
    if (this.search.query) this.list.invalidate();
    this.search = newSearch();
    if (this.view) this.view.searchBar.input.value = '';
  }

  /**
   * Caps the drop-up at 60% of the chat view's height and at the room above its anchor, measured as it
   * opens, so a tall composer cannot push its top out of the view. Lent, the menu takes its cap from the
   * borrowing host's stylesheet.
   */
  private fitToView(menuEl: HTMLElement): void {
    const viewEl = menuEl.closest<HTMLElement>('.claudian-container');
    const height = viewEl?.clientHeight ?? 0;
    // An unmeasured view keeps the stylesheet's fallback cap.
    if (this.isLent || !viewEl || height <= 0) {
      menuEl.setCssProps({ '--claudian-history-menu-max-height': '' });
      return;
    }
    let maxHeight = Math.round(height * VIEW_HEIGHT_SHARE);
    // The hidden menu has no offsetParent, so its always-rendered container finds the anchor.
    const anchorEl = this.view?.containerEl.offsetParent;
    const style = menuEl.ownerDocument.defaultView?.getComputedStyle(menuEl);
    if (anchorEl && style) {
      const chrome = [style.marginBottom, style.borderTopWidth, style.borderBottomWidth]
        .reduce((sum, value) => sum + (parseFloat(value) || 0), 0);
      // The chat panel clips the drop-up; Obsidian's view padding sits above it.
      const clipEl = menuEl.closest<HTMLElement>('.claudian-chat-panel') ?? viewEl;
      const room = anchorEl.getBoundingClientRect().top - clipEl.getBoundingClientRect().top - chrome;
      maxHeight = Math.min(maxHeight, Math.max(0, Math.floor(room)));
    }
    menuEl.setCssProps({ '--claudian-history-menu-max-height': `${maxHeight}px` });
  }

  /** Hides the menu and abandons its in-flight render. */
  close(): void {
    this.setVisible(false);
    this.list.cancel();
  }

  /** Hides the menu for a press outside it, keeping its rendered list. */
  private dismissFor(event: Event): void {
    if (this.view && event.composedPath().includes(this.view.containerEl)) return;
    this.setVisible(false);
  }

  /**
   * Hides the menu once focus moves elsewhere in its window. No target means another window took focus or a
   * rerender detached the focused row; overlays its rows opened keep it too.
   */
  private dismissForFocusMove(event: FocusEvent): void {
    // Pop-out nodes come from another realm, so no `instanceof` check.
    const next = event.relatedTarget as Node | null;
    if (!next || this.view?.containerEl.contains(next)) return;
    const element = next.nodeType === Node.ELEMENT_NODE ? next as Element : next.parentElement;
    if (element?.closest(OWNED_OVERLAY_SELECTOR)) return;
    this.setVisible(false);
  }

  dispose(): void {
    this.list.cancel();
    this.unwatchButton();
    this.view?.unbindOutsidePress();
    this.view = null;
  }

  private isVisible(): boolean {
    return this.view?.menuEl.hasClass('visible') ?? false;
  }

  private setVisible(visible: boolean): void {
    if (!this.view) return;
    this.view.menuEl.toggleClass('visible', visible);
    this.view.buttonEl.setAttribute('aria-expanded', visible ? 'true' : 'false');
    if (visible) this.watchButton();
    else this.unwatchButton();
  }

  /** An open menu whose button stops rendering closes, rather than reappearing when the button returns. */
  private watchButton(): void {
    const buttonEl = this.view?.buttonEl;
    const ResizeObserverConstructor = buttonEl?.ownerDocument.defaultView?.ResizeObserver;
    if (!buttonEl || this.buttonWatch || typeof ResizeObserverConstructor !== 'function') return;
    this.buttonWatch = new ResizeObserverConstructor((entries) => {
      if (entries.some(({ contentRect }) => contentRect.width === 0 && contentRect.height === 0)) this.close();
    });
    this.buttonWatch.observe(buttonEl);
  }

  private unwatchButton(): void {
    this.buttonWatch?.disconnect();
    this.buttonWatch = null;
  }

  private buildSearchBar(menuEl: HTMLElement): SearchBar {
    const bar = menuEl.createDiv({ cls: 'claudian-history-search-bar' });
    const field = bar.createDiv({ cls: 'claudian-session-search-field' });
    const input = field.createEl('input', {
      cls: 'claudian-session-search-input',
      attr: {
        type: 'search',
        role: 'combobox',
        autocomplete: 'off',
        'aria-autocomplete': 'list',
        'aria-expanded': 'true',
      },
    });
    bindSessionSearchInput(input, this.input, query => this.setQuery(query));
    input.addEventListener('keydown', event => this.handleSearchKeydown(event));

    const clearButton = createSessionHeaderAction(bar, 'x', t('chat.sessions.clearSearch'), () => {
      this.setQuery('');
      input.focus();
    });
    clearButton.addClass('claudian-history-search-clear');
    clearButton.hidden = true;
    const archiveButton = createSessionHeaderAction(bar, 'archive', t('chat.sessions.showArchive'), () => {
      const { shared } = this.deps;
      shared.setArchiveView(!shared.isArchiveView());
    });
    return { input, clearButton, archiveButton };
  }

  /** Shows the search bar for the current query and archive view. */
  private syncSearchBar(): void {
    const bar = this.view?.searchBar;
    if (!bar) return;
    const isArchiveView = this.deps.shared.isArchiveView();
    const placeholder = t(isArchiveView ? 'chat.sessions.searchArchived' : 'chat.sessions.search');
    bar.input.setAttribute('placeholder', placeholder);
    bar.input.setAttribute('aria-label', placeholder);
    bar.clearButton.hidden = !this.search.query;
    bar.archiveButton.setAttribute('aria-label', t(isArchiveView ? 'chat.sessions.showSessions' : 'chat.sessions.showArchive'));
    const icon = bar.archiveButton.querySelector<HTMLElement>('.claudian-session-header-icon');
    if (icon) setIcon(icon, isArchiveView ? 'arrow-left' : 'archive');
  }

  private setQuery(query: string): void {
    if (this.view && this.view.searchBar.input.value !== query) this.view.searchBar.input.value = query;
    if (query === this.search.query) return;
    this.search.query = query;
    this.search.activeConversationId = null;
    this.list.invalidate();
    this.render();
    const list = this.view?.listHostEl.querySelector<HTMLElement>('.claudian-history-list');
    if (list) list.scrollTop = 0;
  }

  private isFiltering(): boolean {
    return this.search.query.trim().length > 0;
  }

  private handleSearchKeydown(event: KeyboardEvent): void {
    if (event.isComposing || this.input.composition.phase === 'composing') return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveActiveRow(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter') {
      // A section collapsed since the last move may have hidden the active row.
      const row = this.presentActiveRow();
      if (!row) return;
      event.preventDefault();
      // The row's own handler opens it, so the browser keeps owning selection.
      row.click();
    }
  }

  /** Openable rows the reader can see; collapsed sections keep theirs mounted but hidden. */
  private openableRows(): HTMLElement[] {
    return Array.from(this.view?.listHostEl.querySelectorAll<HTMLElement>(OPENABLE_ROW_SELECTOR) ?? [])
      .filter(row => !row.closest('[hidden]'));
  }

  private rowConversationId(row: HTMLElement): string | null {
    return row.closest<HTMLElement>('.claudian-history-item')?.getAttribute('data-conversation-id') ?? null;
  }

  private findActiveRow(): HTMLElement | null {
    const activeId = this.search.activeConversationId;
    if (activeId === null) return null;
    return this.openableRows().find(row => this.rowConversationId(row) === activeId) ?? null;
  }

  private moveActiveRow(step: 1 | -1): void {
    const rows = this.openableRows();
    if (rows.length === 0) return;
    const current = this.findActiveRow();
    const index = current ? rows.indexOf(current) + step : 0;
    const next = rows[Math.max(0, Math.min(rows.length - 1, index))];
    this.search.activeConversationId = this.rowConversationId(next);
    this.presentActiveRow()?.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Marks the active row after a render or a move and returns it; while filtering, a vanished choice falls back to
   * the first match. Only a move scrolls, so re-renders keep the reader's scroll position.
   */
  private presentActiveRow(): HTMLElement | null {
    const input = this.view?.searchBar.input;
    if (!input) return null;
    for (const item of Array.from(this.view?.listHostEl.querySelectorAll<HTMLElement>(`.${ACTIVE_ROW_CLASS}`) ?? [])) {
      item.removeClass(ACTIVE_ROW_CLASS);
    }
    let row = this.findActiveRow();
    if (!row && this.isFiltering()) row = this.openableRows()[0] ?? null;
    this.search.activeConversationId = row ? this.rowConversationId(row) : null;
    if (!row) {
      input.removeAttribute('aria-activedescendant');
      return null;
    }
    if (!row.id) row.id = `claudian-history-row-${nextElementId++}`;
    row.closest<HTMLElement>('.claudian-history-item')?.addClass(ACTIVE_ROW_CLASS);
    input.setAttribute('aria-activedescendant', row.id);
    return row;
  }

  private render(): void {
    const listHostEl = this.view?.listHostEl;
    if (!listHostEl || !this.list.dirty) return;

    this.deps.shared.profileListRender(() => this.list.render(signal => {
      this.renderList(listHostEl, signal);
      this.syncSearchBar();
      this.presentActiveRow();
    }));
  }

  private renderList(container: HTMLElement, signal: AbortSignal): void {
    const { navigation, plugin, shared } = this.deps;
    const isArchiveView = shared.isArchiveView();
    // The wide layout keeps no narrow tabs, so its rows offer no tab actions or tab states, as in its sidebar.
    const isWide = this.deps.isWide();
    const collapse = this.isFiltering() ? this.search.collapse : this.collapse;
    shared.browser.renderHistoryDropdown(container, {
      onSelectConversation: (id) => this.openConversation(id),
      // Archived sessions cannot be opened, so only active rows offer a new tab.
      ...(isArchiveView || isWide
        ? {}
        : {
            onOpenConversationInNewTab: (id: string, activate = true) =>
              this.openConversation(id, { preferNewTab: true, activate }),
          }),
      getConversationStatus: (id) => navigation.getConversationStatus(id),
      onRerender: () => shared.rerender(),
      showOpenStateLabels: !isWide,
      showOpenStateActions: !isArchiveView && !isWide,
      preserveListState: true,
      showInlinePinAction: false,
      onRequestInlineRename: (request) => beginInlineRenameNextFrame(container, request, {
        isCurrent: () => !signal.aborted && this.view?.listHostEl === container,
        // Rename can start from a context menu after an outside press hid the menu.
        reveal: () => this.setVisible(true),
      }),
      ...archiveScopeOptions(isArchiveView),
      searchQuery: this.search.query,
      onAssignConversationToDevice: async (id: string) => {
        await plugin.assignConversationToCurrentDevice(id);
      },
      isGroupCollapsed: groupKey => collapse.isCollapsed(groupKey),
      onGroupCollapseChange: (groupKey, collapsed) => collapse.setCollapsed(groupKey, collapsed),
      onStartProjectConversation: async (projectId: string) => {
        shared.setArchiveView(false);
        await navigation.startProjectConversation(projectId);
        this.close();
      },
      signal,
    });
  }

  private async openConversation(
    conversationId: string,
    options?: { preferNewTab: true; activate: boolean },
  ): Promise<void> {
    await this.deps.navigation.openConversation(conversationId, options);
    const menuEl = this.view?.menuEl;
    const focusWasInMenu = menuEl?.contains(menuEl.ownerDocument.activeElement) ?? false;
    this.close();
    // Hiding the focused search would otherwise drop focus to the document.
    if (focusWasInMenu) this.view?.buttonEl.focus();
  }
}
