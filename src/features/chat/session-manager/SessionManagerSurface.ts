import { StartupProfiler } from '@/core/performance/StartupProfiler';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { HistoryDropdown } from '@/features/chat/session-manager/HistoryDropdown';
import { InboxPanel } from '@/features/chat/session-manager/inbox/InboxPanel';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { SessionSidebar } from '@/features/chat/session-manager/SessionSidebar';
import type { SessionListView, SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import { mostUrgentStatus, type SessionStatusKind, sessionStatusKind } from '@/features/chat/state/sessionStatus';
import type { ChatTab } from '@/features/chat/tabs/ChatTab';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';

export { createFooterButton, setControlAvailability } from '@/features/chat/session-manager/sessionControls';

export interface SessionManagerSurfaceDeps {
  plugin: ChatFeatureHost;
  navigation: SessionSurfaceNavigation;
  getActiveTab(): ChatTab | null;
  isWide(): boolean;
  /** Whether the wide column is on screen; the user can hide it. */
  isSidebarShown(): boolean;
  /** Whether another tab fits; null while the view has no tabs. */
  canCreateTab(): boolean | null;
  requestNew(): void;
  requestQuickChat(): void;
  /** Session presentation settings changed; other views must re-render their lists. */
  notifyOtherViews(): void;
  /** Sessions or their status changed and the showing list is up to date. */
  onRefreshed(): void;
}

/**
 * The view's session manager: the compact history dropdown and the wide
 * session sidebar over one shared session browser. It owns what both share —
 * the browser, the list on show, invalidation, and Escape — and routes the
 * layout's lifecycle to the presentation that is showing. Changes from outside
 * the lists (sessions, tabs, settings) re-present at most once per frame.
 */
export class SessionManagerSurface {
  private readonly inbox: InboxPanel;
  private readonly browser: SessionBrowser;
  private readonly dropdown: HistoryDropdown;
  private readonly sidebar: SessionSidebar;

  /**
   * One list serves both presentations: archive chosen in the sidebar is still
   * showing when the dropdown next opens after leaving wide, and vice versa.
   * Leaving it requires the presentation's own Sessions/New control.
   */
  private view: SessionListView = 'sessions';
  private hasRenderedList = false;
  /**
   * The element whose window paces refreshes, so a popped-out view refreshes on its own frames (a menu lent to
   * zen uses the window holding it); null before mounting and after disposal, when there is nothing to refresh.
   */
  private mounted: { el: HTMLElement; refreshFrame?: ScheduledAnimationFrame } | null = null;

  constructor(private readonly deps: SessionManagerSurfaceDeps) {
    this.browser = new SessionBrowser({
      plugin: deps.plugin,
      getDraft: () => deps.plugin.settings.enableExperimentalChat ? deps.getActiveTab()?.chatContext?.draft : undefined,
      getCurrentConversationId: () => deps.getActiveTab()?.conversationId ?? null,
      getTitleGenerationService: () => deps.getActiveTab()?.services.titleGenerationService ?? null,
      onListChanged: () => this.invalidate(),
    });
    this.inbox = new InboxPanel(deps.plugin, deps.navigation, () => {
      if (this.view === 'inbox') this.invalidate();
    });
    const shared = {
      inbox: this.inbox,
      browser: this.browser,
      getView: () => this.view,
      setView: (view: SessionListView) => this.setView(view),
      rerender: () => this.rerender(),
      profileListRender: (render: () => void) => this.profileListRender(render),
    };
    this.dropdown = new HistoryDropdown({
      plugin: deps.plugin,
      navigation: deps.navigation,
      shared,
      isWide: () => deps.isWide(),
    });
    this.sidebar = new SessionSidebar({
      plugin: deps.plugin,
      navigation: deps.navigation,
      shared,
      // While zen borrows the menu, the wide sidebar sits collapsed behind it. It stays unrendered, so the menu
      // keeps the shared list state, such as multi-selection, and catches up on return.
      isShown: () => deps.isSidebarShown() && !this.dropdown.isLent,
      canCreateTab: () => deps.canCreateTab(),
      requestNew: () => deps.requestNew(),
      requestQuickChat: () => deps.requestQuickChat(),
      getActiveTab: () => deps.getActiveTab(),
      notifyOtherViews: () => deps.notifyOtherViews(),
    });
  }

  /** True while session search is composing IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.sidebar.isComposing || this.dropdown.isComposing;
  }

  /** A session or project from either list is being dragged. */
  get isDragging(): boolean {
    return this.browser.isDragging;
  }

  /** The most urgent state awaiting the user among the sessions not on show; running ones need nothing yet. */
  get hiddenStatus(): SessionStatusKind | null {
    const { plugin } = this.deps;
    const currentId = this.deps.getActiveTab()?.conversationId;
    const statusOf = (id: string) => sessionStatusKind(false, plugin.sessionRuntimes.get(id)?.statusAttention);
    return mostUrgentStatus(plugin.findConversations(({ id, isArchived }) => (
      !isArchived && id !== currentId && statusOf(id) !== null
    )).map(({ id }) => statusOf(id)));
  }

  /** Builds the dual-pane sidebar inside `sidebarEl`; returns its footer. */
  mountSidebar(sidebarEl: HTMLElement): HTMLElement {
    this.mounted ??= { el: sidebarEl };
    return this.sidebar.mount(sidebarEl);
  }

  /** Builds the single-pane history button and its drop-up menu inside `parentEl`. */
  mountHistoryControl(parentEl: HTMLElement): void {
    this.mounted ??= { el: parentEl };
    this.dropdown.mount(parentEl);
  }

  /** Marks both surfaces stale; whichever is showing re-renders on the next frame. */
  invalidate(): void {
    this.dropdown.markDirty();
    this.sidebar.markDirty();
    this.scheduleRefresh();
  }

  /**
   * Session status (open, current, running, attention) changed without changing the sessions listed. On the next
   * frame the showing presentation re-presents the affected rows in place, or renders whole when it is stale.
   */
  refreshStatus(): void {
    this.scheduleRefresh();
  }

  /** The files of the chat shown may have changed; the lists did not. */
  refreshFiles(): void {
    this.sidebar.refreshFiles();
    if (this.deps.plugin.settings.enableExperimentalChat) this.refreshStatus();
  }

  focusArtifacts(): void {
    this.sidebar.focusArtifacts();
  }

  /** The history button and its menu, wherever they are shown. */
  get historyControlEl(): HTMLElement | null {
    return this.dropdown.controlEl;
  }

  /**
   * Lends the history button and its menu to `hostEl` until the returned release returns them. A rename or
   * multi-selection in progress ends first, since the list may move to another window.
   */
  lendHistoryControl(hostEl: HTMLElement): () => void {
    this.browser.cancelInlineRename();
    this.browser.clearSelection();
    const release = this.dropdown.lend(hostEl);
    // The menu takes over the shared list state, so the sidebar renders afresh on return.
    this.sidebar.markDirty();
    this.rescheduleRefresh();
    return () => {
      if (!release()) return;
      this.browser.cancelInlineRename();
      this.browser.clearSelection();
      this.rescheduleRefresh();
      this.sidebar.render();
    };
  }

  /** Close the menu when a layout change or prompt hides its button. */
  closeHistoryMenu(): void {
    this.dropdown.close();
  }

  /** Leaving the wide layout or hiding its sidebar ends sidebar search and rendering. */
  leaveWide(): void {
    this.sidebar.leave();
  }

  renderSidebar(): void {
    this.sidebar.render();
  }

  /** Handles Escape for inline rename, search, and the open dropdown; returns whether it was consumed. */
  handleEscape(): boolean {
    if (this.browser.cancelInlineRename()) return true;
    return this.sidebar.handleEscape() || this.dropdown.handleEscape();
  }

  /** Shows New only while another tab can be created. */
  refreshNewAvailability(): void {
    this.sidebar.refreshNewAvailability();
  }

  dispose(): void {
    if (this.mounted?.refreshFrame) cancelScheduledAnimationFrame(this.mounted.refreshFrame);
    this.mounted = null;
    this.inbox.dispose();
    this.browser.dispose();
    this.sidebar.dispose();
    this.dropdown.dispose();
  }

  /** Switches to another list; the switch always ends search. */
  private setView(view: SessionListView): void {
    if (this.view === view) return;
    if (view === 'scheduled' || view === 'inbox') {
      this.browser.cancelInlineRename();
      this.browser.clearSelection();
    }
    this.sidebar.discardSearch();
    this.dropdown.discardSearch();
    this.view = view;
    this.dropdown.markDirty();
    this.sidebar.markDirty();
    if (this.deps.isWide()) this.sidebar.render();
    // Zen can show the menu in either layout.
    this.dropdown.renderIfVisible();
  }

  /** A refresh pending in the window the control left may never run there; it moves with the control. */
  private rescheduleRefresh(): void {
    const mounted = this.mounted;
    if (!mounted?.refreshFrame) return;
    cancelScheduledAnimationFrame(mounted.refreshFrame);
    delete mounted.refreshFrame;
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    const mounted = this.mounted;
    if (!mounted || mounted.refreshFrame) return;
    let refreshed = false;
    // While lent, only the menu shows, in whichever window holds it.
    const ownerWindow = (this.dropdown.isLent ? this.dropdown.ownerWindow : null)
      ?? mounted.el.ownerDocument.defaultView;
    const frame = scheduleAnimationFrame(() => {
      refreshed = true;
      delete mounted.refreshFrame;
      this.dropdown.refresh();
      this.sidebar.refresh();
      this.deps.onRefreshed();
    }, ownerWindow);
    // Without a window the refresh has already run.
    if (!refreshed) mounted.refreshFrame = frame;
  }

  /** Re-renders the showing presentation now, for a change the user made in its list. */
  private rerender(): void {
    this.dropdown.markDirty();
    this.sidebar.markDirty();
    this.dropdown.renderIfVisible();
    if (this.deps.isWide()) this.sidebar.render();
  }

  private profileListRender(render: () => void): void {
    const span = this.hasRenderedList ? null : StartupProfiler.start('history-list-render');
    this.hasRenderedList = true;
    try {
      render();
    } finally {
      if (span) StartupProfiler.finish(span);
    }
  }
}
