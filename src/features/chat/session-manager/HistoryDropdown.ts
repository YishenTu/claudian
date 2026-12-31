import { setIcon } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { renderScheduledList } from '@/features/chat/session-manager/ScheduledList';
import { createSessionHeaderAction } from '@/features/chat/session-manager/sessionControls';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import { SessionListSearch } from '@/features/chat/session-manager/SessionListSearch';
import { createSessionOptionsMenu, sessionPanelOptions } from '@/features/chat/session-manager/sessionPanelOptions';
import {
  archiveScopeOptions,
  beginInlineRenameNextFrame,
  SessionListRender,
  type SessionSurfaceNavigation,
  type SessionSurfaceShared,
} from '@/features/chat/session-manager/SessionSurfaceShared';
import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';
import { t } from '@/i18n/i18n';

const VIEW_HEIGHT_SHARE = 0.6;
/** Menus and dialogs the rows open; focus moving into them keeps the menu. */
const OWNED_OVERLAY_SELECTOR = '.menu, .modal-container, .suggestion-container';

/** Unique ids for `aria-controls`, across every view's dropdown. */
let nextMenuId = 0;

export interface HistoryDropdownDeps {
  plugin: ChatFeatureHost;
  navigation: SessionSurfaceNavigation;
  shared: SessionSurfaceShared;
  /** Zen can lend the menu while a collapsed sidebar keeps the wide layout, which has no narrow tabs. */
  isWide(): boolean;
}

/**
 * The compact layout's scheduled and history buttons and the drop-up menu they share. History has a search field
 * over the list, tab-aware open states, open-in-new-tab, close-on-select, archive navigation, and the same projects
 * section as the sidebar.
 * Zen mode can borrow the whole control; it keeps dismissing on outside presses and focus moves in whichever
 * window holds it.
 */
export class HistoryDropdown {
  private view: {
    containerEl: HTMLElement;
    historyButton: HTMLElement;
    inboxButton: HTMLElement;
    scheduledButton: HTMLElement;
    menuEl: HTMLElement;
    /** Each opening of the menu starts a fresh search. */
    search: SessionListSearch;
    archiveButton: HTMLElement;
    unbindOutsidePress: () => void;
  } | null = null;
  /** Where the control sits: where it was mounted, or with a host that borrowed it until that host returns it. */
  private placement:
    | { readonly phase: 'home' }
    | { readonly phase: 'lent'; readonly home: { parentEl: HTMLElement | null; nextSibling: Node | null } }
    = { phase: 'home' };
  private readonly list = new SessionListRender();
  private readonly collapse: SessionGroupCollapse;

  constructor(private readonly deps: HistoryDropdownDeps) {
    this.collapse = new SessionGroupCollapse({ host: deps.plugin });
  }

