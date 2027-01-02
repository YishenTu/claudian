import type { ProviderSessionToolPort } from '@/core/execution';
import type { ProviderId } from '@/core/providers/types';
import type {
  Conversation,
  ConversationCreateInput,
  ConversationMeta,
  ConversationMetadataSnapshot,
  ConversationMutablePatch,
  ConversationSummary,
  ProjectReader,
} from '@/core/types';
import type { Profiles } from '@/core/types/Profile';
import type { FeatureHost } from '@/features/FeatureHost';

/** Session tools bound to one conversation; disposing releases the binding. */
export interface SessionToolBinding {
  readonly port: ProviderSessionToolPort;
  dispose(): void;
}

/** A session can run detached. Attachment, workspace navigation and pool lifetime belong to its host. */
export interface ChatSessionHost extends Pick<FeatureHost, 'app' | 'providerHost' | 'settings' | 'storage' | 'mutateSettings'> {
  readonly profiles: Pick<Profiles, 'get' | 'list' | 'lookupByName'>;
  readonly projects: Pick<ProjectReader, 'get' | 'onChanged'>;
  bindSessionTools(conversationId: string): SessionToolBinding;
  /** Re-renders open model controls after a provider's saved defaults change. */
  refreshModelControls(providerId: ProviderId): void;

  createConversation(options?: ConversationCreateInput): Promise<Conversation>;
  renameConversation(id: string, title: string, source?: 'user' | 'fallback'): Promise<void>;
  /** Completes generation atomically; null records failure. A changed title takes precedence. */
  completeConversationTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void>;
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
}
