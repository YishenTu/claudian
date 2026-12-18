import type { AppTabManagerState } from '@/core/bootstrap/tabManagerState';
import {
  decodeTabWorkspaceViewState,
  TAB_WORKSPACE_VIEW_STATE_KEY,
  TAB_WORKSPACE_VIEW_STATE_VERSION,
  type TabWorkspaceViewState,
} from '@/core/bootstrap/tabManagerState';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { TabStatePersistenceCoordinator } from '@/features/chat/tabs/persistence/TabStatePersistenceCoordinator';
import type { TabBar } from '@/features/chat/tabs/TabBar';
import type { TabManager } from '@/features/chat/tabs/TabManager';

const CLOSED_WORKSPACE_KEY = 'realclaudian:closedTabWorkspace';

function encodeWorkspace(state: AppTabManagerState): TabWorkspaceViewState {
  return { version: TAB_WORKSPACE_VIEW_STATE_VERSION, ...state };
}

/** The tab manager operations the workspace lifecycle restores, snapshots, and seals. */
export type TabWorkspaceTabManager = Pick<
  TabManager,
  'getPersistedState' | 'restoreState' | 'beginShutdown' | 'drainForShutdownSnapshot' | 'sealShutdownSnapshot'
>;

type TabWorkspaceTitleState = Pick<TabBar, 'getExpandedTitleTabIds'>;
type TabWorkspacePersistence = Pick<TabStatePersistenceCoordinator, 'update' | 'flush'>;

export interface TabWorkspaceLifecycleHost {
  getPlugin(): Pick<ChatFeatureHost, 'app' | 'settings' | 'ensureConversationMetadataLoaded'>;
  hasOtherChatLeaf(): boolean;
  getTabManager(): TabWorkspaceTabManager | null;
  getTabBar(): Pick<TabBar, 'getExpandedTitleTabIds' | 'expandTitles'> | null;
  /** Publishes presentation once the restored workspace owns the view lifecycle. */
  onInitialized(): void;
}

/** One open lifecycle of the view, from `beginOpen` until the next open or close. */
export interface TabWorkspaceOpening {
  readonly revision: number;
  /** Same-instance reopen: restore from the finalized shutdown snapshot, not delivered state. */
  readonly isReopening: boolean;
  readonly closingSnapshot: Promise<void> | null;
}

type WorkspaceLifecycle =
  | { phase: 'waiting' | 'ready' | 'failed' | 'closing'; revision: number }
  | { phase: 'restoring' | 'admitted'; revision: number; promise: Promise<void> };

/**
 * Owns a chat view's restore plan and layout persistence. A same-instance reopen uses the
 * finalized shutdown snapshot. A replacement leaf can recover it from vault-local storage.
 * The full plan stays authoritative while restoration is pending.
 */
export class TabWorkspaceLifecycle {
  private persistence: TabStatePersistenceCoordinator | null = null;
  // Callers can arrive before Obsidian delivers state or announces layout readiness.
  private readonly readyWaiters = new Set<() => void>();
  private lifecycle: WorkspaceLifecycle = { phase: 'waiting', revision: 0 };
  // A delivery may precede open or supersede metadata loading. A missing workspace permits the vault fallback.
  private delivery: { plan: AppTabManagerState | null } | null = null;
  // Plugin unload can snapshot without closing. A reopen consumes the snapshot of the previous lifecycle.
  private finalizedState: AppTabManagerState | null = null;
  private shutdownSnapshotPromise: Promise<void> | null = null;

  constructor(private readonly host: TabWorkspaceLifecycleHost) {}

  /** The current persistence coordinator, shared by a reopen that interrupted a close. */
  get currentPersistence(): TabStatePersistenceCoordinator | null {
    return this.persistence;
  }

