import type { TFile, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import { ItemView, Notice, Scope, setIcon } from 'obsidian';

import { StartupProfiler } from '@/core/performance/StartupProfiler';
import { getHiddenCommandSet } from '@/core/providers/commands/hiddenCommands';
import { DEFAULT_CHAT_PROVIDER_ID, type ProviderId } from '@/core/providers/types';
import { type RoleRecord, VIEW_TYPE_CLAUDIAN } from '@/core/types';
import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import { openEditRoleModal } from '@/features/chat/roles/roleActions';
import { SessionManagerSurface, setControlAvailability } from '@/features/chat/session-manager/SessionManagerSurface';
import { SessionNavigation } from '@/features/chat/session-manager/SessionNavigation';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionSelectedModel, getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';
import type { ChatTab } from '@/features/chat/tabs/ChatTab';
import { inheritedDraftSeed } from '@/features/chat/tabs/draftSeed';
import { TabWorkspaceLifecycle } from '@/features/chat/tabs/persistence/TabWorkspaceLifecycle';
import { TabBar } from '@/features/chat/tabs/TabBar';
import { TabCloseUndo } from '@/features/chat/tabs/TabCloseUndo';
import {
  cancelSelectedDestinationTurn,
  handleComposerMenuKeydown,
  sendTabInputMessageFromExplicitEnterShortcut,
} from '@/features/chat/tabs/TabInputEvents';
import { TabManager } from '@/features/chat/tabs/TabManager';
import type { AssembledTabRuntime, DraftSeed, TabLayoutPolicy } from '@/features/chat/tabs/types';
import { UnifiedLauncherModal } from '@/features/chat/ui/UnifiedLauncherModal';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { ChatPresentationPlacement } from '@/features/chat/view/ChatPresentationPlacement';
import { DualPaneLayout, type DualPaneLayoutElements } from '@/features/chat/view/DualPaneLayout';
import { WorkbenchDrawer } from '@/features/chat/view/WorkbenchDrawer';
import type { ZenModeSlots, ZenModeSource, ZenPresentationPort } from '@/features/chat/zen/types';
import { t } from '@/i18n/i18n';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

type LoadableView = {
  containerEl?: HTMLElement;
  load: () => Promise<void> | void;
};

export class ClaudianView extends ItemView implements ZenModeSource {
  private plugin: ChatFeatureHost;

  // Tab management
  private tabManager: TabManager | null = null;
  private tabBar: TabBar | null = null;
  private tabBarContainerEl: HTMLElement | null = null;
  private tabContentEl: HTMLElement | null = null;
  private newTabButtonEl: HTMLElement | null = null;
  private tabCloseUndo: TabCloseUndo | null = null;
  private viewContainerEl: HTMLElement | null = null;
  private readonly mentionDataProvider: VaultMentionDataProvider;
  private releaseMentionCacheEvents: (() => void) | null = null;

  // Zen mode source; placement stays with this view's presentation owner.
  private zenPresentationListeners = new Set<() => void>();
  private zenSourceRegistration: (() => void) | null = null;

  // Debouncing for tab bar updates
  private pendingTabBarUpdate: ScheduledAnimationFrame | null = null;
  private readonly tabWorkspace: TabWorkspaceLifecycle;
  private readonly sessionNavigation: SessionNavigation;
  private readonly sessions: SessionManagerSurface;
  private readonly layout: DualPaneLayout;
  private readonly presentation: ChatPresentationPlacement;
  private readonly workbench: WorkbenchDrawer;

  constructor(leaf: WorkspaceLeaf, plugin: ChatFeatureHost) {
    super(leaf);
    this.plugin = plugin;
    this.mentionDataProvider = new VaultMentionDataProvider(plugin.app);
    this.tabWorkspace = this.createTabWorkspace();
    this.sessionNavigation = new SessionNavigation({
      plugin,
      view: this,
      getTabManager: () => this.tabManager,
    });
    this.sessions = new SessionManagerSurface({
      plugin,
      navigation: {
        getConversationStatus: id => this.sessionNavigation.getConversationStatus(id),
        openConversation: async (id, options) => {
          await this.tabManager?.openConversation(id, options);
        },
        openSessionConversation: async (id) => {
          await this.tabManager?.viewerSlot.show(id);
        },
        startLinkedContentConversation: async (contentPath) => {
          if (!this.tabManager) throw new Error('Chat tabs are unavailable');
          await this.tabManager.viewerSlot.startDraft({ linkedContentPath: contentPath });
        },
        startProjectConversation: async (projectId) => {
          const tabManager = this.tabManager;
          if (!tabManager) throw new Error('Chat tabs are unavailable');
          if (this.layout.isWide) {
            await tabManager.viewerSlot.startDraft({ projectId });
            return;
          }
          // Compact: the active tab starts a new conversation, as New does there, and its draft joins the project.
          await tabManager.createNewConversation({ projectId });
        },
        contentExists: contentPath => this.sessionNavigation.contentExists(contentPath),
      },
      getActiveTab: () => this.getActiveTab(),
      isWide: () => this.layout.isWide,
      canCreateTab: () => this.tabManager?.canCreateTab() ?? null,
      requestNew: () => this.requestDualNew(),
      notifyOtherViews: () => this.notifyOtherViews(),
    });
    this.layout = new DualPaneLayout({
      getSettings: () => this.plugin.settings,
      onWideChanged: () => {
        this.tabCloseUndo?.hide();
        this.presentation.updateChip();
        this.updateTabBarVisibility();
      },
      onEnterWide: () => {
        this.sessions.enterWide();
        // Restore enters wide itself; afterwards entering wide unloads the narrow tabs.
        if (!this.tabWorkspace.isReady) return;
        void this.tabManager?.viewerSlot.enter()
          .catch(() => new Notice(t('chat.tabNavigation.showWideFailed')));
      },
      renderSidebar: () => this.sessions.renderSidebar(),
      onLeaveWideRequested: () => this.sessions.leaveWide(),
      releaseViewerSlot: () => this.tabManager?.viewerSlot.release(),
    });
    this.presentation = new ChatPresentationPlacement({
      getActiveTab: () => this.getActiveTab(),
      isWide: () => this.layout.isWide,
      getTabCount: () => this.tabManager?.getTabCount() ?? null,
    });
    this.workbench = new WorkbenchDrawer({
      plugin,
      getTabManager: () => this.tabManager,
      getActiveTab: () => this.tabManager?.getActiveTab() ?? null,
      openUnifiedPicker: sourceTab => this.openUnifiedPicker(sourceTab),
      openRoleEditor: role => this.openRoleEditor(role),
      requestNewTab: () => this.requestNewTab(),
      requestCloseTab: tabId => { void this.closeWorkbenchTab(tabId); },
      onOpenChanged: (_isOpen, persist) => {
        this.syncMultiAgentMode();
        if (persist && typeof this.plugin.app.workspace.requestSaveLayout === 'function') {
          this.plugin.app.workspace.requestSaveLayout();
        }
      },
    });

    // Hover Editor compatibility: Define load as an instance method that can't be
    // overwritten by prototype patching. Hover Editor patches ClaudianView.prototype.load
    // after our class is defined, but instance methods take precedence over prototype methods.
    const prototype = Object.getPrototypeOf(this) as LoadableView;
    const originalLoad = prototype.load.bind(this);
    Object.defineProperty(this, 'load', {
      value: async () => {
        // Ensure containerEl exists before any patched load code tries to use it
        if (!this.containerEl) {
          (this as LoadableView).containerEl = createDiv({ cls: 'view-content' });
        }
        // Wrap in try-catch to prevent Hover Editor errors from breaking our view
        try {
          return await originalLoad();
        } catch {
          // Hover Editor may throw if its DOM setup fails - continue anyway
        }
      },
      writable: false,
      configurable: false,
    });
  }

  getViewType(): string {
    return VIEW_TYPE_CLAUDIAN;
  }

  getDisplayText(): string {
    return 'Claudian';
  }

  getIcon(): string {
    return 'bot';
  }

  getState(): Record<string, unknown> {
    const base = this.tabWorkspace.getState();
    return this.workbench.isOpen ? { ...base, workbenchOpen: true } : base;
  }

  async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    const record = state && typeof state === 'object' && !Array.isArray(state)
      ? state as Record<string, unknown>
      : null;
    if (record && typeof record.workbenchOpen === 'boolean') {
      this.workbench.setOpen(record.workbenchOpen, { persist: false });
    }
    await this.tabWorkspace.setState(state);
  }

  private createTabWorkspace(): TabWorkspaceLifecycle {
    return new TabWorkspaceLifecycle({
      getPlugin: () => this.plugin,
      getTabManager: () => this.tabManager,
      getTabBar: () => this.tabBar,
      onInitialized: () => {
        this.syncProviderBrandColor();
        this.presentation.update();
        this.updateTabBar();
        this.notifyConversationNavigationChanged();
        this.layout.startObserving();
        this.notifyZenPresentationChanged();
        this.workbench.scheduleRefresh();
        this.syncMultiAgentMode();
      },
    });
  }

  /** Refreshes model-dependent UI across all tabs (used after settings/env changes). */
  refreshModelSelector(changedProviderId?: ProviderId): void {
      this.tabManager?.reconcileProviderAvailability();
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      const providerId = getSessionProviderId(tab, this.plugin);
      if (
        changedProviderId
        && tab.conversationId !== null
        && providerId !== changedProviderId
      ) {
        continue;
      }
      tab.refreshProviderControls();
    }
    this.workbench.scheduleRefresh();
  }

  invalidateProviderCommandCaches(providerIds?: ProviderId[]): void {
    this.tabManager?.invalidateProviderCommandCaches(providerIds);
  }

  invalidateProviderResources(providerIds: ProviderId[], generation: number): void {
    this.tabManager?.invalidateProviderResources(providerIds, generation);
  }

  /** Updates hidden commands on all tabs after settings changes. */
  updateHiddenCommands(): void {
    const hiddenCommands = getHiddenCommandSet(this.plugin.settings);
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.composer.setHiddenCommands(hiddenCommands);
    }
  }

  refreshSendKeyHints(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.controllers.inputController.queue.updateIndicator();
    }
  }

  private syncMultiAgentMode(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.composer.refreshMultiAgentMode();
    }
  }

  async onOpen() {
    const span = StartupProfiler.start('view-open');
    try {
      await this.onOpenImpl();
    } finally {
      StartupProfiler.finish(span);
    }
  }

  private async onOpenImpl() {
    const opening = this.tabWorkspace.beginOpen();
    const lifecycleRevision = opening.revision;

    // Guard: Hover Editor and similar plugins may call onOpen before DOM is ready.
    // containerEl must exist before we can access contentEl or create elements.
    if (!this.containerEl) {
      return;
    }

    // Use contentEl (standard Obsidian API) as primary target.
    // Hover Editor and other plugins may modify the DOM structure,
    // so we need fallbacks to handle non-standard scenarios.
    let container: HTMLElement | null =
      this.contentEl ?? (this.containerEl.children[1] as HTMLElement | null);

    if (!container) {
      // Last resort: create our own container inside containerEl
      container = this.containerEl.createDiv();
    }

    this.viewContainerEl = container;
    this.viewContainerEl.empty();
    this.viewContainerEl.addClass('claudian-container');

    const layoutElements = this.buildViewLayout(this.viewContainerEl);
    if (!this.tabContentEl) return;
    // Measure before restoration so restored tabs and the nav row see the final layout.
    this.layout.initialize(layoutElements);
    this.attachNavRowContentToInputFooter(this.buildNavRowContent());

    const tabStatePersistence = await this.tabWorkspace.preparePersistence(opening);
    if (!tabStatePersistence) return;

    const isTabWorkspaceInitialized = (): boolean => this.tabWorkspace.isInitialized(lifecycleRevision);
    const persist = (): void => this.tabWorkspace.persist(tabManager, tabStatePersistence);
    const refreshActiveTabPresentationIfInitialized = (): void => {
      if (!isTabWorkspaceInitialized()) return;
      this.updateTabBar();
      this.notifyConversationNavigationChanged();
      this.presentation.update();
      this.syncProviderBrandColor();
      this.workbench.scheduleRefresh();
    };
    const tabManager: TabManager = new TabManager(
      this.plugin,
      this.tabContentEl,
      this,
      {
        onTabCreated: (tab, restored) => {
          // The setting only decides how new tabs start; restored and open tabs keep their display.
          if (!restored && this.plugin.settings.showTabTitlesByDefault) this.tabBar?.expandTitles([tab.id]);
          tab.composer.refreshMultiAgentMode();
          refreshActiveTabPresentationIfInitialized();
          persist();
        },
        onActiveTabChanged: () => {
          refreshActiveTabPresentationIfInitialized();
        },
        onActiveTabCommitted: () => {
          persist();
        },
        onTabSwitched: refreshActiveTabPresentationIfInitialized,
        onTabClosed: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.presentation.update();
            this.notifyZenPresentationChanged();
            this.workbench.scheduleRefresh();
          }
          persist();
        },
        onTabStreamingChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.workbench.scheduleRefresh();
          }
        },
        onTabRewindingChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.workbench.scheduleRefresh();
          }
        },
        onTabLabelChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.workbench.scheduleRefresh();
          }
          persist();
        },
        onTabOrderChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.workbench.scheduleRefresh();
          }
          persist();
        },
        onTabWorkChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.workbench.scheduleRefresh();
          }
        },
        onTabAttentionChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.workbench.scheduleRefresh();
          }
        },
        onTabConversationChanged: () => {
          if (
            this.tabManager === tabManager
            && this.tabWorkspace.isCurrent(lifecycleRevision)
            && isTabWorkspaceInitialized()
          ) {
            this.updateTabBar();
            this.notifyConversationNavigationChanged();
            this.syncProviderBrandColor();
            this.workbench.scheduleRefresh();
          }
          persist();
        },
        onTabDraftChanged: () => {
          this.workbench.scheduleRefresh();
          persist();
        },
        onTabProviderChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.updateTabBar();
            this.syncProviderBrandColor();
            this.workbench.scheduleRefresh();
          }
        },
        onTabControlsChanged: () => {
          if (isTabWorkspaceInitialized()) {
            this.workbench.scheduleRefresh();
          }
        },
      },
      this.mentionDataProvider,
      this.createLayoutPolicy(() => tabManager),
    );
    this.tabManager = tabManager;
    this.releaseMentionCacheEvents?.();
    this.releaseMentionCacheEvents = this.mentionDataProvider.register(this.plugin.app.vault);

    this.wireEventHandlers();
    this.startZenModeSource();
    await this.tabWorkspace.completeOpen(opening);
  }

  async onClose() {
    const lifecycleRevision = this.tabWorkspace.beginClose();
    // Zen presentation returns synchronously before asynchronous shutdown proceeds.
    this.stopZenModeSource();
    const tabManager = this.tabManager;
    const tabBar = this.tabBar;
    const scope = this.scope;
    const tabStatePersistence = this.tabWorkspace.currentPersistence;
    tabManager?.beginShutdown();
    // Supersedes any pending compact transition before shutdown awaits.
    this.layout.dispose();
    this.sessions.dispose();
    this.workbench.dispose();
    this.tabCloseUndo?.hide();
    if (this.pendingTabBarUpdate !== null) {
      cancelScheduledAnimationFrame(this.pendingTabBarUpdate);
      this.pendingTabBarUpdate = null;
    }

    this.releaseMentionCacheEvents?.();
    this.releaseMentionCacheEvents = null;
    this.presentation.restoreAll();

    const shutdownSnapshot = this.tabWorkspace.snapshotForShutdown(
      tabManager,
      tabStatePersistence,
      tabBar,
    );
    try {
      await shutdownSnapshot;
      this.tabWorkspace.releaseClosedPersistence(lifecycleRevision, tabStatePersistence);
      if (this.tabManager === tabManager) this.tabManager = null;
      try {
        await tabManager?.destroy();
      } finally {
        if (this.tabManager === tabManager) this.tabManager = null;
        tabBar?.destroy();
        if (this.tabBar === tabBar) this.tabBar = null;
        if (this.scope === scope) this.scope = null;
      }
    } finally {
      this.tabWorkspace.settleShutdownSnapshot(shutdownSnapshot);
    }
  }

  prepareForPluginUnload(): Promise<void> {
    return this.tabWorkspace.prepareForPluginUnload();
  }

  // ============================================
  // UI Building
  // ============================================

  private buildViewLayout(containerEl: HTMLElement): DualPaneLayoutElements {
    const chatPanelEl = containerEl.createDiv({ cls: 'claudian-chat-panel' });
    this.tabContentEl = chatPanelEl.createDiv({ cls: 'claudian-tab-content-container' });
    this.presentation.mount(chatPanelEl);
    this.workbench.mount(chatPanelEl);

    const resizerEl = containerEl.createDiv({ cls: 'claudian-session-resizer' });
    const sidebarEl = containerEl.createDiv({ cls: 'claudian-session-sidebar' });
    this.sessions.mountSidebar(sidebarEl);
    return { containerEl, resizerEl, sidebarEl };
  }

  /**
   * Builds the active tab nav row content.
   * The wrapper is moved to the active tab's nav row on tab switches.
   */
  private buildNavRowContent(): HTMLElement {
    const wrapper = this.containerEl.createDiv({ cls: 'claudian-input-nav-content' });

    this.tabBarContainerEl = wrapper.createDiv({ cls: 'claudian-tab-bar-container' });
    this.tabBar = new TabBar(this.tabBarContainerEl, {
      onTabClick: (tabId) => this.handleTabClick(tabId),
      onTabClose: (tabId) => {
        void this.handleTabClose(tabId);
      },
      onTabLabelChange: (tabId, label) => this.tabManager?.setTabLabel(tabId, label),
      onTabMove: (tabId, beforeTabId) => this.tabManager?.moveTab(tabId, beforeTabId),
      onDisplayStateChanged: () => this.tabWorkspace.persist(),
    });

    const navActionsEl = wrapper.createDiv({ cls: 'claudian-input-nav-actions' });
    this.tabCloseUndo = new TabCloseUndo(navActionsEl, {
      plugin: this.plugin,
      getTabs: () => this.getCompactTabManager(),
    });

    this.newTabButtonEl = navActionsEl.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-new-tab-btn',
      attr: { type: 'button' },
    });
    setIcon(this.newTabButtonEl, 'square-plus');
    this.newTabButtonEl.setAttribute('aria-label', t('chat.tabNavigation.newTab'));
    this.newTabButtonEl.addEventListener('click', () => this.requestNewTab());

    const newBtn = navActionsEl.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-new-conversation-btn',
      attr: { type: 'button' },
    });
    setIcon(newBtn, 'square-pen');
    newBtn.setAttribute('aria-label', t('chat.tabNavigation.newConversation'));
    newBtn.addEventListener('click', () => this.requestNewConversation());

    this.sessions.mountHistoryControl(navActionsEl);
    this.workbench.mountNavButton(navActionsEl);

    return wrapper;
  }

  private attachNavRowContentToInputFooter(navRowContent: HTMLElement): void {
    this.tabBar?.captureScrollPosition();
    this.presentation.attachNavRow(navRowContent);
    this.tabBar?.restoreScrollPosition();
  }

  private requestNewTab(): void {
    void this.createNewTab().catch(() => new Notice(t('chat.tabNavigation.createTabFailed')));
  }

  private requestNewConversation(): void {
    void (async () => {
      await this.tabManager?.createNewConversation();
      this.sessions.invalidate();
    })().catch(() => new Notice(t('chat.tabNavigation.createConversationFailed')));
  }

  private requestDualNew(): void {
    void this.startNewConversation()
      .catch(() => new Notice(t('chat.tabNavigation.startConversationFailed')));
  }

  /** Wide: tab commands open sessions and start drafts in the viewer slot; compact: in the tab. */
  private createLayoutPolicy(getTabManager: () => TabManager): TabLayoutPolicy {
    return {
      forkTarget: () => (this.layout.isWide ? 'viewer' : 'ask'),
      openPicked: async (conversationId, sourceTab) => {
        if (!this.layout.isWide) return false;
        await getTabManager().viewerSlot.show(conversationId, { sourceTab });
        return true;
      },
      startNew: async (sourceTab, seed) => {
        if (!this.layout.isWide) return false;
        await getTabManager().viewerSlot.startDraft({ sourceTab, ...seed });
        return true;
      },
      showsPreviews: () => this.layout.isWide,
    };
  }

  /** Shows a session the way the session list does: the wide viewer slot, else a compact tab. */
  async openSession(conversationId: string): Promise<void> {
    const tabManager = this.tabManager;
    if (!tabManager) throw new Error('Chat tabs are unavailable');
    if (this.layout.isWide) await tabManager.viewerSlot.show(conversationId);
    else await tabManager.openConversation(conversationId);
  }

  /** New from the view (sidebar New, compact New tab) stays in the shown session's project. */
  async startNewConversation(): Promise<void> {
    if (this.layout.isWide) {
      await this.tabManager?.viewerSlot.startDraft(this.inheritedDraftSeed());
      return;
    }
    await this.createNewTab();
  }

  private inheritedDraftSeed(): DraftSeed {
    return inheritedDraftSeed(
      this.plugin.projects,
      this.tabManager?.getActiveTab(),
      this.workbench.isOpen ? this.plugin.roles : undefined,
    );
  }

  openRoleEditor(role: RoleRecord): void {
    openEditRoleModal(this.plugin, role);
  }

  openUnifiedPicker(sourceTab?: ChatTab): void {
    const tab = (sourceTab ? this.tabManager?.getTab(sourceTab.id) : null)
      ?? this.tabManager?.getActiveTab()
      ?? null;
    if (!tab) return;

    const sideChat = tab.controllers.sideChatController;
    const isSideChat = sideChat.destination === 'side';
    const baseSnapshot = getSessionSettingsSnapshot(tab.session.runtime, this.plugin);
    const sideSettings = isSideChat ? sideChat.runtime?.settings : null;
    const snapshot = sideSettings ? { ...baseSnapshot, ...sideSettings } : baseSnapshot;
    const providerId = isSideChat
      ? (sideChat.runtime?.providerId ?? getSessionProviderId(tab, this.plugin))
      : getSessionProviderId(tab, this.plugin);
    const model = isSideChat
      ? (sideSettings?.model ?? snapshot.model)
      : (getSessionSelectedModel(tab, this.plugin) ?? snapshot.model);
    const summary = tab.conversationId ? this.plugin.getConversationSummary(tab.conversationId) : null;

    new UnifiedLauncherModal(this.plugin.app, {
      host: this.plugin,
      activeSession: {
        conversationId: tab.conversationId,
        conversationTitle: summary?.title,
        providerId,
        model: model || null,
        reasoning: snapshot.reasoning,
        permissionMode: snapshot.permissionMode,
        serviceTier: snapshot.serviceTier,
        roleId: this.workbench.isOpen ? (tab.controllers.conversationController.role.roleId ?? null) : null,
        isStreaming: tab.state.isStreaming,
        isSideChat,
      },
      applyToCurrent: async (selection) => {
        if (selection.roleId && !this.workbench.isOpen) {
          this.workbench.setOpen(true, { persist: true });
        }
        const applied = await tab.ui.applyUnifiedSelection(selection);
        if (applied) {
          this.updateTabBar();
          this.syncProviderBrandColor();
          tab.composer.focus();
        }
        return applied;
      },
      startNewChat: async (seed) => {
        if (seed.roleId && !this.workbench.isOpen) {
          this.workbench.setOpen(true, { persist: true });
        }
        await this.startConfiguredConversation(seed, tab);
      },
      handOffChat: async (seed) => {
        if (seed.roleId && !this.workbench.isOpen) {
          this.workbench.setOpen(true, { persist: true });
        }
        await this.startConfiguredConversation(seed, tab);
      },
    }).open();
  }

  private async startConfiguredConversation(
    seed: DraftSeed,
    sourceTab: AssembledTabRuntime | null,
  ): Promise<void> {
    const inherited = inheritedDraftSeed(this.plugin.projects, sourceTab);
    const finalSeed: DraftSeed = {
      ...(inherited.projectId ? { projectId: inherited.projectId } : {}),
      ...seed,
    };
    if (this.layout.isWide) {
      await this.tabManager?.viewerSlot.startDraft({
        ...(sourceTab ? { sourceTab } : {}),
        ...finalSeed,
      });
      return;
    }
    const created = await this.tabManager?.createTab(null, undefined, {
      ...(finalSeed.model ? { draftModel: finalSeed.model } : {}),
      ...(finalSeed.providerId ? { providerId: finalSeed.providerId } : {}),
      seed: finalSeed,
    });
    if (created) {
      this.updateTabBarVisibility();
      created.composer.focus();
    }
  }

  getCompactTabManager(): TabManager | null {
    return this.layout.isWide ? null : this.tabManager;
  }

  /** The compact tab bar shows once the view holds two tabs, restored tabs included. */
  isTabBarVisible(): boolean {
    return !this.layout.isWide && (this.tabManager?.getTabCount() ?? 0) >= 2;
  }

  refreshDualPaneLayout(): void {
    if (!this.viewContainerEl) return;
    this.presentation.updateChip();
    this.layout.refresh();
  }

  // ============================================
  // Tab Management
  // ============================================

  private handleTabClick(tabId: TabId): void {
    const switched = this.tabManager?.switchToTab(tabId);
    if (switched) {
      void switched.catch(() => new Notice(t('chat.tabNavigation.switchFailed')));
    }
  }

  /** Closes the active compact tab the way the tab bar does, offering Undo. */
  closeActiveTab(): void {
    const activeTabId = this.getCompactTabManager()?.getActiveTabId();
    if (activeTabId) void this.handleTabClose(activeTabId);
  }

  canReopenClosedTab(): boolean {
    return this.tabCloseUndo?.canReopen() ?? false;
  }

  reopenClosedTab(): void {
    this.tabCloseUndo?.reopenLatest();
  }

  /** User-initiated close; programmatic closes (archive, previews) never offer Undo. */
  private async handleTabClose(tabId: TabId): Promise<void> {
    try {
      await this.tabCloseUndo?.close(tabId);
      this.updateTabBarVisibility();
    } catch {
      new Notice(t('chat.tabNavigation.closeFailed'));
    }
  }

  /** Closes a session row from the Workbench drawer in either compact or wide layout. */
  private async closeWorkbenchTab(tabId: TabId): Promise<void> {
    if (!this.layout.isWide) {
      await this.handleTabClose(tabId);
      this.workbench.scheduleRefresh();
      return;
    }

    const tm = this.tabManager;
    if (!tm) return;

    const identities = tm.getTabIdentities();
    const targetIdentity = identities.find(identity => identity.id === tabId);
    if (!targetIdentity) return;

    const targetRuntime = tm.getTab(tabId);
    const targetConvId = targetIdentity.conversationId;
    const targetSessionKey = targetRuntime?.session.runtime.sessionKey ?? null;
    const twinIds = targetIdentity.lifecycleState === 'provisional'
      ? identities
        .filter(identity => (
          identity.id !== tabId
          && identity.lifecycleState === 'open'
          && !tm.getTab(identity.id)
          && (
            (Boolean(targetConvId) && identity.conversationId === targetConvId)
            || (Boolean(targetSessionKey) && tm.getHeldDraftSessionKey(identity.id) === targetSessionKey)
          )
        ))
        .map(identity => identity.id)
      : [];

    const closingSet = new Set<TabId>([tabId, ...twinIds]);
    const remainingIds = identities
      .map(identity => identity.id)
      .filter(id => !closingSet.has(id));

    try {
      if (remainingIds.length > 0) {
        const activeTabId = tm.getActiveTabId();
        if (activeTabId && closingSet.has(activeTabId)) {
          const successorId = remainingIds.find(id => tm.getTab(id) !== null) ?? remainingIds[0];
          await tm.switchToTab(successorId);
        }
        await tm.closeTab(tabId);
        for (const twinId of twinIds) {
          await tm.closeTab(twinId);
        }
      } else {
        const hasContent = Boolean(targetIdentity.conversationId || targetRuntime?.state.messages.length);
        if (!hasContent) return;
        for (const twinId of twinIds) {
          await tm.discardTab(twinId);
        }
        await tm.closeTab(tabId);
      }
      this.updateTabBar();
      this.updateTabBarVisibility();
      this.workbench.scheduleRefresh();
    } catch {
      new Notice(t('chat.tabNavigation.closeFailed'));
    }
  }

  async createNewTab(): Promise<AssembledTabRuntime | null> {
    const tab = await this.tabManager?.createTab(null, undefined, { seed: this.inheritedDraftSeed() });
    if (!tab) return null;
    this.updateTabBarVisibility();
    tab.composer.focus();
    return tab;
  }

  private updateTabBar(): void {
    if (!this.tabManager || !this.tabBar) return;

    // Debounce tab bar updates using requestAnimationFrame
    if (this.pendingTabBarUpdate !== null) {
      cancelScheduledAnimationFrame(this.pendingTabBarUpdate);
    }

    this.pendingTabBarUpdate = scheduleAnimationFrame(() => {
      this.pendingTabBarUpdate = null;
      if (!this.tabManager || !this.tabBar) return;

      const items = this.tabManager.getTabBarItems();
      this.tabBar.update(items);
      this.updateTabBarVisibility();
    }, this.containerEl.ownerDocument.defaultView ?? null);
  }

  private updateTabBarVisibility(): void {
    if (!this.tabBarContainerEl || !this.tabManager) return;

    this.tabBarContainerEl.toggleClass('claudian-hidden', !this.isTabBarVisible());
    this.presentation.updateChip();
    this.updateNewTabButtonVisibility();
  }

  private updateNewTabButtonVisibility(): void {
    if (!this.tabManager) return;

    setControlAvailability(this.newTabButtonEl, this.tabManager.canCreateTab());
    this.sessions.refreshNewAvailability();
  }

  /** Sets `data-provider` on the root container so CSS brand color follows the active provider. */
  private syncProviderBrandColor(): void {
    if (!this.viewContainerEl) return;
    const providerId = this.resolveBrandProviderId();
    if (providerId) this.viewContainerEl.dataset.provider = providerId;
    else delete this.viewContainerEl.dataset.provider;
    this.notifyZenPresentationChanged();
  }

  private resolveBrandProviderId(): ProviderId | null {
    const activeTab = this.tabManager?.getActiveTab();
    return activeTab ? getSessionProviderId(activeTab, this.plugin) : DEFAULT_CHAT_PROVIDER_ID;
  }

  // ============================================
  // Linked content events
  // ============================================

  private handleWorkspaceFileOpen(file: TFile | null): void {
    this.tabManager?.getActiveTab()?.linkedContent.handleActiveFileChanged(file, true);
    this.workbench.scheduleRefresh();
  }

  private handleLinkedContentMetadataChanged(file: TFile | null): void {
    this.tabManager?.getActiveTab()?.linkedContent.handleActiveFileMetadataChanged(file);
    this.workbench.scheduleRefresh();
  }

  // ============================================
  // Event Wiring
  // ============================================

  private wireEventHandlers(): void {
    const activeDocument = this.containerEl.ownerDocument;

    // Document-level click to close dropdowns
    this.registerDomEvent(activeDocument, 'click', (event) => {
      this.sessions.dismissDropdownFor(event);
    });

    // View scopes are the Obsidian-owned boundary for main-area tab hotkeys.
    // Returning false consumes Escape before Obsidian uses it for pane navigation.
    this.scope = new Scope(this.app.scope);
    this.scope.register([], 'Escape', (e: KeyboardEvent) => {
      const activeTab = this.tabManager?.getActiveTab();
      // Composition owns Escape; consuming it keeps Obsidian from refocusing the note.
      if (e.isComposing || this.sessions.isComposing || activeTab?.dom.inputEl.isComposing?.()) return false;
      if (this.sessions.handleEscape()) return false;
      if (this.workbench.handleEscape()) return false;
      if (this.tabBar?.handleEscape()) return false;
      if (activeTab?.ui.navigationSidebar.handleEscape()) return false;
      // An open agent view or a focused task list backs out before Escape can cancel the turn.
      if (activeTab?.controllers.backgroundTasks.handleEscape()) return false;
      // Menus also consume Escape in the capture phase; this covers a keymap that sees it first.
      if (activeTab?.composer.closeOpenMenu()) return false;
      if (!e.defaultPrevented && activeTab) {
        if (!handleComposerMenuKeydown(activeTab, e)) cancelSelectedDestinationTurn(activeTab);
      }
      return false;
    });
    // Obsidian binds Mod+Enter by default; Mod+Shift+Enter has no default hotkey and reaches the composer.
    this.scope.register(['Mod'], 'Enter', (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const activeTab = this.tabManager?.getActiveTab();
      if (!activeTab) return;
      if (sendTabInputMessageFromExplicitEnterShortcut(activeTab, this.plugin.settings, e, { requireInputFocus: true })) {
        return false;
      }
    });

    // File open event
    this.registerEvent(
      this.plugin.app.workspace.on('file-open', (file) => {
        this.handleWorkspaceFileOpen(file);
      })
    );
    this.registerEvent(
      this.plugin.app.metadataCache.on('changed', (file) => {
        this.handleLinkedContentMetadataChanged(file);
      })
    );
    this.registerEvent(
      this.plugin.app.metadataCache.on('resolve', (file) => {
        this.handleLinkedContentMetadataChanged(file);
      })
    );
    this.registerEvent(
      this.plugin.app.metadataCache.on('resolved', () => {
        this.handleLinkedContentMetadataChanged(null);
      })
    );
  }

  // ============================================
  // Public API
  // ============================================

  /** Gets the currently active tab. */
  getActiveTab(): ChatTab | null {
    return this.tabManager?.getActiveTab() ?? null;
  }

  /** Focuses the active tab's composer. */
  focusActiveInput(): void {
    this.tabManager?.getActiveTab()?.composer.focus();
  }

  renameActiveTab(): boolean {
    const activeTabId = this.tabManager?.getActiveTabId();
    return !!activeTabId && this.isTabBarVisible() && !!this.tabBar?.beginRename(activeTabId);
  }

  /** Appends text to the active composer without sending it. */
  appendToActiveInput(text: string): boolean {
    const activeTab = this.tabManager?.getActiveTab();
    if (!activeTab || !text) return false;
    return activeTab.composer.appendText(text);
  }

  /** Toggles the right-hand session workbench drawer. */
  toggleWorkbench(): void {
    this.workbench.toggle();
  }

  /** Whether the right-hand session workbench drawer is currently open. */
  isWorkbenchOpen(): boolean {
    return this.workbench.isOpen;
  }

  notifyConversationListChanged(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.composer.invalidateSessionMentions();
      tab.composer.refreshProject();
      tab.composer.refreshRole();
    }
    // A held draft session may have created its conversation while its blank tab was unloaded.
    this.tabManager?.reconcileUnloadedSessions();
    this.sessions.invalidate();
    // Unloaded tabs read their running and attention state from session status changes.
    this.updateTabBar();
    this.workbench.scheduleRefresh();
  }

  notifySessionStatusChanged(): void {
    this.sessions.refreshStatus();
    // Unloaded tabs read their running and attention state from session status changes.
    this.updateTabBar();
    this.workbench.scheduleRefresh();
  }

  /** Tab membership, activity, or attention changed: session status, not the sessions listed. */
  private notifyConversationNavigationChanged(): void {
    this.sessions.refreshStatus();
    for (const view of this.plugin.getAllViews()) {
      if (view !== this) view.notifySessionStatusChanged();
    }
  }

  private notifyOtherViews(): void {
    for (const view of this.plugin.getAllViews()) {
      if (view !== this) view.notifyConversationListChanged();
    }
  }

  // ============================================
  // Zen mode source
  // ============================================

  getZenPresentation(): ZenPresentationPort | null {
    if (!this.tabWorkspace.isReady) return null;
    return this.tabManager?.getActiveTab()?.zenPresentation ?? null;
  }

  getZenProviderId(): ProviderId | null {
    return this.resolveBrandProviderId();
  }

  onZenPresentationChanged(listener: () => void): () => void {
    this.zenPresentationListeners.add(listener);
    return () => {
      this.zenPresentationListeners.delete(listener);
    };
  }

  attachZenPresentation(slots: ZenModeSlots): () => void {
    this.workbench.setZenAttached(true);
    const release = this.presentation.attachZen(slots);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      this.workbench.setZenAttached(false);
    };
  }

  private notifyZenPresentationChanged(): void {
    for (const listener of [...this.zenPresentationListeners]) listener();
  }

  private startZenModeSource(): void {
    if (this.zenSourceRegistration) return;
    this.zenSourceRegistration = this.plugin.registerZenModeSource(this);
  }

  private stopZenModeSource(): void {
    const unregister = this.zenSourceRegistration;
    this.zenSourceRegistration = null;
    unregister?.();
  }

  /** Gets the tab manager. */
  getTabManager(): TabManager | null {
    return this.tabManager;
  }

  /** Gets shared view controls that should preserve active tab selection context. */
  getSharedSelectionFocusScopeEls(): HTMLElement[] {
    return this.presentation.getSharedFocusScopeEls();
  }
}
