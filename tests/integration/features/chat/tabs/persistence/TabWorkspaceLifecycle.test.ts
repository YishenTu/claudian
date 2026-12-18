import { deferred } from '@test/helpers/async';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { App } from 'obsidian';

import type { AppTabManagerState } from '@/core/bootstrap/tabManagerState';
import { TabWorkspaceLifecycle } from '@/features/chat/tabs/persistence/TabWorkspaceLifecycle';

async function createHarness(options: {
  manager?: Record<string, unknown> | null;
  tabBar?: Record<string, unknown> | null;
  plugin?: Record<string, unknown>;
} = {}) {
  const app = new App();
  const workspace = Object.assign(app.workspace, {
    layoutReady: true,
    onLayoutReady: vi.fn(),
    requestSaveLayout: Object.assign(vi.fn(), { run: vi.fn() }),
  });
  const plugin = await createChatFeatureHost({
    app,
    ensureConversationMetadataLoaded: vi.fn().mockResolvedValue(undefined),
    settings: { restoreTabsOnStartup: true },
    ...options.plugin,
  });
  const host = {
    manager: options.manager ?? null,
    tabBar: options.tabBar ?? null,
    onInitialized: vi.fn(),
  };
  const lifecycle = new TabWorkspaceLifecycle({
    getPlugin: () => plugin,
    hasOtherChatLeaf: () => false,
    getTabManager: () => host.manager as never,
    getTabBar: () => host.tabBar as never,
    onInitialized: host.onInitialized,
  });
  return { host, lifecycle, plugin, workspace };
}

const viewState = (state: AppTabManagerState) => ({ tabWorkspace: { version: 1, ...state } });

