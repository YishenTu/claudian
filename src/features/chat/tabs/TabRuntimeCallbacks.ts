import type { NewChatKind } from '@/features/chat/ChatFeatureHost';
import { type ForkTargetHost, openForkTarget } from '@/features/chat/tabs/forking/ForkTarget';
import type { TabCommandDiscovery } from '@/features/chat/tabs/TabCommandDiscovery';
import type { TabMembership } from '@/features/chat/tabs/TabMembership';
import type { TabProviderPresence } from '@/features/chat/tabs/TabProviderPresence';
import type { TabRuntimeFactoryOptions } from '@/features/chat/tabs/TabRuntimeFactory';
import type { AssembledTabRuntime, TabManagerCallbacks } from '@/features/chat/tabs/types';

/** Manager collaborators that runtime events reach; liveness is revalidated through `membership`. */
export interface TabRuntimeCallbackHost {
  readonly membership: TabMembership;
  readonly callbacks: TabManagerCallbacks;
  readonly commandDiscovery: TabCommandDiscovery;
  readonly providerPresence: TabProviderPresence;
  readonly forkTargetHost: ForkTargetHost;
  openPicked(conversationId: string, sourceTab: AssembledTabRuntime): Promise<void>;
  startNew(sourceTab: AssembledTabRuntime, kind: NewChatKind): Promise<void>;
}

export type TabRuntimeCallbacks = Omit<
  TabRuntimeFactoryOptions,
  | 'plugin' | 'containerEl' | 'component' | 'mentionDataProvider' | 'conversation' | 'tabId'
  | 'initialState' | 'draftModel' | 'providerId' | 'lifecycleState'
>;

/**
 * Translates one runtime's events into manager publications. Requests (fork, open, new) require
 * a live tab; state reports require a mutable one, so a closing tab can still record terminal
 * state; identity reports stay accepted until the shutdown snapshot is sealed.
 */
export function createTabRuntimeCallbacks(
  host: TabRuntimeCallbackHost,
  getRuntime: () => AssembledTabRuntime | null,
): TabRuntimeCallbacks {
  const { membership, callbacks, commandDiscovery, providerPresence } = host;
  const liveRuntime = (): AssembledTabRuntime | null => {
    const runtime = getRuntime();
    return runtime && membership.isTabAlive(runtime) ? runtime : null;
  };
  return {
    getProviderCatalogConfig: tab => commandDiscovery.getProviderCatalogConfig(tab),
    isRuntimeLive: runtime => membership.isTabAlive(runtime),
    forkRequestCallback: (forkContext) => {
      const sourceTab = liveRuntime();
      return sourceTab ? openForkTarget(host.forkTargetHost, sourceTab, forkContext) : Promise.resolve();
    },
    openConversation: async (id) => {
      const sourceTab = liveRuntime();
      if (sourceTab) await host.openPicked(id, sourceTab);
    },
    startNewConversation: async kind => {
      const sourceTab = liveRuntime();
      if (sourceTab) await host.startNew(sourceTab, kind);
    },
    onStreamingChanged: (runtime, isStreaming) => {
      if (membership.isTabStateMutable(runtime)) callbacks.onTabStreamingChanged?.(runtime.id, isStreaming);
    },
    onWorkChanged: (runtime) => {
      if (membership.isTabStateMutable(runtime)) callbacks.onTabWorkChanged?.(runtime.id);
    },
    onRewindingChanged: (runtime, isRewinding) => {
      if (membership.isTabStateMutable(runtime)) callbacks.onTabRewindingChanged?.(runtime.id, isRewinding);
    },
    onAttentionChanged: (runtime, attention) => {
      if (membership.isTabStateMutable(runtime)) callbacks.onTabAttentionChanged?.(runtime.id, attention);
    },
    onConversationIdChanged: (runtime, conversationId) => {
      if (!membership.isOwned(runtime)) return;
      const destroyed = membership.isDestroyed();
      if (destroyed && !membership.isShutdownSnapshotOpen()) return;
      if (!destroyed) commandDiscovery.invalidateTab(runtime.id);
      callbacks.onTabConversationChanged?.(runtime.id, conversationId);
      providerPresence.startForTab(runtime);
    },
    onDraftModelChanged: (runtime, draftModel) => {
      if (!membership.isTabStateMutable(runtime)) return;
      callbacks.onTabDraftChanged?.(runtime.id, draftModel);
      providerPresence.startForTab(runtime);
    },
    onCommandContextChanged: (runtime) => {
      commandDiscovery.invalidateTab(runtime.id);
    },
    onContextChanged: (runtime) => {
      if (membership.isTabStateMutable(runtime)) callbacks.onTabContextChanged?.(runtime.id);
    },
    onProviderChanged: async (runtime, providerId) => {
      if (!membership.isTabAlive(runtime)) return;
      commandDiscovery.invalidateTab(runtime.id);
      if (!await providerPresence.ensureWorkspaceServices(runtime, providerId)) return;
      callbacks.onTabProviderChanged?.(runtime.id, providerId);
    },
  };
}