  /** True while the search composes IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.view?.search.isComposing ?? false;
  }

  /** Builds the two buttons and their drop-up menu inside `parentEl`. */
  mount(parentEl: HTMLElement): void {
    const historyContainer = parentEl.createDiv({
      cls: 'claudian-history-container claudian-nav-dropup-container',
    });
    const menuId = `claudian-history-menu-${nextMenuId++}`;
    const createButton = (cls: string, icon: string, label: string, list: 'inbox' | 'scheduled' | 'history'): HTMLElement => {
      const button = historyContainer.createEl('button', {
        cls: `claudian-input-nav-btn ${cls}`,
        attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': menuId, 'aria-label': label },
      });
      setIcon(button, icon);
      // The click still reaches the document, so other popups close.
      button.addEventListener('click', () => this.press(list));
      return button;
    };
    const inboxButton = createButton('claudian-inbox-btn', 'mail', t('chat.inbox.title'), 'inbox');
    this.deps.shared.inbox.bind(inboxButton);
    const scheduledButton = createButton('claudian-scheduled-btn', 'calendar-clock', t('chat.scheduled.title'), 'scheduled');
    const historyButton = createButton('claudian-history-btn', 'history', 'Chat history', 'history');

    const menuEl = historyContainer.createDiv({
      cls: 'claudian-history-menu claudian-nav-dropup-menu',
      attr: { id: menuId },
    });
    const search = new SessionListSearch(menuEl, () => {
      // Hold the top edge of the drop-up while the search narrows the list.
      if (this.compact && search.isFiltering) {
        menuEl.setCssProps({ '--claudian-history-search-height': menuEl.offsetHeight + 'px' });
      } else {
        menuEl.style.removeProperty('--claudian-history-search-height');
      }
      this.list.invalidate();
      this.render();
    });
    const searchIcon = search.barEl.createSpan({ cls: 'claudian-session-nav-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(searchIcon, 'search');
    search.inputEl.before(searchIcon);
    const archiveButton = createSessionHeaderAction(search.barEl, 'archive', t('chat.sessions.showArchive'), () => {
      const { shared } = this.deps;
      shared.setView(shared.getView() === 'archived' ? 'sessions' : 'archived');
    });
    // Presses dismiss before their click, which some host surfaces never let reach the document.
    const dismissOnOutsidePress = (event: PointerEvent) => this.dismissFor(event);
    const unbindOutsidePress = bindToOwnerDocument(historyContainer, (doc) => {
      doc.addEventListener('pointerdown', dismissOnOutsidePress, true);
      return () => doc.removeEventListener('pointerdown', dismissOnOutsidePress, true);
    });
    historyContainer.addEventListener('focusout', event => this.dismissForFocusMove(event));
    this.view = {
      containerEl: historyContainer, historyButton, scheduledButton, inboxButton, menuEl, search, archiveButton, unbindOutsidePress,
    };
  }

  markDirty(): void {
    this.list.invalidate();
  }

  /** The buttons and their menu, which move together when lent. */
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
    const search = this.view?.search;
    if (!search || !this.isVisible()) {
      this.list.invalidate();
      return;
    }
    // Session status does not show among scheduled prompts.
    const { shared } = this.deps;
    if (this.list.dirty || (this.currentList === 'history' && !shared.browser.refreshStatus(search.listEl))) {
      this.list.invalidate();
      this.render();
      return;
    }
    // Replaced rows drop the keyboard choice's mark.
    search.presentActiveRow();
  }

  /** Opens a button's list, or closes the menu when it already shows that list. */
  private press(list: 'inbox' | 'scheduled' | 'history'): void {
    if (!this.view) return;
    if (this.currentList !== list) this.deps.shared.setView(list === 'history' ? 'sessions' : list);
    else if (this.isVisible()) {
      this.close();
      return;
    }
    const { menuEl, search } = this.view;
    this.discardSearch();
    this.fitToView(menuEl);
    this.setVisible(true);
    this.render();
    // A list kept from an outside dismissal skips the render, so clear its keyboard choice here.
    search.presentActiveRow();
    // Focus starts at the list's search, or its first action where the search bar is hidden.
    if (list !== 'history') search.listEl.querySelector<HTMLElement>('[data-focus-key="add"]')?.focus();
    else search.inputEl.focus();
  }

  private get currentList() {
    const view = this.deps.shared.getView();
    return view === 'sessions' || view === 'archived' ? 'history' : view;
  }

  /** Clears a query, else closes the open menu; returns whether Escape was consumed. */
  handleEscape(): boolean {
    if (!this.view || !this.isVisible()) return false;
    const { search, historyButton, scheduledButton, inboxButton } = this.view;
    if (search.query) {
      search.setQuery('');
      search.inputEl.focus();
      return true;
    }
    this.close();
    ({ scheduled: scheduledButton, history: historyButton, inbox: inboxButton })[this.currentList].focus();
    return true;
  }

  /** Ends the search without rendering, for an opening or a switch to another list. */
  discardSearch(): void {
    if (this.view?.search.query) this.list.invalidate();
    this.view?.search.reset();
    this.view?.menuEl.style.removeProperty('--claudian-history-search-height');
  }

  private get compact(): boolean {
    return this.currentList === 'inbox' || this.deps.plugin.settings.enableExperimentalChat && this.deps.shared.getView() === 'sessions';
  }

  /**
   * Uses the room above the anchor for compact history and caps other lists at 60% of the view as it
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
    let maxHeight = this.compact ? height : Math.round(height * VIEW_HEIGHT_SHARE);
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
    this.view?.unbindOutsidePress();
    this.view = null;
  }

  private isVisible(): boolean {
    return this.view?.menuEl.hasClass('visible') ?? false;
  }

  private setVisible(visible: boolean): void {
    if (!this.view) return;
    this.view.menuEl.toggleClass('visible', visible);
    this.syncButtons();
  }

  private syncButtons(): void {
    if (!this.view) return;
    const visible = this.isVisible();
    this.view.historyButton.setAttribute('aria-expanded', String(visible && this.currentList === 'history'));
    this.view.scheduledButton.setAttribute('aria-expanded', String(visible && this.currentList === 'scheduled'));
    this.view.inboxButton.setAttribute('aria-expanded', String(visible && this.currentList === 'inbox'));
  }

  /** Shows the search bar for the current list; scheduled prompts have none. */
  private syncSearchBar(): void {
    if (!this.view) return;
    const { search, archiveButton, menuEl } = this.view;
    if (menuEl.hasClass('claudian-history-menu--compact') !== this.compact) {
      menuEl.toggleClass('claudian-history-menu--compact', this.compact);
      this.fitToView(menuEl);
    }
    search.barEl.hidden = this.currentList !== 'history';
    const isArchiveView = this.deps.shared.getView() === 'archived';
    search.setPlaceholder(t(isArchiveView ? 'chat.sessions.searchArchived' : 'chat.sessions.search'));
    archiveButton.setAttribute('aria-label', t(isArchiveView ? 'chat.sessions.showSessions' : 'chat.sessions.showArchive'));
    const icon = archiveButton.querySelector<HTMLElement>('.claudian-session-header-icon');
    if (icon) setIcon(icon, isArchiveView ? 'arrow-left' : 'archive');
  }

  private render(): void {
    const search = this.view?.search;
    if (!search || !this.list.dirty) return;

    this.deps.shared.profileListRender(() => this.list.render(signal => {
      this.renderList(search, signal);
      this.syncSearchBar();
      this.syncButtons();
      search.presentActiveRow();
    }));
  }

  private renderList(search: SessionListSearch, signal: AbortSignal): void {
    const container = search.listEl;
    const { navigation, plugin, shared } = this.deps;
    if (this.currentList === 'inbox') {
      shared.inbox.render(container);
      return;
    }
    if (this.currentList === 'scheduled') {
      renderScheduledList(container, { host: plugin, signal });
      return;
    }
    const isArchiveView = shared.getView() === 'archived';
    // The wide layout keeps no narrow tabs, so its rows offer no tab actions or tab states, as in its sidebar.
    const isWide = this.deps.isWide();
    const collapse = search.collapseOver(this.collapse);
    shared.browser.renderHistoryDropdown(container, {
      ...(this.compact && {
        ...sessionPanelOptions(plugin),
        contentExists: (path: string) => navigation.contentExists(path),
        renderSessionsHeaderActions: (header: HTMLElement) => {
          createSessionOptionsMenu(header.createDiv({ cls: 'claudian-session-header-actions' }), plugin);
        },
        showPinnedSection: true,
        showAttentionState: true,
      }),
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
        isCurrent: () => !signal.aborted && this.view?.search === search,
        // Rename can start from a context menu after an outside press hid the menu.
        reveal: () => this.setVisible(true),
      }),
      ...archiveScopeOptions(isArchiveView),
      searchQuery: search.query,
      onAssignConversationToDevice: async (id: string) => {
        await plugin.assignConversationToCurrentDevice(id);
      },
      isGroupCollapsed: (groupKey, defaultCollapsed) => collapse.isCollapsed(groupKey, defaultCollapsed),
      onGroupCollapseChange: (groupKey, collapsed) => collapse.setCollapsed(groupKey, collapsed),
      onStartDraft: async seed => {
        shared.setView('sessions');
        await navigation.startDraft(seed);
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
    if (focusWasInMenu) this.view?.historyButton.focus();
  }
}
