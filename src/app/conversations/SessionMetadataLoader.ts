import { StartupProfiler } from '../../core/performance/StartupProfiler';
import { DEFAULT_CHAT_PROVIDER_ID } from '../../core/providers/types';
import type { Conversation, ConversationMetadataSnapshot, SessionMetadata } from '../../core/types';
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

/**
 * Loads session metadata for the conversation repository: the deferred
 * background scan after layout and on-demand loading of individual
 * conversations.
 */
export class SessionMetadataLoader {
  /** Set once disposal stops admission. */
  private disposal: Promise<void> | null = null;
  private readonly requestedLoads = new Set<Promise<void>>();
  /** The background scan has not started; disposal also cancels it. */
  private pendingScan = true;
  private loadedAll = false;
  private scheduledLoadTimer: number | null = null;
  private remainingLoad: Promise<void> | null = null;

  constructor(private readonly options: SessionMetadataLoaderOptions) {}

  get hasLoadedAll(): boolean {
    return this.loadedAll;
  }

  scheduleRemainingLoad(): void {
    if (!this.pendingScan || this.isStopped()) {
      return;
    }

    const schedule = (): void => {
      if (!this.pendingScan || this.isStopped()) {
        return;
      }
      this.scheduledLoadTimer = window.setTimeout(() => {
        this.scheduledLoadTimer = null;
        void this.startRemainingLoad().catch(() => undefined);
      }, 0);
    };

    this.options.whenLayoutReady(schedule);
  }

