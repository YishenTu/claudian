import { type EventRef, Menu, Notice, setIcon, TFile } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta, SessionManagerOrganization, SessionManagerSort } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getObsidianLanguage } from '@/features/chat/session-manager/ProvisionalNoteNames';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import { renderSessionGroupToggleIcon } from '@/features/chat/session-manager/SessionManagerIcons';
import {
  archiveScopeOptions,
  beginInlineRenameNextFrame,
  bindSessionSearchInput,
  createSessionHeaderAction,
  createSessionHeaderMenuAction,
  IDLE_SEARCH_COMPOSITION,
  type SessionSearchComposition,
  type SessionSurfaceNavigation,
  type SessionSurfaceShared,
  setControlAvailability,
  showMenuAt,
} from '@/features/chat/session-manager/SessionSurfaceShared';
import {
  cancelScheduledAnimationFrame,
  type ScheduledAnimationFrame,
  scheduleDelayedFrame,
} from '@/features/chat/utils/animationFrame';

/** Typing pauses this long before the list filters; a committed IME composition filters at once. */
const SEARCH_DEBOUNCE_MS = 75;

type SessionSearchScrollState = {
  pinnedScrollTop: number;
  sessionScrollTop: number;
};

export interface SessionSidebarDeps {
  plugin: ChatFeatureHost;
  navigation: Omit<SessionSurfaceNavigation, 'openConversation'>;
  shared: SessionSurfaceShared;
  isWide(): boolean;
  /** Whether another tab fits; null while the view has no tabs. */
  canCreateTab(): boolean | null;
  requestNew(): void;
  /** Session presentation settings changed; other views must re-render their lists. */
  notifyOtherViews(): void;
}

/**
 * The wide layout's persistent session column: New/Search/Archive navigation,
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
  pendingQuery: ScheduledAnimationFrame | null;
}

/** The column's navigation above the list; it persists across list renders. */
interface SidebarNavigation {
  readonly newControl: HTMLElement;
  readonly searchControl: HTMLElement;
  readonly archiveIcon: HTMLElement;
  readonly archiveLabel: HTMLElement;
}

export class SessionSidebar {
  private sidebarEl: HTMLElement | null = null;
  private surfaceEl: HTMLElement | null = null;
  /**
   * The navigation and the list host, built by the first wide render, so a column that never shows stays empty.
   * The list renders into its host, so re-rendering keeps the navigation and the search field with its focus.
   */
  private column: { readonly navigation: SidebarNavigation; readonly listEl: HTMLElement } | null = null;
  private groupToggleButtonEl: HTMLElement | null = null;
  private themeEvent: EventRef | null = null;

  private renderAbortController: AbortController | null = null;
  private dirty = true;

  /** The active search; null while the sidebar lists sessions normally. */
  #search: SearchSession | null = null;
  private searchDismissCleanup: (() => void) | null = null;
  private readonly collapse: SessionGroupCollapse;
  private groupKeys = new Set<string>();

  constructor(private readonly deps: SessionSidebarDeps) {
    this.collapse = new SessionGroupCollapse({ host: deps.plugin });
  }

  /** True while search is composing IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.#search?.composition.phase === 'composing';
  }

  /** Builds the sidebar surface inside `sidebarEl`. */
  mount(sidebarEl: HTMLElement): void {
    this.sidebarEl = sidebarEl;
    const trackEl = sidebarEl.createDiv({ cls: 'claudian-sidebar-surface-track' });
    this.surfaceEl = trackEl.createDiv({ cls: 'claudian-session-surface' });
    this.syncThemeBackground();
    this.themeEvent = this.deps.plugin.app.workspace.on('css-change', () => this.syncThemeBackground());
  }

  markDirty(): void {
    this.dirty = true;
  }

