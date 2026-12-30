import { StartupProfiler } from '../../core/performance/StartupProfiler';
import type {
  SessionMetadataReader,
  SessionMetadataReadResult,
} from '../storage/SessionStorage';
import type { ConversationRepository } from './ConversationRepository';

export interface SessionMetadataLoaderOptions {
  sessions: SessionMetadataReader;
  conversations: ConversationRepository;
  isUnloading(): boolean;
  whenLayoutReady(callback: () => void): void;
  onConversationListChanged(): void;
  onAllMetadataLoaded?(): void;
}

type MetadataScan =
  | { phase: 'pending' | 'incomplete' }
  | { phase: 'scheduled'; timer: number }
  | { phase: 'loading'; promise: Promise<void> }
  | { phase: 'compacting'; promise: Promise<void>; invalidIds: readonly string[] }
  | { phase: 'complete'; invalidIds: readonly string[] };

/**
 * Loads session metadata for the conversation repository: the deferred
 * background scan after layout and on-demand loading of individual
 * conversations.
 */
export class SessionMetadataLoader {
  /** Set once disposal stops admission. */
  private disposal: Promise<void> | null = null;
  private readonly requestedLoads = new Set<Promise<void>>();
  // Individual reads may run alongside the scan. Disposal joins both.
  private scan: MetadataScan = { phase: 'pending' };

  constructor(private readonly options: SessionMetadataLoaderOptions) {}

  get hasLoadedAll(): boolean {
    return this.scan.phase === 'compacting' || this.scan.phase === 'complete';
  }

  scheduleRemainingLoad(): void {
    if (this.scan.phase !== 'pending' || this.isStopped()) return;

    this.options.whenLayoutReady(() => {
      if (this.scan.phase !== 'pending' || this.isStopped()) return;
      const timer = window.setTimeout(() => {
        void this.startRemainingLoad().catch(() => undefined);
      }, 0);
      this.scan = { phase: 'scheduled', timer };
    });
  }

