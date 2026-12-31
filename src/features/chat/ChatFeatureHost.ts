import type { AccountUsage } from '@/core/providers/AccountUsage';
import type { ProviderId } from '@/core/providers/types';
import type {
  ChatContextUpdate,
  ChatParticipants,
  ConversationMatchFields,
  ConversationMeta,
  ConversationSummary,
  ProjectMemoryOperations,
  ProjectMutations,
  ProjectReader,
  StoredChatModelSelection,
} from '@/core/types';
import type { Profiles } from '@/core/types/Profile';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import type { ChatExecutionPersistence } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { HumanInbox } from '@/features/chat/session-messaging/ChatInbox';
import type { ScheduledPrompts } from '@/features/chat/session-messaging/ScheduledTasks';
import type { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import type { ChatTab, TabManagerViewHost } from '@/features/chat/tabs/ChatTab';
import type { TabIdentity } from '@/features/chat/tabs/TabIdentity';
import type { ZenModeSource } from '@/features/chat/zen/types';
import type { FeatureHost } from '@/features/FeatureHost';

/** Tab identifier type. */
export type TabId = string;

/** An explicit Quick Chat bypasses the configured default for new drafts. */
export type NewChatKind = 'default' | 'quick';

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
  /** Refreshes the shown chat after changes to its layout, chat options or note exclusions. */
  refreshChatContext(): void;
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
  /** Whether the layout has a session sidebar to hide or pin. */
  canToggleSessionSidebar(): boolean;
  /** Hides the wide layout's session sidebar, or pins it again. */
  toggleSessionSidebar(): void;
}

/** Session attachment and lookup; retirement and shutdown stay with the pool's main-owned callers. */
export type ChatSessionRuntimes = Pick<SessionRuntimePool, 'awaitConversationCreations' | 'acquire' | 'revalidate' | 'ensure' | 'release' | 'get' | 'getAttachment' | 'holdDraft'>;

/** Live project records, their mutations and memory; membership is written through `ConversationLifecycle`. */
export type ChatProjects = ProjectReader & ProjectMutations & ProjectMemoryOperations;

/** Chat composition, workspace and view capabilities in addition to those of a single session. */
export interface ChatFeatureHost extends FeatureHost, ChatSessionHost {
  /** Advances when vault skills change, invalidating provider command caches. */
  getAgentSkillResourceGeneration(): number;
  readonly sessionRuntimes: ChatSessionRuntimes;
  readonly chatModelSelection: ChatModelSelectionPort;
  assignConversationToCurrentDevice(id: string): Promise<boolean>;
  updateChatContext(id: string, change: ChatContextUpdate): Promise<void>;
  /** Removes a record without tab policy; only for rolling back a conversation the caller created. */
  deleteConversation(id: string): Promise<void>;
  /** The single owner of user archive, restore, pin, and delete intents. */
  readonly conversationLifecycle: ConversationLifecycle;
  setLinkedContentPinned(contentPath: string, isPinned: boolean): Promise<void>;
  /** Sessions held by any chat pane's tabs, including unloaded panes and pending restoration. */
  getWorkspaceConversationIds(): ReadonlySet<string>;
  /** Use the recovered model for admission without retaining a binding on validation failure. */
  withRecoveredModel<T>(id: string, accept: (summary: ConversationSummary | null) => Promise<T>): Promise<T>;
  /** The known sessions that match, for frequent reads: unlike the list, only matches are copied. */
  findConversations(matches: (conversation: ConversationMatchFields) => boolean): ConversationMeta[];
  /** Joins the startup scan for a one-shot list, returning known rows on a read failure. */
  loadConversationList(): Promise<ConversationMeta[]>;
  loadChatParticipants(callerId: string, path?: string): Promise<ChatParticipants>;

  readonly executionPersistence: ChatExecutionPersistence;
  readonly profiles: Profiles;
  readonly accountUsage: AccountUsage;
  /** Opens Claudian's settings on `tab`, or on the tab last shown. */
  openSettings(tab?: 'profiles'): void;
  /** Resolve a conversation's raw `projectId` through `projects.get`; null means no project. */
  readonly projects: ChatProjects;
  readonly inbox: HumanInbox;
  readonly scheduledPrompts: ScheduledPrompts;

  /** Offers a view's presentation to the single zen workspace owner; returns its unregistration. */
  registerZenModeSource(source: ZenModeSource): () => void;

  getView(): ChatViewHost | null;
  getAllViews(): ChatViewHost[];
  findConversationAcrossViews(
    conversationId: string,
  ): { view: ChatViewHost; tabId: TabId } | null;
}