  render(): void {
    const surfaceEl = this.surfaceEl;
    if (!surfaceEl || !this.dirty || !this.deps.isWide()) return;
    // The list waits for the query a composition commits.
    if (this.#search?.composition.phase === 'composing') return;
    if (this.deps.shared.browser.deferWhileSortingProjects(() => this.render())) return;

    this.cancelRendering();
    const abortController = new AbortController();
    this.renderAbortController = abortController;

    this.deps.shared.profileListRender(() => {
      if (!this.column) {
        this.column = {
          navigation: this.buildNavigation(surfaceEl),
          listEl: surfaceEl.createDiv({ cls: 'claudian-session-surface-list' }),
        };
        this.refreshNewAvailability();
      }
      this.groupToggleButtonEl = null;
      this.syncNavigation();
      this.renderList(this.column.listEl, abortController.signal);
      this.dirty = false;
    });
  }

  /**
   * Brings the shown column up to date: a stale list renders whole; otherwise only rows whose session status
   * changed are re-presented and group headers patched, unless that status reaches a fold or the recency groups
   * have moved on, which renders the list whole.
   */
  refresh(): void {
    const listEl = this.column?.listEl;
    if (!this.surfaceEl || !this.deps.isWide()) {
      // A hidden column renders when it shows again.
      this.dirty = true;
      return;
    }
    if (!listEl || this.dirty || this.#search?.composition.phase === 'composing') {
      this.dirty = true;
      this.render();
      return;
    }
    if (this.deps.shared.browser.deferWhileSortingProjects(() => this.refresh())) return;
    if (this.deps.shared.browser.refreshStatus(listEl)) return;
    this.dirty = true;
    this.render();
  }

  /** Leaving the wide layout ends search and rendering. */
  leave(): void {
    this.closeSearch();
    this.cancelRendering();
  }

  /** Closes an active search for Escape; returns whether there was one. */
  dismissSearch(): boolean {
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
  }

  dispose(): void {
    if (this.themeEvent) {
      this.deps.plugin.app.workspace.offref(this.themeEvent);
      this.themeEvent = null;
    }
    this.endSearch();
    this.cancelRendering();
  }

  private syncThemeBackground(): void {
    // Themes can scope the navigation token to the left sidebar instead of the document.
    const navigation = this.deps.plugin.app.workspace.containerEl.querySelector<HTMLElement>(
      '.mod-left-split, .workspace-drawer.mod-left',
    );
    const background = navigation?.ownerDocument.defaultView?.getComputedStyle(navigation)
      .getPropertyValue('--nav-item-background-active').trim() ?? '';
    this.sidebarEl?.setCssProps({ '--claudian-session-background-active': background });
  }

  private renderList(container: HTMLElement, signal: AbortSignal): void {
    const { navigation, plugin, shared } = this.deps;
    const isArchiveView = shared.isArchiveView();
    const organization = this.getOrganization();
    shared.browser.renderHistoryDropdown(container, {
      onSelectConversation: (id) => navigation.openSessionConversation(id),
      getConversationStatus: (id) => navigation.getConversationStatus(id),
      onRerender: () => shared.rerender(),
      showOpenStateLabels: false,
      showOpenStateActions: false,
      preserveListState: true,
      // The sidebar stylesheet scrolls Pinned, Projects, and Sessions separately.
      scrollLayout: 'sections',
      showInlinePinAction: true,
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
      organization,
      groupByRecency: organization === 'list',
      sort: this.getSort(),
      language: getObsidianLanguage(plugin.settings.locale),
      contentExists: (contentPath: string) => navigation.contentExists(contentPath),
      contentIsNote: (contentPath: string) => this.contentIsNote(contentPath),
      searchQuery: this.#search?.query,
      showMetadataPopover: true,
      showLineageFolds: true,
      showAttentionState: !isArchiveView,
      showPinnedSection: !isArchiveView,
      pinnedLinkedContentPaths: new Set(plugin.settings.pinnedLinkedContentPaths ?? []),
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
        shared.setArchiveView(false);
        return navigation.startLinkedContentConversation(contentPath);
      },
      onStartProjectConversation: (projectId: string) => {
        shared.setArchiveView(false);
        return navigation.startProjectConversation(projectId);
      },
      getProviderIcon: (conversation: ConversationMeta) => {
        try {
          return ProviderRegistry
            .getChatUIConfig(conversation.providerId)
            .getProviderIcon?.();
        } catch {
          return undefined;
        }
      },
      getModelLabel: (conversation: ConversationMeta) => this.getModelLabel(conversation),
      signal,
    });
  }