  /** Stop admission synchronously and join already-admitted repository operations. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    if (this.scan.phase === 'scheduled') {
      window.clearTimeout(this.scan.timer);
      this.scan = { phase: 'incomplete' };
    }
    this.disposal = Promise.allSettled([
      'promise' in this.scan ? this.scan.promise : undefined,
      ...this.requestedLoads,
    ]).then(() => undefined);
    return this.disposal;
  }

  private isStopped(): boolean {
    return this.disposal !== null || this.options.isUnloading();
  }

  private async loadRemaining(): Promise<void> {
    if (this.isStopped()) return;
    const { conversations } = this.options;
    const publication = conversations.beginMetadataScan();
    const scan = await this.options.sessions.scan({
      onBatch: records => {
        if (!this.isStopped()) publication.publishBatch(records);
      },
    });
    if (this.isStopped()) {
      return;
    }

    StartupProfiler.recordCount('session-metadata-count', scan.records.length);
    StartupProfiler.recordCount(
      'invalid-session-metadata-count',
      scan.invalidMetadataIds.length,
    );
    const checked = await this.options.sessions.revalidate(scan.records);
    if (this.isStopped()) return;
    let complete = scan.complete && !checked.some(result => result.status === 'unreadable');
    // Skipped files can include an owner. Resolve missing owners before inferring that their workers are ordinary.
    const canInferAbsence = complete && scan.invalidMetadataIds.length === 0;
    const finalized = await publication.finalize(checked, canInferAbsence);
    let changed = finalized.changed;
    if (this.isStopped()) return;
    if (!canInferAbsence) {
      const ids = scan.records.map(record => record.metadata.id);
      const owners = conversations.missingOrchestrators(ids);
      if (owners.length) {
        if (await this.loadMissing(owners)) changed = true;
        if (this.isStopped()) return;
        if (conversations.missingOrchestrators(ids).length) complete = false;
      }
    }
    StartupProfiler.recordCount('background-session-metadata-count', finalized.added);
    const recoveredModels = await conversations
      .recoverMissingSelectedModels();
    StartupProfiler.recordCount(
      'recovered-session-model-count',
      recoveredModels.length,
    );
    if (this.isStopped()) return;
    if (changed || recoveredModels.length > 0) {
      this.options.onConversationListChanged();
    }
    if (complete && this.scan.phase === 'loading') {
      // Release callers waiting for membership. Only shutdown joins the background writes.
      const compaction = this.scan.promise.then(async () => {
        if (this.isStopped()) return;
        StartupProfiler.recordCount(
          'compacted-session-metadata-count',
          await conversations.compactPersistedProviderState(() => this.isStopped()),
        );
      }).catch(() => {
        StartupProfiler.increment('session-metadata-background-failures');
      }).finally(() => {
        this.scan = { phase: 'complete', invalidIds: scan.invalidMetadataIds };
      });
      this.scan = { phase: 'compacting', promise: compaction, invalidIds: scan.invalidMetadataIds };
      if (!this.isStopped()) this.options.onAllMetadataLoaded?.();
    }
  }

  async ensureAllLoaded(scope: 'sessions' | 'chat-ownership' = 'sessions'): Promise<void> {
    if (!this.hasLoadedAll) await this.startRemainingLoad();
    const scan = this.scan;
    if (this.isStopped() || (scan.phase !== 'compacting' && scan.phase !== 'complete')) {
      throw new Error('Session metadata could not be fully loaded');
    }
    // Ordinary lists can skip malformed files. A repaired record may own a task folder or belong to a chat.
    if (scope !== 'chat-ownership' || !scan.invalidIds.length) return;
    const pending = (id: string) => !this.options.conversations.hasResolvedMetadata(id);
    const unresolved = scan.invalidIds.filter(pending);
    if (!unresolved.length) return;
    await this.ensureLoaded(unresolved);
    if (this.isStopped() || unresolved.some(pending)) throw new Error('Chat ownership could not be fully determined');
  }

  async ensureLoaded(conversationIds: readonly string[]): Promise<void> {
    if (this.isStopped()) return;
    const load = this.loadConversations(conversationIds);
    this.requestedLoads.add(load);
    try {
      await load;
    } finally {
      this.requestedLoads.delete(load);
    }
  }

  private async loadConversations(conversationIds: readonly string[]): Promise<void> {
    const { conversations } = this.options;
    const missing = new Set(conversationIds.filter(id => !conversations.getSummary(id)));
    const changed = missing.size > 0 && await this.loadMissing([...missing])
      .catch(error => this.refreshAfterFailedLoad(error));
    if (this.isStopped()) return;
    // Loading a worker alone needs only its orchestrator, never the whole chain of parents.
    const owners = conversations.missingOrchestrators(conversationIds).filter(id => !missing.has(id));
    // A failed migration can leave an owner either pending or already published. Keep independent loads usable.
    await Promise.allSettled(owners.map(id => this.loadMissing([id])));
    if (!this.isStopped() && (changed || owners.some(id => conversations.hasResolvedMetadata(id)))) {
      this.options.onConversationListChanged();
    }
  }

  private async loadMissing(ids: readonly string[]): Promise<boolean> {
    const results = await Promise.allSettled(ids.map(id => this.options.sessions.load(id, { rejectInvalid: true })));
    if (this.isStopped()) return false;
    let changed = false;
    const records: SessionMetadataReadResult[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') continue;
      if (result.value) records.push(result.value);
      else if (this.options.conversations.recordAbsentMetadata(ids[index])) changed = true;
    }
    const added = records.length ? await this.options.conversations.adoptStoredMetadata(records) : 0;
    return changed || added > 0;
  }

  private refreshAfterFailedLoad(error: unknown): never {
    // Both incremental scan batches and targeted reads can publish records before a migration write fails.
    if (!this.isStopped()) this.options.onConversationListChanged();
    throw error;
  }

  private startRemainingLoad(): Promise<void> {
    if ('promise' in this.scan) return this.scan.promise;
    if (this.hasLoadedAll || this.isStopped()) return Promise.resolve();
    if (this.scan.phase === 'scheduled') window.clearTimeout(this.scan.timer);

    const load = StartupProfiler.runAsync(
      'session-metadata-background-load',
      () => this.loadRemaining(),
    ).catch((error: unknown) => {
      StartupProfiler.increment('session-metadata-background-failures');
      this.refreshAfterFailedLoad(error);
    }).finally(() => {
      if (this.scan.phase === 'loading') this.scan = { phase: 'incomplete' };
    });
    this.scan = { phase: 'loading', promise: load };
    return load;
  }

}
