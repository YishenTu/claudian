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
  | { phase: 'pending' | 'incomplete' | 'complete' }
  | { phase: 'scheduled'; timer: number }
  | { phase: 'loading' | 'compacting'; promise: Promise<void> };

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
      scan.invalidMetadataCount,
    );
    const checked = await this.options.sessions.revalidate(scan.records);
    if (this.isStopped()) return;
    let complete = scan.complete && !checked.some(result => result.status === 'unreadable');
    // A malformed file is skipped by the scan. Only an unresolved owner makes that relevant to membership.
    const canInferAbsence = complete && scan.invalidMetadataCount === 0;
    const { added, changed } = await publication.finalize(checked, canInferAbsence);
    if (this.isStopped()) return;
    if (!canInferAbsence) {
      const ids = scan.records.map(record => record.metadata.id);
      const owners = conversations.missingOrchestrators(ids);
      if (owners.length) {
        await this.loadMissing(owners);
        if (this.isStopped()) return;
        if (conversations.missingOrchestrators(ids).length) complete = false;
      }
    }
    StartupProfiler.recordCount('background-session-metadata-count', added);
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
        this.scan = { phase: 'complete' };
      });
      this.scan = { phase: 'compacting', promise: compaction };
      if (!this.isStopped()) this.options.onAllMetadataLoaded?.();
    }
  }

  /** Loads complete membership before operations that target an entire project. */
  async ensureAllLoaded(): Promise<void> {
    if (this.hasLoadedAll) return;
    await this.startRemainingLoad();
    if (!this.hasLoadedAll || this.isStopped()) {
      throw new Error('Session metadata could not be fully loaded');
    }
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
    if (missing.size) await this.loadMissing([...missing]);
    if (this.isStopped()) return;
    // Loading a worker alone needs only its orchestrator, never the whole chain of parents.
    const owners = conversations.missingOrchestrators(conversationIds).filter(id => !missing.has(id));
    // A failed owner migration leaves that worker pending. Other tabs and mailbox recipients can still resume.
    await Promise.allSettled(owners.map(id => this.loadMissing([id])));
  }

  private async loadMissing(ids: readonly string[]): Promise<void> {
    const results = await Promise.allSettled(ids.map(id => this.options.sessions.load(id, { rejectInvalid: true })));
    if (this.isStopped()) return;
    const records: SessionMetadataReadResult[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') continue;
      if (result.value) records.push(result.value);
      else this.options.conversations.recordAbsentMetadata(ids[index]);
    }
    if (records.length) await this.options.conversations.adoptStoredMetadata(records);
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
      throw error;
    }).finally(() => {
      if (this.scan.phase === 'loading') this.scan = { phase: 'incomplete' };
    });
    this.scan = { phase: 'loading', promise: load };
    return load;
  }

}