  getState(): Record<string, unknown> {
    const state = this.delivery?.plan
      ?? this.capture(this.host.getTabManager())
      ?? this.finalizedState;
    if (!state) return {};

    return { [TAB_WORKSPACE_VIEW_STATE_KEY]: encodeWorkspace(state) };
  }

  async setState(state: unknown): Promise<void> {
    const record = state && typeof state === 'object' && !Array.isArray(state)
      ? state as Record<string, unknown>
      : null;
    const { phase, revision } = this.lifecycle;

    // Once tab identities are admitted, live membership owns this view lifecycle.
    if (phase === 'ready' || phase === 'admitted') return;

    this.delivery = {
      plan: record && TAB_WORKSPACE_VIEW_STATE_KEY in record
        ? decodeTabWorkspaceViewState(record[TAB_WORKSPACE_VIEW_STATE_KEY]) ?? { openTabs: [], activeTabId: null }
        : null,
    };
    await this.initializeAfterLayout(revision);
  }

  /** Starts an open lifecycle; a reopen during close keeps the finalized snapshot. */
  beginOpen(): TabWorkspaceOpening {
    this.releaseWaiters();
    const isReopening = this.lifecycle.phase === 'closing';
    const closingSnapshot = isReopening ? this.shutdownSnapshotPromise : null;
    if (!isReopening) this.finalizedState = null;
    const revision = this.lifecycle.revision + 1;
    this.lifecycle = { phase: 'waiting', revision };
    return { revision, isReopening, closingSnapshot };
  }

  /**
   * Creates or reuses view-scoped persistence, waiting for an interrupted close to finish its
   * snapshot and flush. Null when a newer lifecycle superseded this open.
   */
  async preparePersistence(opening: TabWorkspaceOpening): Promise<TabStatePersistenceCoordinator | null> {
    let persistence = this.persistence;
    if (!opening.isReopening || !persistence) {
      if (!opening.isReopening) persistence?.dispose();
      // Obsidian pulls the current view state through getState() when it saves the layout.
      persistence = new TabStatePersistenceCoordinator(async () => {
        const { workspace } = this.host.getPlugin().app;
        workspace.requestSaveLayout();
        const save = workspace.requestSaveLayout.run();
        if (save) await save;
      });
    }
    this.persistence = persistence;
    try {
      if (opening.closingSnapshot) await opening.closingSnapshot;
      await persistence.flush();
    } catch {
      // Persistence failures are reported at the storage boundary; reopening must continue.
    }
    if (!this.isCurrent(opening.revision) || this.persistence !== persistence) return null;
    return persistence;
  }

  /** Reopen from the finalized snapshot or wait for Obsidian to deliver the new leaf's state. */
  async completeOpen(opening: TabWorkspaceOpening): Promise<void> {
    const reopeningState = opening.isReopening ? this.finalizedState : null;
    if (reopeningState) {
      await this.initialize(opening.revision, reopeningState);
      return;
    }

    // State delivered while this open was assembling initializes here; otherwise setState will.
    if (this.delivery) await this.initializeAfterLayout(opening.revision);
  }

  isCurrent(revision: number): boolean {
    return this.lifecycle.phase !== 'closing' && this.lifecycle.revision === revision;
  }

  isInitialized(revision: number): boolean {
    return this.isReady && this.lifecycle.revision === revision;
  }

  /** True once the current open lifecycle has restored its workspace. */
  get isReady(): boolean {
    return this.lifecycle.phase === 'ready';
  }

  /** Wait for this open only. A closed, superseded or failed restore cannot accept a draft. */
  async whenReady(): Promise<void> {
    const { revision, phase } = this.lifecycle;
    if (phase === 'waiting' || phase === 'restoring' || phase === 'admitted') {
      await new Promise<void>(resolve => this.readyWaiters.add(resolve));
    }
    if (!this.isInitialized(revision)) throw new Error('Chat tabs are unavailable');
  }

  private releaseWaiters(): void {
    for (const resolve of this.readyWaiters) resolve();
    this.readyWaiters.clear();
  }

