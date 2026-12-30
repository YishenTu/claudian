import type { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderHistoryPathContext, ProviderId } from '@/core/providers/types';
import type { ChatRole, Conversation, SessionMetadata } from '@/core/types';

/** The repository stores flat session fields. Its public reads resolve the owner's current context. */
export type ConversationRecord = Omit<Conversation, 'chatMembership'> &
  Pick<SessionMetadata, 'orchestratorId' | 'taskFolderPath'> & { chatRole?: ChatRole };

/** Provider catalog lookups the conversation repository depends on. */
export type ConversationProviderCatalog = Pick<
  typeof ProviderRegistry,
  'getConversationHistoryService' | 'getRegisteredProviderIds'
>;

/** Provider settings policy the conversation repository depends on. */
export type ConversationProviderSettings = Pick<
  typeof ProviderSettingsCoordinator,
  'getProviderSettingsSnapshot'
>;

/**
 * Repository-owned record access and write fences shared with its collaborators.
 * Collaborators mutate records only inside these fences; the repository remains
 * the single mutation authority and the owner of every generation.
 */
export interface ConversationRecordFence {
  getRecord(id: string): ConversationRecord | null;
  getGeneration(id: string): number;
  /** The record is still the repository's projection and its generation is unchanged. */
  isCurrent(conversation: ConversationRecord, generation: number): boolean;
  /** The record is live or retained for deletion rollback. */
  isRetained(conversation: ConversationRecord): boolean;
  canWrite(conversation: ConversationRecord): boolean;
  /** No live, deleting, or deleted record owns this id. */
  canAdopt(id: string): boolean;
  enqueuePersistence<T>(id: string, operation: () => Promise<T>): Promise<T>;
  writeMetadata(conversation: ConversationRecord): Promise<void>;
  getSettings(): Record<string, unknown>;
  getVaultPath(): string | null;
  getHistoryPathContext(providerId: ProviderId, vaultPath: string | null): ProviderHistoryPathContext;
}