describe('TabWorkspaceLifecycle', () => {
  describe('delivered view state', () => {
    it('keeps a valid delivered plan authoritative until tab identities are admitted', async () => {
      const state = {
        activeTabId: 'tab-2',
        openTabs: [
          { conversationId: 'conversation-1', tabId: 'tab-1' },
          { conversationId: 'conversation-2', tabId: 'tab-2' },
        ],
      };
      const { host, lifecycle } = await createHarness();

      await lifecycle.setState(viewState(state));
      host.manager = { getPersistedState: () => ({ activeTabId: null, openTabs: [] }) };

      expect(lifecycle.getState()).toEqual(viewState(state));
    });

    it.each([
      ['an unsupported version', { version: 2, activeTabId: 'future-tab', openTabs: [{ conversationId: null, tabId: 'future-tab' }] }],
      ['a malformed entry', {
        version: 1,
        activeTabId: 'tab-1',
        openTabs: [{ conversationId: 'conversation-1', tabId: 'tab-1' }, { conversationId: 42, tabId: 'tab-2' }],
      }],
    ])('starts fresh from %s', async (_label, tabWorkspace) => {
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const { lifecycle, plugin } = await createHarness({
        manager: { restoreState, getPersistedState: () => ({ activeTabId: null, openTabs: [] }) },
      });
      vi.spyOn(plugin.app, 'loadLocalStorage').mockReturnValue(viewState({
        activeTabId: 'closed', openTabs: [{ tabId: 'closed', conversationId: null }],
      }).tabWorkspace);

      await lifecycle.setState({ tabWorkspace });

      expect(restoreState).toHaveBeenCalledWith({ activeTabId: null, openTabs: [] });
    });

    it('publishes the open working set with only the expanded titles still open', async () => {
      const state = {
        activeTabId: 'tab-2',
        openTabs: [
          { conversationId: 'conversation-1', tabId: 'tab-1' },
          { conversationId: null, draftModel: 'codex:gpt-5', tabId: 'tab-2' },
        ],
      };
      const { lifecycle } = await createHarness({
        manager: { getPersistedState: () => state },
        tabBar: { getExpandedTitleTabIds: () => ['tab-2', 'preview-tab'] },
      });

      expect(lifecycle.getState()).toEqual(viewState({ ...state, expandedTitleTabIds: ['tab-2'] }));
    });

    it('keeps live persistence authoritative after another delivery to an initialized view', async () => {
      const live = { activeTabId: 'live-tab', openTabs: [{ conversationId: null, tabId: 'live-tab' }] };
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const { lifecycle } = await createHarness({ manager: { restoreState, getPersistedState: () => live } });
      await lifecycle.setState({});
      const update = vi.fn();

      await lifecycle.setState(viewState({
        activeTabId: 'old-tab',
        openTabs: [{ conversationId: 'old-conversation', tabId: 'old-tab' }],
      }));
      lifecycle.persist(undefined, { update });

      expect(restoreState).toHaveBeenCalledTimes(1);
      expect(lifecycle.getState()).toEqual(viewState(live));
      expect(update).toHaveBeenCalledWith(live);
    });
  });

  describe('restore', () => {
    it('restores every open tab and prepares every bound conversation independently of layout', async () => {
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const expandTitles = vi.fn();
      const state = {
        activeTabId: 'tab-2',
        openTabs: [
          { conversationId: 'conversation-1', tabId: 'tab-1' },
          { conversationId: 'conversation-2', tabId: 'tab-2' },
          { conversationId: null, draftModel: 'codex:gpt-5', tabId: 'tab-3', label: 'Scratch' },
        ],
        expandedTitleTabIds: ['tab-1'],
      };
      const { host, lifecycle, plugin } = await createHarness({
        manager: { restoreState, getPersistedState: () => state },
        tabBar: { getExpandedTitleTabIds: () => [], expandTitles },
      });

      await lifecycle.setState(viewState(state));

      expect(plugin.ensureConversationMetadataLoaded).toHaveBeenCalledWith(['conversation-1', 'conversation-2']);
      expect(restoreState).toHaveBeenCalledWith(state);
      expect(expandTitles).toHaveBeenCalledWith(['tab-1']);
      expect(host.onInitialized).toHaveBeenCalledTimes(1);
      expect(vi.mocked(plugin.ensureConversationMetadataLoaded).mock.invocationCallOrder[0])
        .toBeLessThan(restoreState.mock.invocationCallOrder[0]);
    });

    it('starts fresh without preparing saved conversations when restore is off', async () => {
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const { lifecycle, plugin } = await createHarness({
        plugin: { settings: { restoreTabsOnStartup: false } },
        manager: { restoreState, getPersistedState: () => ({ activeTabId: null, openTabs: [] }) },
      });

      await lifecycle.setState(viewState({
        activeTabId: 'tab-1',
        openTabs: [{ conversationId: 'conversation-1', tabId: 'tab-1' }],
      }));

      expect(plugin.ensureConversationMetadataLoaded).not.toHaveBeenCalled();
      expect(restoreState).toHaveBeenCalledWith({ activeTabId: null, openTabs: [] });
    });

    it('defers restoring delivered state until the startup layout is ready', async () => {
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const state = { activeTabId: 'tab-1', openTabs: [{ conversationId: null, tabId: 'tab-1' }] };
      const { host, lifecycle, workspace } = await createHarness({
        manager: { restoreState, getPersistedState: () => state },
      });
      const initialized = deferred();
      host.onInitialized.mockImplementation(() => initialized.resolve());
      workspace.layoutReady = false;

      await lifecycle.setState(viewState(state));
      expect(restoreState).not.toHaveBeenCalled();

      workspace.layoutReady = true;
      for (const [ready] of workspace.onLayoutReady.mock.calls) ready();
      await initialized.promise;

      expect(restoreState).toHaveBeenCalledWith(state);
      expect(host.onInitialized).toHaveBeenCalledTimes(1);
    });
  });

  describe('shutdown snapshot', () => {
    const pendingState = {
      activeTabId: 'restored-2',
      openTabs: [
        { conversationId: 'conversation-1', tabId: 'restored-1' },
        { conversationId: 'conversation-2', tabId: 'restored-2' },
      ],
    };

    it.each([
      ['zero admitted tabs', { activeTabId: null, openTabs: [] }],
      ['partially admitted inactive tabs', {
        activeTabId: null,
        openTabs: [{ conversationId: 'conversation-1', tabId: 'restored-1' }],
      }],
    ])('keeps the complete pending restore plan over %s', async (_label, admitted) => {
      const { host, lifecycle } = await createHarness();
      await lifecycle.setState(viewState(pendingState));
      const manager = {
        drainForShutdownSnapshot: vi.fn().mockResolvedValue(undefined),
        getPersistedState: vi.fn().mockReturnValue(admitted),
        sealShutdownSnapshot: vi.fn(),
      };
      host.manager = manager;
      const persistence = { flush: vi.fn().mockResolvedValue(undefined), update: vi.fn() };

      await lifecycle.snapshotForShutdown(manager as never, persistence);
      host.manager = null;

      expect(persistence.update).toHaveBeenCalledWith(pendingState);
      expect(persistence.flush).toHaveBeenCalledTimes(1);
      expect(manager.sealShutdownSnapshot).toHaveBeenCalledTimes(1);
      expect(lifecycle.getState()).toEqual(viewState(pendingState));
    });

    it('drains, then seals and flushes the single identity a reopen restores', async () => {
      const drained = { activeTabId: 'tab-1', openTabs: [{ conversationId: null, tabId: 'tab-1' }] };
      const late = { activeTabId: 'late-tab', openTabs: [{ conversationId: null, tabId: 'late-tab' }] };
      const restoreState = vi.fn().mockResolvedValue(undefined);
      const manager = {
        drainForShutdownSnapshot: vi.fn().mockResolvedValue(undefined),
        getPersistedState: vi.fn().mockReturnValueOnce(drained).mockReturnValue(late),
        restoreState,
        sealShutdownSnapshot: vi.fn(),
      };
      const { host, lifecycle } = await createHarness();
      host.manager = manager;
      const persistence = { flush: vi.fn().mockResolvedValue(undefined), update: vi.fn() };

      lifecycle.beginClose();
      await lifecycle.snapshotForShutdown(manager as never, persistence);
      host.manager = null;

      expect(manager.drainForShutdownSnapshot.mock.invocationCallOrder[0])
        .toBeLessThan(manager.sealShutdownSnapshot.mock.invocationCallOrder[0]);
      expect(persistence.update).toHaveBeenCalledTimes(1);
      expect(persistence.update).toHaveBeenCalledWith(drained);
      expect(lifecycle.getState()).toEqual(viewState(drained));

      host.manager = manager;
      await lifecycle.completeOpen(lifecycle.beginOpen());
      expect(restoreState).toHaveBeenCalledWith(drained);
    });

    it('stops publishing the previous close snapshot once a reopen restores live membership', async () => {
      const finalized = { activeTabId: 'tab-1', openTabs: [{ conversationId: null, tabId: 'tab-1' }] };
      const live = { activeTabId: null as string | null, openTabs: finalized.openTabs };
      const manager = {
        drainForShutdownSnapshot: vi.fn().mockResolvedValue(undefined),
        getPersistedState: vi.fn().mockReturnValue(finalized),
        restoreState: vi.fn().mockResolvedValue(undefined),
        sealShutdownSnapshot: vi.fn(),
      };
      const { host, lifecycle } = await createHarness({ manager });
      lifecycle.beginClose();
      await lifecycle.snapshotForShutdown(manager as never, null);

      const opening = lifecycle.beginOpen();
      await lifecycle.completeOpen(opening);
      expect(lifecycle.isInitialized(opening.revision)).toBe(true);
      // Live membership without a restorable active tab has no snapshot to publish.
      manager.getPersistedState.mockReturnValue(live);
      host.manager = manager;

      expect(lifecycle.getState()).toEqual({});
    });
  });
});