  /** Records live membership, unless the pending restore plan is still the authority. */
  persist(
    tabManager: Pick<TabManager, 'getPersistedState'> | null = this.host.getTabManager(),
    persistence: Pick<TabStatePersistenceCoordinator, 'update'> | null = this.persistence,
  ): void {
    if (!persistence || this.delivery?.plan) return;
    const state = this.capture(tabManager);
    if (!state) return;
    persistence.update(state);
  }

  /** Starts a close lifecycle and returns its revision. */
  beginClose(): number {
    this.releaseWaiters();
    this.lifecycle = { phase: 'closing', revision: this.lifecycle.revision + 1 };
    return this.lifecycle.revision;
  }

  /** Drains admitted work, then seals and flushes one final identity; shared by every shutdown path. */
  snapshotForShutdown(
    tabManager: TabWorkspaceTabManager | null,
    persistence: TabWorkspacePersistence | null,
    tabBar: TabWorkspaceTitleState | null = this.host.getTabBar(),
  ): Promise<void> {
    if (this.shutdownSnapshotPromise) return this.shutdownSnapshotPromise;
    const snapshot = this.captureShutdownSnapshot(tabManager, persistence, tabBar);
    this.shutdownSnapshotPromise = snapshot;
    return snapshot;
  }

  /** Disposes persistence after its close, unless a newer open lifecycle retained it. */
  releaseClosedPersistence(
    closeRevision: number,
    persistence: Pick<TabStatePersistenceCoordinator, 'dispose'> | null,
  ): void {
    if (this.lifecycle.phase !== 'closing' || this.lifecycle.revision !== closeRevision) return;
    persistence?.dispose();
    if (this.persistence === persistence) this.persistence = null;
  }

  /** Lets the next close take a fresh snapshot once this one has been consumed. */
  settleShutdownSnapshot(snapshot: Promise<void>): void {
    if (this.shutdownSnapshotPromise === snapshot) this.shutdownSnapshotPromise = null;
  }

  /** Snapshots without closing the view; the drain itself begins tab-manager shutdown. */
  async prepareForPluginUnload(): Promise<void> {
    this.releaseWaiters();
    await this.snapshotForShutdown(this.host.getTabManager(), this.persistence);
  }

  private async captureShutdownSnapshot(
    tabManager: TabWorkspaceTabManager | null,
    persistence: TabWorkspacePersistence | null,
    tabBar: TabWorkspaceTitleState | null,
  ): Promise<void> {
    try {
      await tabManager?.drainForShutdownSnapshot();
    } catch {
      // Teardown reports drain failures; identity persistence must still be attempted.
    }
    let finalState: AppTabManagerState | null = null;
    try {
      finalState = this.delivery?.plan ?? this.capture(tabManager, tabBar);
    } finally {
      this.finalizedState = finalState;
      tabManager?.sealShutdownSnapshot();
    }
    if (!finalState) return;
    this.saveClosedWorkspace(this.host.getPlugin().settings.restoreTabsOnStartup ? finalState : null);
    if (!persistence) return;
    try {
      persistence.update(finalState);
      await persistence.flush();
    } catch {
      // The storage boundary reports persistence failures. Teardown must still complete.
    }
  }

  private async initialize(revision: number, reopeningState?: AppTabManagerState): Promise<void> {
    if (!this.isCurrent(revision) || !this.host.getTabManager() || this.isReady) return;
    if ('promise' in this.lifecycle) return this.lifecycle.promise;

    const promise = Promise.resolve().then(async () => {
      while (this.isCurrent(revision)) {
        const delivery = this.delivery ??= { plan: null };
        await this.restore(revision, delivery, reopeningState);
        if (!this.isCurrent(revision)) return;
        if (this.delivery !== delivery) continue;

        this.lifecycle = { phase: 'ready', revision };
        this.finalizedState = null;
        // The live layout now owns the tabs. A leaf lost without onClose must not replay an older snapshot.
        this.saveClosedWorkspace(null);
        this.host.onInitialized();
        return;
      }
    });
    this.lifecycle = { phase: 'restoring', revision, promise };
    try {
      await promise;
    } finally {
      if ('promise' in this.lifecycle && this.lifecycle.promise === promise) {
        // Only a new state delivery can retry a failed restore.
        this.lifecycle = { phase: 'failed', revision };
      }
      if (this.isCurrent(revision)) this.releaseWaiters();
    }
  }

