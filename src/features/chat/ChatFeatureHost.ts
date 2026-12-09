import type { ProviderId } from '@/core/providers/types';
import type {
  Conversation,
  ConversationMeta,
  ConversationMetadataSnapshot,
  ConversationMutablePatch,
  ConversationOrigin,
  ConversationSummary,
  ProjectMemoryOperations,
  ProjectMutations,
  ProjectReader,
  RoleMutations,
  RoleReader,
  StoredChatModelSelection,
} from '@/core/types';
import type { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import type { ChatExecutionPersistence } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { SessionToolBinding } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import type { ChatTab, TabManagerViewHost } from '@/features/chat/tabs/ChatTab';
import type { TabIdentity } from '@/features/chat/tabs/TabIdentity';
import type { ZenModeSource } from '@/features/chat/zen/types';
import type { FeatureHost } from '@/features/FeatureHost';

/** Tab identifier type. */
export type TabId = string;

export interface ChatModelSelectionPort {
  beginIntent(): number;
  commitIntent(
    intent: number,
    selection: StoredChatModelSelection,
    isStillValid: () => boolean,
  ): Promise<boolean>;
}

export interface ChatViewRefreshHost {
  notifyConversationListChanged(): void;
  /** Session status (open, running, attention) changed without changing the sessions listed. */
  notifySessionStatusChanged(): void;
  refreshModelSelector(providerId?: ProviderId): void;
  refreshDualPaneLayout(): void;
  updateHiddenCommands(): void;
  /** Re-renders shortcut hints that depend on the send-key setting. */
  refreshSendKeyHints(): void;
  invalidateProviderCommandCaches(providerIds?: ProviderId[]): void;
  invalidateProviderResources(providerIds: ProviderId[], generation: number): void;
}

export interface ChatTabManagerHost {
  canCreateTab(): boolean;
  resetConversationTabs(conversationId: string): Promise<void>;
  getAllTabs(): ChatTab[];
  getTabIdentities(): readonly Readonly<TabIdentity>[];
  getTab(tabId: TabId): ChatTab | null;
  getActiveTab(): ChatTab | null;
  getActiveTabId(): TabId | null;
  /** Replaces the active tab's conversation with a blank draft. */
  createNewConversation(): Promise<void>;
  isTabWorking(tabId: TabId): boolean;
  /** Owned, without an admitted close, and the manager is live: the tab may receive new work. */
  isTabLive(tabId: TabId): boolean;
  switchToTab(tabId: TabId): Promise<void>;
  /** Shows a tab's session the layout's way: the wide viewer for a narrow tab, otherwise the tab. */
  focusTab(tabId: TabId): Promise<void>;
  closeTab(tabId: TabId): Promise<boolean>;
  invalidateProviderResources(providerIds: ProviderId | ProviderId[], generation: number): void;
}

export interface ChatViewHost extends ChatViewRefreshHost, TabManagerViewHost {
  getActiveTab(): ChatTab | null;
  getTabManager(): ChatTabManagerHost | null;
  /** The tabs that replace and close commands target; null while the wide layout owns navigation. */
  getCompactTabManager(): ChatTabManagerHost | null;
  /** Starts a new conversation the active layout's way: a slot draft when wide, else a new tab. */
  startNewConversation(): Promise<void>;
  focusActiveInput(): void;
  /** Whether the compact tab bar is shown, counting restored tabs that are not assembled yet. */
  isTabBarVisible(): boolean;
  /** Closes the active compact tab as the tab bar does, offering Undo for a saved conversation. */
  closeActiveTab(): void;
  /** Whether a remembered user-closed tab can be reopened. */
  canReopenClosedTab(): boolean;
  /** Reopens the most recently closed tab that still has its conversation. */
  reopenClosedTab(): void;
  /** Starts inline renaming of the active tab's badge; false when no badge is shown for it. */
  renameActiveTab(): boolean;
  /** Toggles the right-hand session workbench drawer. */
  toggleWorkbench?(): void;
  /** Whether the right-hand session workbench drawer is currently open. */
  isWorkbenchOpen?(): boolean;
}

/** Session attachment and lookup; retirement and shutdown stay with the pool's main-owned callers. */
export type ChatSessionRuntimes = Pick<SessionRuntimePool, 'awaitConversationCreations' | 'awaitNativeHistoryBaseline' | 'acquire' | 'revalidate' | 'ensure' | 'release' | 'get' | 'getAttachment' | 'holdDraft'>;

/** Live project records, their mutations and memory; membership is written through `ConversationLifecycle`. */
export type ChatProjects = ProjectReader & ProjectMutations & ProjectMemoryOperations;

/** Live role records and mutations; conversation role assignment goes through `setConversationRole`. */
export type ChatRoles = RoleReader & RoleMutations;

/** Application capabilities chat needs on top of the feature-neutral `FeatureHost`. */
export interface ChatFeatureHost extends FeatureHost {
  /** Advances when vault skills change, invalidating provider command caches. */
  getAgentSkillResourceGeneration(): number;
  readonly sessionRuntimes: ChatSessionRuntimes;
  bindSessionTools(conversationId: string): SessionToolBinding;
  readonly chatModelSelection: ChatModelSelectionPort;
  createConversation(options?: {
    providerId?: ProviderId;
    sessionId?: string;
    selectedModel?: string;
    linkedContentPath?: string;
    /** Kept only when it names a live project at creation. */
    projectId?: string;
    /** Kept only when it names a live role at creation. */
    roleId?: string;
    origin?: ConversationOrigin;
  }): Promise<Conversation>;
  assignConversationToCurrentDevice(id: string): Promise<boolean>;
  /** Removes a record without tab policy; only for rolling back a conversation the caller created. */
  deleteConversation(id: string): Promise<void>;
  /** The single owner of user archive, restore, pin, and delete intents. */
  readonly conversationLifecycle: ConversationLifecycle;
  renameConversation(id: string, title: string): Promise<void>;
  /** Completes generation atomically; null records failure. A changed title takes precedence. */
  completeConversationTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void>;
  setLinkedContentPinned(contentPath: string, isPinned: boolean): Promise<void>;
  /** Sessions held by any chat pane's tabs, including unloaded panes and pending restoration. */
  getWorkspaceConversationIds(): ReadonlySet<string>;
  /**
   * `messages` is the saving session's transcript, which it keeps owning. `retainHistory` stores them instead as
   * history for a conversation no session has saved yet.
   */
  updateConversation(id: string, updates: ConversationMutablePatch, options?: { retainHistory?: boolean }): Promise<void>;
  /** An open session's live transcript, or history read from storage; nothing keeps the returned messages. */
  getConversationById(id: string): Promise<Conversation | null>;
  /** History for the session that will own it; the repository keeps no copy. */
  loadConversationForSession(id: string): Promise<Conversation | null>;
  /** Metadata after the native binding was checked and the model recovered, without reading history. */
  getReconciledConversation(id: string): Promise<ConversationMetadataSnapshot | null>;
  getConversationSummary(id: string): ConversationSummary | null;
  /** A detached copy without message history or any check of the native binding. */
  getConversationMetadata(id: string): ConversationMetadataSnapshot | null;
  getConversationList(): ConversationMeta[];
  ensureConversationMetadataLoaded(conversationIds: readonly string[]): Promise<void>;

  readonly executionPersistence: ChatExecutionPersistence;
  /** Resolve a conversation's raw `projectId` through `projects.get`; null means no project. */
  readonly projects: ChatProjects;
  /** Resolve a conversation's raw `roleId` through `roles.get`; null means no role. */
  readonly roles: ChatRoles;
  setConversationRole(id: string, roleId: string | null): Promise<void>;
  switchConversationProvider(
    id: string,
    options: { providerId: ProviderId; selectedModel?: string; roleId?: string | null },
  ): Promise<ConversationMetadataSnapshot | null>;

  /** Offers a view's presentation to the single zen workspace owner; returns its unregistration. */
  registerZenModeSource(source: ZenModeSource): () => void;

  getView(): ChatViewHost | null;
  getAllViews(): ChatViewHost[];
  findConversationAcrossViews(
    conversationId: string,
  ): { view: ChatViewHost; tabId: TabId } | null;
}
