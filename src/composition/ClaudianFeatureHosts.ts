import type { App } from 'obsidian';

import type { ConversationRepository } from '@/app/conversations/ConversationRepository';
import type { ConversationService } from '@/app/conversations/ConversationService';
import type { ProfileService } from '@/app/profiles/ProfileService';
import type { ProjectService } from '@/app/projects/ProjectService';
import type { ChatModelSelectionCoordinator } from '@/app/settings/ChatModelSelectionCoordinator';
import type { EnvironmentSettingsService } from '@/app/settings/EnvironmentSettingsService';
import type { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import type { SharedAppStorage } from '@/core/bootstrap/storage';
import type { AccountUsage } from '@/core/providers/AccountUsage';
import { resolveConversationModel } from '@/core/providers/conversationModel';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderId } from '@/core/providers/types';
import type {
  ChatContextUpdate,
  ChatParticipants,
  ClaudianSettings,
  Conversation,
  ConversationCreateInput,
  ConversationMatchFields,
  ConversationMeta,
  ConversationMetadataSnapshot,
  ConversationMutablePatch,
  ConversationSummary,
  StoredChatModelSelection,
} from '@/core/types';
import type { ChatFeatureHost, ChatProjects, ChatSessionRuntimes } from '@/features/chat/ChatFeatureHost';
import type { SessionToolBinding } from '@/features/chat/ChatSessionHost';
import type { ClaudianView } from '@/features/chat/ClaudianView';
import type { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import type { HumanInbox } from '@/features/chat/session-messaging/ChatInbox';
import type { ScheduledPrompts } from '@/features/chat/session-messaging/ScheduledTasks';
import type { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import type { SessionRuntimePool } from '@/features/chat/sessions/SessionRuntimePool';
import type { ZenModeSource } from '@/features/chat/zen/types';
import type { ZenModeController } from '@/features/chat/zen/ZenModeController';
import type { FeatureHost } from '@/features/FeatureHost';

import type { AgentSkillResources } from './AgentSkillResources';
import type { ClaudianViews } from './ClaudianViews';

export interface FeatureHostDomains {
  readonly app: App;
  readonly providerHost: ProviderHost;
  readonly storage: SharedAppStorage;
  readonly profiles: ProfileService;
  readonly settings: Pick<SettingsCoordinator<ClaudianSettings>, 'getCommittedSettings' | 'mutate'>;
  readonly environment: Pick<EnvironmentSettingsService, 'getActiveEnvironmentVariables'>;
  readonly agentSkills: AgentSkillResources;
  readonly conversations: Pick<ConversationService, 'getConversationSummary'>;
  readonly views: ClaudianViews;
  notifyProviderChatOptionsChanged(providerId: ProviderId): Promise<void>;
}

export interface ChatFeatureHostDomains extends FeatureHostDomains {
  readonly sessionRuntimes: SessionRuntimePool;
  readonly sessionMessaging: SessionMessagingService;
  readonly conversations: ConversationService;
  readonly executionPersistence: ConversationRepository;
  readonly chatModelSelection: ChatModelSelectionCoordinator;
  readonly conversationLifecycle: ConversationLifecycle;
  readonly zenMode: Pick<ZenModeController, 'register'>;
  readonly projects: ProjectService;
  readonly accountUsage: AccountUsage;
  refreshModelControls(providerId: ProviderId): void;
  openSettings(tab?: 'profiles'): void;
}

/** Feature-neutral application capabilities for settings, inline edit, and chat. */
export class ClaudianFeatureHost implements FeatureHost {
  readonly app: App;
  readonly providerHost: ProviderHost;
  readonly storage: SharedAppStorage;
  readonly profiles: ProfileService;

  constructor(protected readonly domains: FeatureHostDomains) {
    this.app = domains.app;
    this.providerHost = domains.providerHost;
    this.storage = domains.storage;
    this.profiles = domains.profiles;
  }

  get settings(): Readonly<ClaudianSettings> {
    return this.domains.settings.getCommittedSettings();
  }

  mutateSettings(mutation: (settings: ClaudianSettings) => void | Promise<void>): Promise<void> {
    return this.domains.settings.mutate(mutation);
  }

  getActiveEnvironmentVariables(providerId?: ProviderId): string {
    return this.domains.environment.getActiveEnvironmentVariables(providerId);
  }

  notifyAgentSkillsChanged(): Promise<void> {
    return this.domains.agentSkills.notifyChanged();
  }

  notifyProviderChatOptionsChanged(providerId: ProviderId): void {
    void this.domains.notifyProviderChatOptionsChanged(providerId);
  }

  getActiveModelSelection(): StoredChatModelSelection | null {
    const tab = this.domains.views.getView()?.getActiveTab();
    if (!tab) return null;
    const conversation = tab.conversationId
      ? this.domains.conversations.getConversationSummary(tab.conversationId)
      : null;
    const providerId = conversation?.providerId ?? tab.providerId;
    if (!providerId) return null;
    const model = conversation
      ? resolveConversationModel(this.settings, providerId, conversation).model
      : tab.draftModel;
    return model ? { providerId, model } : null;
  }
}

/** Chat capabilities: conversations, execution persistence, tab workspace state, and views. */
export class ClaudianChatFeatureHost extends ClaudianFeatureHost implements ChatFeatureHost {
  readonly sessionRuntimes: ChatSessionRuntimes;
  readonly chatModelSelection: ChatModelSelectionCoordinator;
  readonly executionPersistence: ConversationRepository;
  readonly conversationLifecycle: ConversationLifecycle;
  readonly projects: ChatProjects;
  readonly inbox: HumanInbox;
  readonly scheduledPrompts: ScheduledPrompts;
  readonly accountUsage: AccountUsage;

  constructor(protected readonly domains: ChatFeatureHostDomains) {
    super(domains);
    this.sessionRuntimes = domains.sessionRuntimes;
    this.chatModelSelection = domains.chatModelSelection;
    this.executionPersistence = domains.executionPersistence;
    this.conversationLifecycle = domains.conversationLifecycle;
    this.projects = domains.projects;
    this.accountUsage = domains.accountUsage;
    this.inbox = domains.sessionMessaging.inbox;
    this.scheduledPrompts = domains.sessionMessaging.scheduledPrompts;
  }

  openSettings(tab?: 'profiles'): void {
    this.domains.openSettings(tab);
  }

  getAgentSkillResourceGeneration(): number {
    return this.domains.agentSkills.getGeneration();
  }

  bindSessionTools(conversationId: string): SessionToolBinding {
    return this.domains.sessionMessaging.bindSessionTools(conversationId);
  }

  refreshModelControls(providerId: ProviderId): void {
    this.domains.refreshModelControls(providerId);
  }

  createConversation(options?: ConversationCreateInput): Promise<Conversation> {
    return this.domains.conversations.createConversation(options);
  }

  assignConversationToCurrentDevice(id: string): Promise<boolean> {
    return this.domains.conversations.assignConversationToCurrentDevice(id);
  }

  deleteConversation(id: string): Promise<void> {
    return this.domains.conversations.deleteConversation(id);
  }

  renameConversation(id: string, title: string, source?: 'user' | 'fallback'): Promise<void> {
    return this.domains.conversations.renameConversation(id, title, source);
  }

  updateChatContext(id: string, change: ChatContextUpdate): Promise<void> {
    return this.domains.conversations.updateChatContext(id, change);
  }

  completeConversationTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void> {
    return this.domains.conversations.completeConversationTitleGeneration(id, expectedTitle, title);
  }

  setLinkedContentPinned(contentPath: string, isPinned: boolean): Promise<void> {
    return this.domains.conversations.setLinkedContentPinned(contentPath, isPinned);
  }

  getWorkspaceConversationIds(): ReadonlySet<string> {
    return this.domains.views.getWorkspaceConversationIds();
  }

  updateConversation(id: string, updates: ConversationMutablePatch, options?: { retainHistory?: boolean }): Promise<void> {
    return this.domains.conversations.updateConversation(id, updates, options);
  }

  async getConversationById(id: string): Promise<Conversation | null> {
    // An open session owns its transcript; the repository holds no copy of it.
    const runtime = this.domains.sessionRuntimes.get(id);
    const model = runtime?.conversationId === id ? runtime.peekModel : null;
    if (model?.hydrationState === 'ready') {
      const metadata = this.domains.conversations.getConversationMetadata(id);
      return metadata && { ...metadata, messages: [...model.state.messages] };
    }
    return this.domains.conversations.getConversationById(id);
  }

  loadConversationForSession(id: string): Promise<Conversation | null> {
    return this.domains.conversations.loadConversationForSession(id);
  }

  withRecoveredModel<T>(id: string, accept: (summary: ConversationSummary | null) => Promise<T>): Promise<T> {
    return this.domains.conversations.withRecoveredModel(id, accept);
  }

  getReconciledConversation(id: string): Promise<ConversationMetadataSnapshot | null> {
    return this.domains.conversations.getReconciledConversation(id);
  }

  getConversationSummary(id: string): ConversationSummary | null {
    return this.domains.conversations.getConversationSummary(id);
  }

  getConversationMetadata(id: string): ConversationMetadataSnapshot | null {
    return this.domains.conversations.getConversationMetadata(id);
  }

  getConversationList(): ConversationMeta[] {
    return this.domains.conversations.getConversationList();
  }

  findConversations(matches: (conversation: ConversationMatchFields) => boolean): ConversationMeta[] {
    return this.domains.conversations.findConversations(matches);
  }

  loadConversationList(): Promise<ConversationMeta[]> {
    return this.domains.conversations.loadConversationList();
  }

  loadChatParticipants(callerId: string, path?: string): Promise<ChatParticipants> {
    const { conversations, sessionRuntimes } = this.domains;
    return conversations.loadChatParticipants(callerId, path, id => sessionRuntimes.isRunning(id));
  }

  ensureConversationMetadataLoaded(conversationIds: readonly string[]): Promise<void> {
    return this.domains.conversations.ensureConversationMetadataLoaded(conversationIds);
  }

  registerZenModeSource(source: ZenModeSource): () => void {
    return this.domains.zenMode.register(source);
  }

  getView(): ClaudianView | null {
    return this.domains.views.getView();
  }

  getAllViews(): ClaudianView[] {
    return this.domains.views.getAllViews();
  }

  findConversationAcrossViews(conversationId: string): { view: ClaudianView; tabId: string } | null {
    return this.domains.views.findConversationAcrossViews(conversationId);
  }
}
