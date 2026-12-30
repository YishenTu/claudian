import { type EventRef, Menu, Notice, setIcon } from 'obsidian';

import type { SessionManagerOrganization, SessionManagerSort } from '@/core/types';
import { AccountUsagePanel } from '@/features/chat/account-usage/AccountUsagePanel';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { ChatFilesSection } from '@/features/chat/session-manager/ChatFilesSection';
import { renderScheduledList } from '@/features/chat/session-manager/ScheduledList';
import {
  createFooterButton,
  createSessionHeaderAction,
  createSessionHeaderMenuAction,
  setControlAvailability,
  setFooterButton,
  showMenuAt,
} from '@/features/chat/session-manager/sessionControls';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import { renderSessionGroupToggleIcon } from '@/features/chat/session-manager/SessionManagerIcons';
import { sessionOrganization, sessionPanelOptions, sessionSort } from '@/features/chat/session-manager/sessionPanelOptions';
import {
  archiveScopeOptions,
  beginInlineRenameNextFrame,
  bindSessionSearchInput,
  IDLE_SEARCH_COMPOSITION,
  SessionListRender,
  type SessionSearchComposition,
  type SessionSurfaceNavigation,
  type SessionSurfaceShared,
} from '@/features/chat/session-manager/SessionSurfaceShared';
import type { ChatTab } from '@/features/chat/tabs/ChatTab';
import {
  cancelScheduledAnimationFrame,
  type ScheduledAnimationFrame,
  scheduleDelayedFrame,
} from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';
import { ToolbarMenu, ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

/** Typing pauses this long before the list filters; a committed IME composition filters at once. */
const SEARCH_DEBOUNCE_MS = 75;

type SessionSearchScrollState = {
  pinnedScrollTop: number;
  sessionScrollTop: number;
};

export interface SessionSidebarDeps {
  plugin: ChatFeatureHost;
  navigation: SessionSurfaceNavigation;
  shared: SessionSurfaceShared;
  /** Whether the wide column shows; a hidden column renders when it shows again. */
  isShown(): boolean;
  /** Whether another tab fits; null while the view has no tabs. */
  canCreateTab(): boolean | null;
  requestNew(): void;
  requestQuickChat(): void;
  /** The chat whose files the column lists. */
  getActiveTab(): Pick<ChatTab, 'chatContext'> | null;
  /** Session presentation settings changed; other views must re-render their lists. */
  notifyOtherViews(): void;
}

/**
 * The wide layout's persistent session column: New/Search/Scheduled/Archive navigation,
 * IME-aware search with outside dismissal, the projects section with its sorting
 * and expansion, session organization, sorting, section and group collapse, pinned
 * Linked content, inline pins, session drag and drop, and the metadata popover.
 */
interface SearchSession {
  query: string;
  /** IME lifecycle of the search field; Escape and rendering wait while it composes. */
  composition: SessionSearchComposition;
  /** List scroll positions to restore when filtering ends. */
  readonly restoreState: SessionSearchScrollState;
  /** Search starts every group and section expanded, matching projects included. */
  readonly collapse: SessionGroupCollapse;
  /** The search field, in the Search control's place for as long as the search lasts. */
  readonly fieldEl: HTMLElement;
  readonly inputEl: HTMLInputElement;
  /** Typed text waiting for the typing pause before it filters the list. */
  removeDismissHandlers?: () => void;
  pendingQuery: ScheduledAnimationFrame | null;
}

/** The column's navigation above the list; it persists across list renders. */
interface SidebarNavigation {
  readonly newControl: HTMLElement;
  readonly quickControl: HTMLElement;
  readonly searchControl: HTMLElement;
  readonly scheduledIcon: HTMLElement;
  readonly scheduledLabel: HTMLElement;
}

export class SessionSidebar {
  private view: { sidebarEl: HTMLElement; surfaceEl: HTMLElement; archiveEl: HTMLElement; themeEvent: EventRef } | null = null;
  /**
   * The navigation and the list host, built by the first wide render, so a column that never shows stays empty.
   * The list renders into its host, so re-rendering keeps the navigation and the search field with its focus.
   */
  private column: { readonly navigation: SidebarNavigation; readonly files: ChatFilesSection; readonly listEl: HTMLElement } | null = null;
  private groupToggleButtonEl: HTMLElement | null = null;

  private readonly list = new SessionListRender();
  private readonly footerMenus = new ToolbarMenuGroup();

  /** The active search; null while the sidebar lists sessions normally. */
  #search: SearchSession | null = null;
  private readonly collapse: SessionGroupCollapse;
  private groupKeys = new Set<string>();

  constructor(private readonly deps: SessionSidebarDeps) {
    this.collapse = new SessionGroupCollapse({ host: deps.plugin });
  }

  /** True while search is composing IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.#search?.composition.phase === 'composing';
  }

  /** Builds the sidebar surface and its footer inside `sidebarEl`; returns the footer. */
  mount(sidebarEl: HTMLElement): HTMLElement {
    const trackEl = sidebarEl.createDiv({ cls: 'claudian-sidebar-surface-track' });
    const surfaceEl = trackEl.createDiv({ cls: 'claudian-session-surface' });
    const themeEvent = this.deps.plugin.app.workspace.on('css-change', () => this.syncThemeBackground());
    const footerEl = sidebarEl.createDiv({ cls: 'claudian-session-sidebar-footer' });
    const archiveEl = createFooterButton(footerEl, 'claudian-session-archive-control');
    setFooterButton(archiveEl, 'archive', t('chat.sessions.archive'));
    archiveEl.setAttribute('aria-pressed', 'false');
    archiveEl.addEventListener('click', () => {
      const { shared } = this.deps;
      shared.setView(shared.getView() === 'archived' ? 'sessions' : 'archived');
    });
    this.mountUsage(footerEl);
    const settingsEl = createFooterButton(footerEl, 'claudian-session-settings-control');
    setFooterButton(settingsEl, 'settings', t('chat.tabNavigation.openSettings'));
    settingsEl.addEventListener('click', () => this.deps.plugin.openSettings());
    this.view = { sidebarEl, surfaceEl, archiveEl, themeEvent };
    this.syncThemeBackground();
    return footerEl;
  }

  /** The panel is wider than the sidebar, which clips its content, so it opens in a layer on the window's body. */
  private mountUsage(footerEl: HTMLElement): void {
    let layerEl: HTMLElement | null = null;
    const menu: ToolbarMenu = new ToolbarMenu(footerEl, {
      anchorCls: 'claudian-session-usage-control',
      buttonCls: 'claudian-session-sidebar-footer-btn',
      menuLabel: t('chat.accountUsage.title'),
      popupRole: 'dialog',
      closeOnSelect: false,
      group: this.footerMenus,
      floatingLayer: () => (layerEl = footerEl.ownerDocument.body.createDiv({ cls: 'claudian-inline-menu-layer' })),
      onOpen: () => panel.open(),
      onEscape: () => panel.back(),
      onClose: () => {
        panel.close();
        layerEl?.remove();
      },
    });
    const panel: AccountUsagePanel = new AccountUsagePanel(menu.menuEl, this.deps.plugin, { kind: 'all' }, () => menu.restoreFocus());
    setFooterButton(menu.buttonEl, 'gauge', t('chat.accountUsage.title'));
  }

  markDirty(): void {
    this.list.invalidate();
  }

  render(): void {
    const surfaceEl = this.view?.surfaceEl;
    if (!surfaceEl || !this.deps.isShown()) return;
    // A peek can reopen after only the active note or the vault's link index changed.
    if (!this.list.dirty) {
      this.refreshFiles();
      return;
    }
    // The list waits for the query a composition commits.
    if (this.#search?.composition.phase === 'composing') return;
    if (this.deps.shared.browser.deferWhileSortingProjects(() => this.render())) return;

    this.deps.shared.profileListRender(() => this.list.render(signal => {
      if (!this.column) {
        this.column = {
          navigation: this.buildNavigation(surfaceEl),
          files: new ChatFilesSection(surfaceEl),
          listEl: surfaceEl.createDiv({ cls: 'claudian-session-surface-list' }),
        };
        this.refreshNewAvailability();
      }
      this.groupToggleButtonEl = null;
      this.syncNavigation();
      this.column.files.render(this.deps.getActiveTab()?.chatContext ?? null);
      this.renderList(this.column.listEl, signal);
    }));
  }

  /** Lists the shown chat's files without rendering the sessions; a hidden column catches up when it renders. */
  refreshFiles(): void {
    if (this.deps.isShown()) this.column?.files.render(this.deps.getActiveTab()?.chatContext ?? null);
  }

  /**
   * Brings the shown column up to date: a stale list renders whole; otherwise only rows whose session status
   * changed are re-presented and group headers patched, unless that status reaches a fold or the recency groups
   * have moved on, which renders the list whole.
   */
  refresh(): void {
    const listEl = this.column?.listEl;
    if (!this.view?.surfaceEl || !this.deps.isShown()) {
      // A hidden column renders when it shows again.
      this.list.invalidate();
      return;
    }
    if (!listEl || this.list.dirty || this.#search?.composition.phase === 'composing') {
      this.list.invalidate();
      this.render();
      return;
    }
    if (this.deps.shared.browser.deferWhileSortingProjects(() => this.refresh())) return;
    this.column?.files.follow(this.deps.getActiveTab()?.chatContext ?? null);
    // Session status does not show among scheduled prompts.
    if (this.deps.shared.getView() === 'scheduled' || this.deps.shared.browser.refreshStatus(listEl)) return;
    this.list.invalidate();
    this.render();
  }

  /** Leaving the wide layout ends search and rendering. */
  leave(): void {
    this.footerMenus.destroy();
    this.closeSearch();
    this.column?.files.clear();
    this.list.cancel();
  }

  /** Backs out of the usage panel or an active search for Escape; returns whether there was one. */
  handleEscape(): boolean {
    if (this.footerMenus.closeOpenMenu('escape')) return true;
    if (!this.#search) return false;
    this.closeSearch();
    return true;
  }

  /** Drops search without rendering or restoring scroll, for a switch to another list. */
  discardSearch(): void {
    this.endSearch();
  }

  refreshNewAvailability(): void {
    const canCreateTab = this.deps.canCreateTab();
    if (canCreateTab === null) return;
    setControlAvailability(this.column?.navigation.newControl ?? null, canCreateTab);
    this.syncQuickChat(canCreateTab);
  }

  dispose(): void {
    if (this.view) this.deps.plugin.app.workspace.offref(this.view.themeEvent);
    this.footerMenus.destroy();
    this.endSearch();
    this.list.cancel();
    this.column?.files.clear();
    this.column = null;
    this.view = null;
  }

  private syncThemeBackground(): void {
    // Themes can scope the navigation token to the left sidebar instead of the document.
    const navigation = this.deps.plugin.app.workspace.containerEl.querySelector<HTMLElement>(
      '.mod-left-split, .workspace-drawer.mod-left',
    );
    const background = navigation?.ownerDocument.defaultView?.getComputedStyle(navigation)
      .getPropertyValue('--nav-item-background-active').trim() ?? '';
    this.view?.sidebarEl.setCssProps({ '--claudian-session-background-active': background });
  }

  private renderList(container: HTMLElement, signal: AbortSignal): void {
    const { navigation, plugin, shared } = this.deps;
    if (shared.getView() === 'scheduled') {
      renderScheduledList(container, { host: plugin, signal });
      return;
    }
    const isArchiveView = shared.getView() === 'archived';
    shared.browser.renderHistoryDropdown(container, {
      ...sessionPanelOptions(plugin),
      onSelectConversation: (id) => navigation.openConversation(id),
      getConversationStatus: (id) => navigation.getConversationStatus(id),
      onRerender: () => shared.rerender(),
      preserveListState: true,
      // The sidebar stylesheet scrolls Pinned, Projects, and Sessions separately.
      scrollLayout: 'sections',
      showInlinePinAction: true,
      showQuickChatMark: plugin.settings.enableExperimentalChat,
      onRequestInlineRename: (request) => {
        if (this.#search) {
          this.closeSearch();
        }
        beginInlineRenameNextFrame(container, request);
      },
      ...archiveScopeOptions(isArchiveView),
      onAssignConversationToDevice: async (id: string) => {
        await plugin.assignConversationToCurrentDevice(id);
      },
      contentExists: (contentPath: string) => navigation.contentExists(contentPath),
      searchQuery: this.#search?.query,
      showAttentionState: !isArchiveView,
      showPinnedSection: !isArchiveView,
      showArchivedSection: isArchiveView,
      renderSessionsHeaderActions: header => this.buildSessionsHeaderActions(header),
      isGroupCollapsed: (groupKey: string, defaultCollapsed?: boolean) => (
        this.getDisplayedCollapse().isCollapsed(groupKey, defaultCollapsed)
      ),
      onGroupCollapseChange: (groupKey: string, collapsed: boolean) => {
        this.getDisplayedCollapse().setCollapsed(groupKey, collapsed);
        this.updateGroupToggleButton();
      },
      onGroupKeysChange: (groupKeys: readonly string[]) => {
        this.groupKeys = new Set(groupKeys);
      },
      onSetLinkedContentPinned: (contentPath: string, isPinned: boolean) => (
        plugin.setLinkedContentPinned(contentPath, isPinned)
      ),
      onStartLinkedContentConversation: (contentPath: string) => {
        shared.setView('sessions');
        return navigation.startLinkedContentConversation(contentPath);
      },
      onStartProjectConversation: (projectId: string) => {
        shared.setView('sessions');
        return navigation.startProjectConversation(projectId);
      },
      signal,
    });
  }

  private buildNavigation(surfaceEl: HTMLElement): SidebarNavigation {
    const { shared } = this.deps;
    const newRowEl = surfaceEl.createDiv({ cls: 'claudian-session-new-row' });
    const createNavControl = (
      cls: string,
      icon: string,
      label: string,
      action: () => void,
      parts: { icon: string; label: string; parentEl?: HTMLElement } = { icon: 'claudian-session-nav-icon', label: 'claudian-session-nav-label' },
    ): { control: HTMLElement; iconEl: HTMLElement; labelEl: HTMLElement } => {
      const control = (parts.parentEl ?? surfaceEl).createDiv({ cls });
      control.setAttribute('role', 'button');
      control.setAttribute('tabindex', '0');
      const iconEl = control.createSpan({ cls: parts.icon });
      setIcon(iconEl, icon);
      const labelEl = control.createSpan({ cls: parts.label, text: label });
      control.addEventListener('click', action);
      control.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        action();
      });
      return { control, iconEl, labelEl };
    };

    const newControl = createNavControl('claudian-session-new-control', 'square-pen', t('chat.sessions.new'), () => {
      shared.setView('sessions');
      this.deps.requestNew();
    }, { icon: 'claudian-session-new-icon', label: 'claudian-session-new-label', parentEl: newRowEl });
    const quickControl = newRowEl.createEl('button', {
      cls: 'claudian-session-quick-chat', attr: { type: 'button', 'aria-label': t('chat.context.quickChat') },
    });
    setIcon(quickControl, 'feather');
    quickControl.addEventListener('click', () => {
      shared.setView('sessions');
      this.deps.requestQuickChat();
    });
    const searchControl = createNavControl(
      'claudian-session-search-control',
      'search',
      t('chat.sessions.searchAction'),
      () => {
        // Search covers sessions, active or archived.
        if (shared.getView() === 'scheduled') shared.setView('sessions');
        this.activateSearch();
      },
    );
    const scheduledControl = createNavControl(
      'claudian-session-scheduled-control',
      'calendar-clock',
      t('chat.scheduled.title'),
      () => shared.setView(shared.getView() === 'scheduled' ? 'sessions' : 'scheduled'),
    );
    return {
      newControl: newControl.control,
      quickControl,
      searchControl: searchControl.control,
      scheduledIcon: scheduledControl.iconEl,
      scheduledLabel: scheduledControl.labelEl,
    };
  }

  /** Labels the navigation for the list on show: the control that opened it leads back to the sessions. */
  private syncNavigation(): void {
    const navigation = this.column?.navigation;
    if (!navigation) return;
    this.syncQuickChat(this.deps.canCreateTab() ?? true);
    const view = this.deps.shared.getView();
    const isArchiveView = view === 'archived';
    const isScheduledView = view === 'scheduled';
    navigation.scheduledIcon.empty();
    setIcon(navigation.scheduledIcon, isScheduledView ? 'arrow-left' : 'calendar-clock');
    navigation.scheduledLabel.setText(isScheduledView ? t('chat.sessions.title') : t('chat.scheduled.title'));
    this.view?.archiveEl.setAttribute('aria-pressed', String(isArchiveView));
    const search = this.#search;
    if (search) {
      const label = t(isArchiveView ? 'chat.sessions.searchArchived' : 'chat.sessions.search');
      search.inputEl.setAttribute('placeholder', label);
      search.inputEl.setAttribute('aria-label', label);
    }
  }

  /** Quick Chat is only a choice while New starts something else. */
  private syncQuickChat(canCreateTab: boolean): void {
    if (this.column) this.column.navigation.quickControl.hidden = !canCreateTab || !this.deps.plugin.settings.enableExperimentalChat;
  }

  private buildSessionsHeaderActions(header: HTMLElement): void {
    const actions = header.createDiv({ cls: 'claudian-session-header-actions' });
    createSessionHeaderMenuAction(
      actions,
      'ellipsis',
      t('chat.sessions.options.label'),
      (anchor, event) => this.showOptionsMenu(anchor, event),
    );
    if (sessionOrganization(this.deps.plugin) === 'linked-content' && this.groupKeys.size > 0) {
      const allCollapsed = this.areAllGroupsCollapsed();
      this.groupToggleButtonEl = createSessionHeaderAction(
        actions,
        icon => renderSessionGroupToggleIcon(icon, allCollapsed ? 'expand' : 'collapse'),
        t(allCollapsed ? 'chat.sessions.options.expandGroups' : 'chat.sessions.options.collapseGroups'),
        () => this.toggleAllGroups(),
      );
    }
  }

  private activateSearch(): void {
    if (this.#search) {
      this.focusSearchInput();
      return;
    }
    const searchControl = this.column?.navigation.searchControl;
    const surfaceEl = searchControl?.parentElement;
    if (!searchControl || !surfaceEl) return;

    const fieldEl = surfaceEl.createDiv({ cls: 'claudian-session-search-field' });
    const searchIcon = fieldEl.createSpan({ cls: 'claudian-session-nav-icon' });
    setIcon(searchIcon, 'search');
    const inputEl = fieldEl.createEl('input', {
      cls: 'claudian-session-search-input',
      attr: { type: 'search', autocomplete: 'off' },
    });
    const search: SearchSession = {
      collapse: new SessionGroupCollapse({ projectsStartExpanded: true }),
      composition: IDLE_SEARCH_COMPOSITION,
      fieldEl,
      inputEl,
      pendingQuery: null,
      query: '',
      restoreState: this.captureSearchScrollState(),
    };
    bindSessionSearchInput(inputEl, search, query => this.scheduleSearchQuery(search, query));
    inputEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (search.composition.phase === 'composing' || event.isComposing) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      this.closeSearch();
    });
    this.#search = search;
    this.syncNavigation();
    // An empty query lists what the column already shows, so only the control changes.
    searchControl.replaceWith(fieldEl);
    this.focusSearchInput();
    this.scheduleSearchDismissHandlers(search);
  }

  /** Filters once typing pauses; a committed composition filters at once. */
  private scheduleSearchQuery(search: SearchSession, query: string): void {
    if (search.pendingQuery) cancelScheduledAnimationFrame(search.pendingQuery);
    search.pendingQuery = null;
    if (search.composition.phase === 'committed') {
      this.updateSearchQuery(query);
      return;
    }
    search.pendingQuery = scheduleDelayedFrame(() => {
      search.pendingQuery = null;
      if (this.#search === search) this.updateSearchQuery(query);
    }, SEARCH_DEBOUNCE_MS, search.inputEl.ownerDocument.defaultView);
  }

  private updateSearchQuery(query: string): void {
    const search = this.#search;
    if (!search) return;
    const wasFiltering = this.isSearchFiltering();
    search.query = query;
    this.list.invalidate();
    this.render();
    if (wasFiltering && !this.isSearchFiltering()) {
      this.restoreSearchScrollState();
    }
  }

  private closeSearch(): void {
    const search = this.#search;
    if (!search) return;

    const wasFiltering = this.isSearchFiltering();
    this.endSearch();
    if (wasFiltering) {
      this.list.invalidate();
      this.render();
    }
    this.restoreSearchScrollState(search.restoreState);
  }

  /** Ends any search and returns the Search control to its place, without rendering the list. */
  private endSearch(): void {
    const search = this.#search;
    if (!search) return;
    search.removeDismissHandlers?.();
    if (search.pendingQuery) cancelScheduledAnimationFrame(search.pendingQuery);
    search.pendingQuery = null;
    this.#search = null;
    const searchControl = this.column?.navigation.searchControl;
    if (searchControl && search.fieldEl.isConnected) search.fieldEl.replaceWith(searchControl);
    else search.fieldEl.remove();
  }

  private focusSearchInput(): void {
    const input = this.#search?.inputEl;
    if (!input) return;
    input.focus();
    input.setSelectionRange?.(input.value.length, input.value.length);
  }

  private scheduleSearchDismissHandlers(search: SearchSession): void {
    queueMicrotask(() => {
      if (this.#search !== search) return;
      const ownerDocument = search.inputEl.ownerDocument;
      const ownerWindow = ownerDocument.defaultView;
      let pointerDownOutsideSearch = false;
      const isOutsideSearch = (event: Event): boolean => {
        const searchField = this.#search?.fieldEl;
        const target = event.target;
        return !searchField || !target || !searchField.contains(target as Node);
      };
      const handlePointerDown = (event: Event): void => {
        pointerDownOutsideSearch = isOutsideSearch(event);
      };
      const handleFocusIn = (event: Event): void => {
        if (!pointerDownOutsideSearch && isOutsideSearch(event)) {
          this.closeSearch();
        }
      };
      const handleClick = (event: Event): void => {
        const shouldDismiss = isOutsideSearch(event);
        pointerDownOutsideSearch = false;
        if (shouldDismiss) {
          queueMicrotask(() => this.closeSearch());
        }
      };
      const handlePointerCancel = (): void => {
        pointerDownOutsideSearch = false;
      };
      const handleKeyDown = (): void => {
        pointerDownOutsideSearch = false;
      };
      const handleWindowBlur = (): void => this.closeSearch();

      ownerDocument.addEventListener('pointerdown', handlePointerDown, true);
      ownerDocument.addEventListener('pointercancel', handlePointerCancel, true);
      ownerDocument.addEventListener('keydown', handleKeyDown, true);
      ownerDocument.addEventListener('focusin', handleFocusIn, true);
      ownerDocument.addEventListener('click', handleClick, true);
      ownerWindow?.addEventListener?.('blur', handleWindowBlur);
      search.removeDismissHandlers = () => {
        ownerDocument.removeEventListener('pointerdown', handlePointerDown, true);
        ownerDocument.removeEventListener('pointercancel', handlePointerCancel, true);
        ownerDocument.removeEventListener('keydown', handleKeyDown, true);
        ownerDocument.removeEventListener('focusin', handleFocusIn, true);
        ownerDocument.removeEventListener('click', handleClick, true);
        ownerWindow?.removeEventListener?.('blur', handleWindowBlur);
      };
    });
  }

  private findScrollLists(): { pinnedList: HTMLElement | null; sessionList: HTMLElement | null } {
    const list = this.view?.sidebarEl.querySelector<HTMLElement>('.claudian-history-list') ?? null;
    const sessionList = list?.querySelector<HTMLElement>('.claudian-session-list-items') ?? list;
    const pinnedSection = list?.querySelector<HTMLElement>('.claudian-history-section--pinned');
    const pinnedList = pinnedSection?.querySelector<HTMLElement>(
      '.claudian-history-section-items',
    ) ?? null;
    return { pinnedList, sessionList };
  }

  private captureSearchScrollState(): SessionSearchScrollState {
    const { pinnedList, sessionList } = this.findScrollLists();
    return {
      pinnedScrollTop: pinnedList?.scrollTop ?? 0,
      sessionScrollTop: sessionList?.scrollTop ?? 0,
    };
  }

  private restoreSearchScrollState(state = this.#search?.restoreState): void {
    if (!state) return;

    const { pinnedList, sessionList } = this.findScrollLists();
    if (sessionList) sessionList.scrollTop = state.sessionScrollTop;
    if (pinnedList) pinnedList.scrollTop = state.pinnedScrollTop;
  }

  private isSearchFiltering(): boolean {
    return (this.#search?.query.trim().length ?? 0) > 0;
  }

  private getDisplayedCollapse(): SessionGroupCollapse {
    const search = this.#search;
    return search && this.isSearchFiltering() ? search.collapse : this.collapse;
  }

  private areAllGroupsCollapsed(): boolean {
    const collapse = this.getDisplayedCollapse();
    return this.groupKeys.size > 0
      && [...this.groupKeys].every(groupKey => collapse.isCollapsed(groupKey));
  }

  private updateGroupToggleButton(): void {
    const button = this.groupToggleButtonEl;
    if (!button) return;

    const allCollapsed = this.areAllGroupsCollapsed();
    button.setAttribute('aria-label', t(allCollapsed ? 'chat.sessions.options.expandGroups' : 'chat.sessions.options.collapseGroups'));
    const icon = button.querySelector<HTMLElement>('.claudian-session-header-icon');
    if (icon) {
      renderSessionGroupToggleIcon(icon, allCollapsed ? 'expand' : 'collapse');
    }
  }

  private toggleAllGroups(): void {
    if (this.groupKeys.size === 0) return;

    const collapse = this.getDisplayedCollapse();
    const shouldExpand = this.areAllGroupsCollapsed();
    for (const groupKey of this.groupKeys) {
      collapse.setCollapsed(groupKey, !shouldExpand);
    }
    this.refreshPresentation();
  }

  private showOptionsMenu(anchor: HTMLElement, event?: MouseEvent): Menu {
    const menu = new Menu().setUseNativeMenu(false);
    const organization = sessionOrganization(this.deps.plugin);
    const sort = sessionSort(this.deps.plugin);

    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.organize'))
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.oneList'))
      .setChecked(organization === 'list')
      .onClick(() => this.setOrganization('list')));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.byLinkedContent'))
      .setChecked(organization === 'linked-content')
      .onClick(() => this.setOrganization('linked-content')));
    menu.addSeparator();
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.sortBy'))
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.lastActivity'))
      .setChecked(sort === 'last-updated')
      .onClick(() => this.setSort('last-updated')));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.created'))
      .setChecked(sort === 'created')
      .onClick(() => this.setSort('created')));

    showMenuAt(menu, anchor, event);
    return menu;
  }

  private setOrganization(organization: SessionManagerOrganization): void {
    void this.deps.plugin.mutateSettings((settings) => {
      settings.sessionManagerOrganization = organization;
    })
      .catch(() => new Notice(t('chat.sessions.errors.organize')));
  }

  private setSort(sort: SessionManagerSort): void {
    void this.deps.plugin.mutateSettings((settings) => {
      settings.sessionManagerSort = sort;
    })
      .catch(() => new Notice(t('chat.sessions.errors.sort')));
  }

  private refreshPresentation(): void {
    this.list.invalidate();
    this.render();
    this.deps.notifyOtherViews();
  }
}
