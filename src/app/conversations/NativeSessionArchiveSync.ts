import type {
  ProviderId,
  ProviderSessionArchive,
  ProviderSessionArchiveChange,
} from '../../core/providers/types';
import type { ConversationMetadataSnapshot } from '../../core/types';

export interface NativeSessionArchiveSyncDeps {
  getConversation(id: string): ConversationMetadataSnapshot | null;
  /** Null when the provider has no native archive; may initialize provider services. */
  getSessionArchive(providerId: ProviderId): Promise<ProviderSessionArchive | null>;
  onFailure(providerId: ProviderId, error: unknown): void;
}

/**
 * Mirrors committed application archive state onto provider-native sessions.
 * Batches run one at a time and read the latest committed state, so native results cannot
 * finish out of commit order. Failures are reported without rolling back application state.
 */
export class NativeSessionArchiveSync {
  private readonly pending = new Set<string>();
  private state:
    | { phase: 'idle' }
    | { phase: 'draining' | 'disposed'; promise: Promise<void> } = { phase: 'idle' };

  constructor(private readonly deps: NativeSessionArchiveSyncDeps) {}

  /** Resolves once these sessions, and any queued alongside them, have been mirrored. */
  sync(ids: Iterable<string>): Promise<void> {
    if (this.state.phase === 'disposed') return Promise.resolve();
    for (const id of ids) this.pending.add(id);
    if (this.state.phase === 'draining') return this.state.promise;
    if (!this.pending.size) return Promise.resolve();
    this.state = { phase: 'draining', promise: this.#drain() };
    return this.state.promise;
  }

  /** Stops admission and finishes already admitted work before provider services shut down. */
  dispose(): Promise<void> {
    const promise = this.state.phase === 'idle' ? Promise.resolve() : this.state.promise;
    this.state = { phase: 'disposed', promise };
    return promise;
  }

  async #drain(): Promise<void> {
    try {
      while (this.pending.size > 0) {
        const ids = [...this.pending];
        this.pending.clear();
        const changesByProvider = new Map<ProviderId, ProviderSessionArchiveChange[]>();
        for (const id of ids) {
          const conversation = this.deps.getConversation(id);
          if (!conversation) continue;
          const changes = changesByProvider.get(conversation.providerId) ?? [];
          changes.push({
            conversation: {
              sessionId: conversation.sessionId,
              providerState: conversation.providerState,
              resumeAtMessageId: conversation.resumeAtMessageId,
            },
            isArchived: conversation.isArchived === true,
          });
          changesByProvider.set(conversation.providerId, changes);
        }
        await Promise.all([...changesByProvider].map(
          ([providerId, changes]) => this.#apply(providerId, changes),
        ));
      }
    } finally {
      // Cleared in the same tick as the empty check so a later sync() starts a new drain.
      if (this.state.phase === 'draining') this.state = { phase: 'idle' };
    }
  }

  async #apply(providerId: ProviderId, changes: ProviderSessionArchiveChange[]): Promise<void> {
    try {
      const archive = await this.deps.getSessionArchive(providerId);
      await archive?.setSessionsArchived(changes);
    } catch (error) {
      this.deps.onFailure(providerId, error);
    }
  }
}