  private buildNavigation(surfaceEl: HTMLElement): SidebarNavigation {
    const { shared } = this.deps;
    const createNavControl = (
      cls: string,
      icon: string,
      label: string,
      action: () => void,
      parts: { icon: string; label: string } = { icon: 'claudian-session-nav-icon', label: 'claudian-session-nav-label' },
    ): { control: HTMLElement; iconEl: HTMLElement; labelEl: HTMLElement } => {
      const control = surfaceEl.createDiv({ cls });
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

    const newControl = createNavControl('claudian-session-new-control', 'square-pen', 'New', () => {
      shared.setArchiveView(false);
      this.deps.requestNew();
    }, { icon: 'claudian-session-new-icon', label: 'claudian-session-new-label' });
    const searchControl = createNavControl(
      'claudian-session-search-control',
      'search',
      'Search',
      () => this.activateSearch(),
    );
    const archiveControl = createNavControl(
      'claudian-session-archive-control',
      'archive',
      'Archive',
      () => shared.setArchiveView(!shared.isArchiveView()),
    );
    return {
      newControl: newControl.control,
      searchControl: searchControl.control,
      archiveIcon: archiveControl.iconEl,
      archiveLabel: archiveControl.labelEl,
    };
  }

  /** Labels the navigation for the archive view the list renders. */
  private syncNavigation(): void {
    const navigation = this.column?.navigation;
    if (!navigation) return;
    const isArchiveView = this.deps.shared.isArchiveView();
    navigation.archiveIcon.empty();
    setIcon(navigation.archiveIcon, isArchiveView ? 'arrow-left' : 'archive');
    navigation.archiveLabel.setText(isArchiveView ? 'Sessions' : 'Archive');
    const search = this.#search;
    if (search) {
      const label = isArchiveView ? 'Search archived sessions' : 'Search sessions';
      search.inputEl.setAttribute('placeholder', label);
      search.inputEl.setAttribute('aria-label', label);
    }
  }

  private buildSessionsHeaderActions(header: HTMLElement): void {
    const actions = header.createDiv({ cls: 'claudian-session-header-actions' });
    createSessionHeaderMenuAction(
      actions,
      'ellipsis',
      'Session options',
      (anchor, event) => this.showOptionsMenu(anchor, event),
    );
    if (this.getOrganization() === 'linked-content' && this.groupKeys.size > 0) {
      const allCollapsed = this.areAllGroupsCollapsed();
      this.groupToggleButtonEl = createSessionHeaderAction(
        actions,
        icon => renderSessionGroupToggleIcon(icon, allCollapsed ? 'expand' : 'collapse'),
        allCollapsed ? 'Expand all groups' : 'Collapse all groups',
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
    this.scheduleSearchDismissHandlers();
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
    this.dirty = true;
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
      this.dirty = true;
      this.render();
    }
    this.restoreSearchScrollState(search.restoreState);
  }

  /** Ends any search and returns the Search control to its place, without rendering the list. */
  private endSearch(): void {
    this.clearSearchDismissHandlers();
    const search = this.#search;
    if (!search) return;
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

  private scheduleSearchDismissHandlers(): void {
    queueMicrotask(() => {
      const search = this.#search;
      if (!search) return;

      this.clearSearchDismissHandlers();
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
      this.searchDismissCleanup = () => {
        ownerDocument.removeEventListener('pointerdown', handlePointerDown, true);
        ownerDocument.removeEventListener('pointercancel', handlePointerCancel, true);
        ownerDocument.removeEventListener('keydown', handleKeyDown, true);
        ownerDocument.removeEventListener('focusin', handleFocusIn, true);
        ownerDocument.removeEventListener('click', handleClick, true);
        ownerWindow?.removeEventListener?.('blur', handleWindowBlur);
      };
    });
  }

  private clearSearchDismissHandlers(): void {
    this.searchDismissCleanup?.();
    this.searchDismissCleanup = null;
  }

  private findScrollLists(): { pinnedList: HTMLElement | null; sessionList: HTMLElement | null } {
    const list = this.sidebarEl?.querySelector<HTMLElement>('.claudian-history-list') ?? null;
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

  private getModelLabel(conversation: ConversationMeta): string {
    const selectedModel = typeof conversation.selectedModel === 'string'
      ? conversation.selectedModel.trim()
      : '';
    if (!selectedModel) return '';

    try {
      return ProviderRegistry
        .getChatUIConfig(conversation.providerId)
        .getModelOptions(this.deps.plugin.settings)
        .find(option => option.value === selectedModel)
        ?.label ?? selectedModel;
    } catch {
      return selectedModel;
    }
  }

  private contentIsNote(contentPath: string): boolean {
    const target = this.deps.plugin.app.vault.getAbstractFileByPath(contentPath);
    return target instanceof TFile && target.extension.toLocaleLowerCase() === 'md';
  }

  private getOrganization(): SessionManagerOrganization {
    return this.deps.plugin.settings.sessionManagerOrganization === 'linked-content'
      ? 'linked-content'
      : 'list';
  }

  private getSort(): SessionManagerSort {
    const sort = this.deps.plugin.settings.sessionManagerSort;
    return sort === 'created' ? sort : 'last-updated';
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
    button.setAttribute('aria-label', allCollapsed ? 'Expand all groups' : 'Collapse all groups');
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
    const organization = this.getOrganization();
    const sort = this.getSort();

    menu.addItem(item => item
      .setTitle('Organize sessions')
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle('In one list')
      .setChecked(organization === 'list')
      .onClick(() => this.setOrganization('list')));
    menu.addItem(item => item
      .setTitle('By linked content')
      .setChecked(organization === 'linked-content')
      .onClick(() => this.setOrganization('linked-content')));
    menu.addSeparator();
    menu.addItem(item => item
      .setTitle('Sort sessions by')
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle('Last activity')
      .setChecked(sort === 'last-updated')
      .onClick(() => this.setSort('last-updated')));
    menu.addItem(item => item
      .setTitle('Created')
      .setChecked(sort === 'created')
      .onClick(() => this.setSort('created')));

    showMenuAt(menu, anchor, event);
    return menu;
  }

  private setOrganization(organization: SessionManagerOrganization): void {
    void this.deps.plugin.mutateSettings((settings) => {
      settings.sessionManagerOrganization = organization;
    })
      .catch(() => new Notice('Failed to update session organization'));
  }

  private setSort(sort: SessionManagerSort): void {
    void this.deps.plugin.mutateSettings((settings) => {
      settings.sessionManagerSort = sort;
    })
      .catch(() => new Notice('Failed to update session sorting'));
  }

  private refreshPresentation(): void {
    this.dirty = true;
    this.render();
    this.deps.notifyOtherViews();
  }

  private cancelRendering(): void {
    this.renderAbortController?.abort();
    this.renderAbortController = null;
  }
}