  /** Stop admission synchronously and join already-admitted repository operations. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.pendingScan = false;
    if (this.scheduledLoadTimer !== null) {
      window.clearTimeout(this.scheduledLoadTimer);
      this.scheduledLoadTimer = null;
    }
    this.disposal = Promise.allSettled([
      this.remainingLoad,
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
    const addedConversations: ConversationMetadataSnapshot[] = [];
    let didChangeConversationList = false;
    const publishBatch = (records: SessionMetadataReadResult[]): void => {
      if (this.isStopped() || records.length === 0) return;

      const recoverySources = records.map(({ metadata }) => (
        this.createShell(metadata)
      ));
      const publishable = records
        .map(record => ({
          conversation: this.createShell(record.metadata),
          source: record.source,
        }))
        .filter(({ conversation }) => (
          conversations.isSelectedModelPublicationSafe(conversation)
        ));
      const shells = publishable.map(({ conversation }) => conversation);
      const publishedIds = new Set(shells.map(({ id }) => id));
      const added = conversations.mergeMetadataConversations(
        shells,
        new Map(publishable.map(({ conversation, source }) => [
          conversation.id,
          source,
        ])),
      );
      conversations.registerHistoricalModelRecoverySources(
        recoverySources.filter(({ id }) => publishedIds.has(id)),
      );
      if (added.length === 0) return;

      addedConversations.push(...added);
      didChangeConversationList = true;
    };
    const scan = await this.options.sessions.scan({
      onBatch: publishBatch,
    });
    if (this.isStopped()) {
      return;
    }

    StartupProfiler.recordCount('session-metadata-count', scan.records.length);
    StartupProfiler.recordCount(
      'invalid-session-metadata-count',
      scan.invalidMetadataCount,
    );
    const scannedShells = scan.records
      .map(({ metadata }) => conversations.getMetadataSync(metadata.id))
      .filter((shell): shell is ConversationMetadataSnapshot => shell !== null);
    const records = await this.options.sessions.revalidate(scan.records);
    if (this.isStopped()) return;
    const resolvedIds = new Set(records.map(({ metadata }) => metadata.id));
    const unresolvedShells = scannedShells.filter(
      ({ id }) => !resolvedIds.has(id),
    );
    conversations.discardUnresolvedMetadataShells(
      unresolvedShells,
    );
    if (unresolvedShells.length > 0) {
      didChangeConversationList = true;
    }
    // A device record that appeared since the scan, such as through sync, supersedes an unscoped shell the scan
    // published; publication snapshots keep a shell rebound since then.
    const deviceIds = new Set(records
      .filter(({ source }) => source === 'device')
      .map(({ metadata }) => metadata.id));
    conversations.discardSupersededUnscopedShells(
      addedConversations.filter(({ id }) => deviceIds.has(id)),
    );
    // Adoption publishes what the scan batches did not, including shells superseded above.
    const entries = records.map(({ metadata, needsMigration, source }) => ({
      conversation: this.createShell(metadata),
      needsMigration,
      source,
    }));
    const shells = entries.map(({ conversation }) => conversation);
    const existingIds = new Set(
      conversations.list().map(({ id }) => id),
    );
    await conversations.adoptMetadataConversations(entries);
    if (this.isStopped()) return;
    conversations.registerHistoricalModelRecoverySources(
      shells,
    );
    const adoptedConversations = shells
      .filter(conversation => !existingIds.has(conversation.id))
      .map(conversation => conversations.getMetadataSync(conversation.id))
      .filter((conversation): conversation is ConversationMetadataSnapshot => conversation !== null);
    if (adoptedConversations.length > 0) {
      addedConversations.push(...adoptedConversations);
      didChangeConversationList = true;
    }
    const currentAddedConversations = addedConversations.filter((conversation) => (
      conversations.isCurrentSnapshot(conversation)
    ));
    StartupProfiler.recordCount('background-session-metadata-count', currentAddedConversations.length);
    const recoveredModels = await conversations
      .recoverMissingSelectedModels();
    StartupProfiler.recordCount(
      'recovered-session-model-count',
      recoveredModels.length,
    );
    if (this.isStopped()) return;
    if (didChangeConversationList || recoveredModels.length > 0) {
      this.options.onConversationListChanged();
    }
    if (scan.complete) {
      this.loadedAll = true;
      if (!this.isStopped()) this.options.onAllMetadataLoaded?.();
      if (!this.isStopped()) {
        StartupProfiler.recordCount(
          'compacted-session-metadata-count',
          await conversations.compactPersistedProviderState(() => this.isStopped()),
        );
      }
    }
  }

  /** Loads complete membership before operations that target an entire project. */
  async ensureAllLoaded(): Promise<void> {
    if (this.loadedAll) return;
    await this.startRemainingLoad();
    if (!this.loadedAll || this.isStopped()) {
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
    const missingIds = Array.from(new Set(conversationIds)).filter(
      id => !conversations.getSummary(id),
    );
    if (missingIds.length === 0) return;

    const records = (await Promise.all(
      missingIds.map(id => this.options.sessions.load(id)),
    )).filter((record): record is SessionMetadataReadResult => record !== null);
    if (this.isStopped() || records.length === 0) return;

    const entries = records.map(({ metadata, needsMigration, source }) => ({
      conversation: this.createShell(metadata),
      needsMigration,
      source,
    }));
    const shells = entries.map(({ conversation }) => conversation);
    await conversations.adoptMetadataConversations(entries);
    if (this.isStopped()) return;
    conversations.registerHistoricalModelRecoverySources(shells);
  }

  createShell(meta: SessionMetadata): Conversation {
    return {
      id: meta.id,
      providerId: meta.providerId ?? DEFAULT_CHAT_PROVIDER_ID,
      title: meta.title,
      createdAt: meta.createdAt,
      lastActivityAt: meta.lastActivityAt,
      sessionId: meta.sessionId !== undefined ? meta.sessionId : meta.id,
      selectedModel: meta.selectedModel,
      providerState: meta.providerState,
      modelRecoverySource: meta.modelRecoverySource,
      messages: [],
      linkedContentPath: meta.linkedContentPath,
      projectId: meta.projectId,
      ...(meta.roleId ? { roleId: meta.roleId } : {}),
      ...(meta.segments?.length ? { segments: meta.segments.map(segment => structuredClone(segment)) } : {}),
      ...(meta.origin ? { origin: meta.origin } : {}),
      isPinned: meta.isPinned,
      isArchived: meta.isArchived,
      usage: meta.usage,
      // No title task survives a plugin reload; expose retry for interrupted work.
      titleGenerationStatus: meta.titleGenerationStatus === 'pending' ? 'failed' : meta.titleGenerationStatus,
      resumeAtMessageId: meta.resumeAtMessageId,
    };
  }

  private startRemainingLoad(): Promise<void> {
    if (this.remainingLoad) return this.remainingLoad;
    if (this.loadedAll || this.isStopped()) return Promise.resolve();

    this.pendingScan = false;
    const load = StartupProfiler.runAsync(
      'session-metadata-background-load',
      () => this.loadRemaining(),
    ).catch((error: unknown) => {
      StartupProfiler.increment('session-metadata-background-failures');
      throw error;
    }).finally(() => {
      if (this.remainingLoad === load) {
        this.remainingLoad = null;
      }
    });
    this.remainingLoad = load;
    return load;
  }

}