  private saveClosedWorkspace(state: AppTabManagerState | null): void {
    try {
      this.host.getPlugin().app.saveLocalStorage(CLOSED_WORKSPACE_KEY, state ? encodeWorkspace(state) : null);
    } catch {
      // Unavailable local storage must not block opening or saving the layout.
    }
  }

  private startupPlan(delivered: AppTabManagerState | null): AppTabManagerState | null {
    const { app, settings } = this.host.getPlugin();
    if (!settings.restoreTabsOnStartup) return null;
    if (delivered || this.host.hasOtherChatLeaf()) return delivered;
    try {
      return decodeTabWorkspaceViewState(app.loadLocalStorage(CLOSED_WORKSPACE_KEY));
    } catch {
      return null;
    }
  }

  private async restore(
    revision: number,
    delivery: { plan: AppTabManagerState | null },
    reopeningState?: AppTabManagerState,
  ): Promise<void> {
    const tabManager = this.host.getTabManager();
    if (!tabManager) return;
    const isStillCurrent = (): boolean => (
      this.isCurrent(revision)
      && this.host.getTabManager() === tabManager
      && this.delivery === delivery
    );
    const restorePlan = reopeningState ?? this.startupPlan(delivery.plan) ?? { openTabs: [], activeTabId: null };
    delivery.plan = restorePlan;
    const conversationIds = Array.from(new Set(
      restorePlan.openTabs
        .map(({ conversationId }) => conversationId)
        .filter((id): id is string => id !== null),
    ));
    if (conversationIds.length > 0) {
      await this.host.getPlugin().ensureConversationMetadataLoaded(conversationIds);
    }
    if (!isStillCurrent()) return;

    // restoreState admits the complete identity set synchronously before activation awaits.
    // From this handoff onward live membership, not later Obsidian deliveries, owns it.
    if (this.lifecycle.phase !== 'restoring') return;
    this.lifecycle.phase = 'admitted';
    await tabManager.restoreState(restorePlan);
    if (!isStillCurrent()) return;

    const tabBar = this.host.getTabBar();
    tabBar?.expandTitles(restorePlan.expandedTitleTabIds ?? []);
    delivery.plan = null;
    this.persist(tabManager, this.persistence);
  }

  /** Defers restoration until Obsidian finishes restoring the startup layout. */
  private async initializeAfterLayout(revision: number): Promise<void> {
    const { workspace } = this.host.getPlugin().app;
    if (workspace.layoutReady) {
      await this.initialize(revision);
      return;
    }
    workspace.onLayoutReady(() => {
      void this.initialize(revision).catch(() => undefined);
    });
  }

  private capture(
    tabManager: Pick<TabManager, 'getPersistedState'> | null,
    tabBar: TabWorkspaceTitleState | null = this.host.getTabBar(),
  ): AppTabManagerState | null {
    const state = tabManager?.getPersistedState();
    if (!state) return null;
    if (state.openTabs.length > 0 && state.activeTabId === null) return null;

    const openTabIds = new Set(state.openTabs.map(tab => tab.tabId));
    const expandedTitleTabIds = (tabBar?.getExpandedTitleTabIds() ?? [])
      .filter(tabId => openTabIds.has(tabId));
    return {
      ...state,
      ...(expandedTitleTabIds.length > 0 ? { expandedTitleTabIds } : {}),
    };
  }
}
