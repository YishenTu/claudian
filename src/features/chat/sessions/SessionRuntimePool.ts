import { AsyncDisposal } from '@/utils/AsyncDisposal';

import type { ChatSessionRuntime, SessionIdentity, SessionSignal } from './ChatSessionRuntime';

export interface SessionRevealOptions {
  /** Navigation may wait for a closing presentation to release its attachment before choosing another owner. */
  awaitClose?: boolean;
}

export interface SessionAttachmentOwner {
  reveal(isCurrent?: () => boolean, options?: SessionRevealOptions): void | Promise<void>;
}

/** Object identity is the attachment generation; only the pool can issue a current handle. */
export interface SessionAttachment {
  readonly runtime: ChatSessionRuntime;
  readonly owner: SessionAttachmentOwner;
}

/** Keeps a detached draft session alive and reattachable by `key`; `release` is idempotent. */
export interface DraftSessionHold {
  readonly key: string;
  readonly runtime: ChatSessionRuntime;
  release(): void;
}

export class SessionAlreadyAttached extends Error {
  constructor(readonly attachment: SessionAttachment) { super('Session already attached'); }
}

/** What session lists and status indicators read; other runtime changes stay inside the session. */
interface SessionStatus {
  readonly conversationId: string | null;
  readonly isWorking: boolean;
  readonly hasStoppableMainWork: boolean;
  // The next turn can start before the previous turn's background work finishes.
  readonly hasActiveTurn: boolean;
  readonly hasPendingTurnWork: boolean;
  readonly attention: ChatSessionRuntime['statusAttention'];
}

interface SessionRecord {
  readonly runtime: ChatSessionRuntime;
  /** Last published projection. A promotion claims its index key before notifying observers. */
  status: SessionStatus;
  // Reattachment and deletion can both happen during an earlier eviction.
  attachment: SessionAttachment | null;
  eviction: Promise<void> | null;
  /** Its conversation was deleted; the session is disposed as soon as it is detached and idle. */
  retired: boolean;
  /** Holders that will reattach this session by its key; a held draft is never disposed as idle. */
  holds: number;
  pendingTurnEnds: number;
  settledWaiters: Array<(settled: boolean) => void>;
  /** When a presentation last detached it; 0 if none ever has. Orders retention of viewed sessions. */
  viewedAt: number;
  /** Every opener joins the complete check, eviction and provider release. */
  revalidation: Promise<void> | null;
  unsubscribe(): void;
}

function readStatus(runtime: ChatSessionRuntime): SessionStatus {
  return {
    conversationId: runtime.conversationId,
    isWorking: runtime.isWorking,
    hasStoppableMainWork: runtime.hasStoppableMainWork,
    hasActiveTurn: runtime.hasActiveTurn,
    hasPendingTurnWork: runtime.hasPendingTurnWork,
    attention: runtime.statusAttention,
  };
}

export class SessionRuntimePool {
  private readonly records = new Map<ChatSessionRuntime, SessionRecord>();
  private readonly conversations = new Map<string, SessionRecord>();
  private readonly keys = new Map<string, SessionRecord>();
  /** Removed sessions remain owned until their asynchronous cleanup finishes. */
  private readonly draining = new Set<Promise<void>>();
  private readonly disposal = new AsyncDisposal();
  private viewSequence = 0;

  constructor(private readonly deps: {
    createRuntime(identity: SessionIdentity, claimConversation: (id: string) => void): ChatSessionRuntime;
    releaseHistory(id: string, canRelease: () => boolean): Promise<boolean>;
    /** Recently viewed idle conversation sessions that keep their loaded history; 0 when omitted. */
    retainedDetachedSessions?: number;
    /** A session bound or rebound its conversation, changing the sessions listed. */
    onChanged(): void;
    /** A session's work, whether Stop applies to it, or its attention changed; the sessions listed are unchanged. */
    onStatusChanged(): void;
    /** One completed main turn, once its background work has settled. */
    onTurnEnded?(conversationId: string): void;
    /** A conversation's session streamed output or changed a pending interaction; drafts have no id yet. */
    onSessionSignal?(conversationId: string, signal: SessionSignal): void;
    onError(error: unknown): void;
  }) {}

  get(id: string): ChatSessionRuntime | null { return this.conversations.get(id)?.runtime ?? null; }
  isRunning(id: string): boolean { return this.get(id)?.isWorking ?? false; }
  getAttachment(id: string): SessionAttachment | null { return this.conversations.get(id)?.attachment ?? null; }
  getAll(): readonly ChatSessionRuntime[] { return [...this.records.keys()]; }

  /** Let first-turn shells adopt their draft runtime before another caller claims a published ID. */
  async awaitConversationCreations(): Promise<void> {
    await Promise.allSettled([...this.records.keys()]
      .filter(runtime => !runtime.conversationId)
      .map(runtime => runtime.peekModel?.conversationController.awaitCreation() ?? Promise.resolve()));
  }

  /** Reserves synchronously, before model hydration or any view construction can yield. */
  acquire(identity: SessionIdentity, owner: SessionAttachmentOwner): { acquired: boolean; attachment: SessionAttachment } {
    if (this.disposal.started) throw new Error('Session runtime pool is shutting down');
    let record = (identity.conversationId ? this.conversations.get(identity.conversationId) : undefined)
      ?? (identity.draftSessionKey ? this.keys.get(identity.draftSessionKey) : undefined);
    if (record?.attachment) return { acquired: false, attachment: record.attachment };
    if (!record) {
      const { draftSessionKey: _unused, ...sessionIdentity } = identity;
      record = this.create(sessionIdentity);
    }
    const attachment = Object.freeze({ runtime: record.runtime, owner });
    record.attachment = attachment;
    record.runtime.history.acquired();
    return { acquired: true, attachment };
  }

  /**
   * Before a presentation shows a conversation's idle session, drops its cached history and provider
   * session when native history changed outside Claudian since they last matched it, so the history is
   * read again and the next send resumes from it. Detached sessions are evicted; the presentation that
   * holds `attachment` keeps its model, which loads the history again in place, refusing main sends until
   * the check and reload end. Retry a declined reload on the next check. Return null without
   * yielding when there is nothing to check.
   */
  revalidate(conversationId: string, attachment?: SessionAttachment): Promise<void> | null {
    const record = this.conversations.get(conversationId);
    if (!record) return null;
    if (record.revalidation) return record.revalidation;
    if (!record.runtime.history.canCheck) return null;
    if (!this.canRevalidate(record, attachment)) return null;
    const model = record.runtime.peekModel;
    record.revalidation = (attachment && model
      ? model.refreshHistory(async () => await this.isStale(record, attachment)
        && await this.reloadAttached(conversationId, record, attachment))
      : this.revalidateDetached(record))
      .finally(() => { record.revalidation = null; });
    return record.revalidation;
  }

  private canRevalidate(record: SessionRecord, attachment: SessionAttachment | undefined): boolean {
    if (!attachment) return this.canEvict(record);
    const model = record.runtime.peekModel;
    return this.#isLive(record) && record.attachment === attachment
      && record.runtime.isIdle && !!model && model.canRefreshHistory;
  }

  /** Compares a current baseline with native history, marking it stale on a change; true while stale. */
  private async isStale(record: SessionRecord, attachment: SessionAttachment | undefined): Promise<boolean> {
    if (!await record.runtime.history.needsReload(() => this.canRevalidate(record, attachment))) return false;
    // A retained binding may now be free to release. Opening must not fail on it.
    await record.runtime.executionCoordinator.releaseForChangedHistory().catch(error => this.deps.onError(error));
    await record.eviction;
    return this.canRevalidate(record, attachment);
  }

  private async revalidateDetached(record: SessionRecord): Promise<void> {
    if (!await this.isStale(record, undefined)) return;
    record.eviction = this.evict(record, { retain: false }).then(interrupted => {
      record.eviction = null;
      if (interrupted) this.changed(record);
    }, error => {
      record.eviction = null;
      this.deps.onError(error);
    });
    await record.eviction;
    if (record.runtime.peekModel) return;
    if (!record.runtime.executionCoordinator.hasProviderSession) {
      // Nothing cached remains to be stale; the next presentation hydrates afresh and reads a new baseline.
      record.runtime.history.evicted();
      return;
    }
    // A native task kept the provider session, whose next output must find the history loaded. Until a load
    // succeeds the history stays marked as reloading, so the next check retries a failed one.
    record.runtime.history.reloading();
    await record.runtime.withModel(async () => undefined).catch(() => undefined);
  }

  /** Drops the cached history under its presentation; true when it did, so the model loads it again. */
  private async reloadAttached(conversationId: string, record: SessionRecord, attachment: SessionAttachment): Promise<boolean> {
    const model = record.runtime.peekModel;
    if (!model) return false;
    const eligible = () => this.canRevalidate(record, attachment) && record.runtime.peekModel === model;
    try {
      // A dirty transcript is written before native history replaces it, as detached eviction does.
      if (model.state.hasPendingConversationSave) await model.conversationController.save(false);
      if (model.state.hasPendingConversationSave || !eligible()) return false;
      if (!await this.deps.releaseHistory(conversationId, eligible) || !eligible()) return false;
    } catch (error) {
      this.deps.onError(error);
      return false;
    }
    record.runtime.history.reloading();
    return true;
  }

  /**
   * Returns a conversation's session without attaching it, creating one if none exists. Creation
   * loads neither history nor provider resources; the session stays reachable by its conversation.
   */
  ensure(identity: SessionIdentity & { conversationId: string }): ChatSessionRuntime {
    if (this.disposal.started) throw new Error('Session runtime pool is shutting down');
    return (this.conversations.get(identity.conversationId) ?? this.create(identity)).runtime;
  }

  private create(identity: SessionIdentity): SessionRecord {
    const runtime = this.deps.createRuntime(identity, id => {
      if (!this.#isCurrent(record)) return;
      if (this.conversations.has(id)) throw new Error('Conversation already owns a session runtime');
      this.conversations.set(id, record);
    });
    const record: SessionRecord = {
      runtime, status: readStatus(runtime),
      attachment: null, eviction: null, retired: false, holds: 0, pendingTurnEnds: 0, settledWaiters: [], viewedAt: 0,
      revalidation: null,
      unsubscribe: () => undefined,
    };
    this.records.set(runtime, record);
    this.keys.set(runtime.sessionKey, record);
    if (record.status.conversationId) this.conversations.set(record.status.conversationId, record);
    const unsubscribeChanged = runtime.subscribe(() => this.changed(record));
    const unsubscribeSignals = runtime.subscribeSignals(signal => {
      if (signal.type === 'automatic-reply') {
        // Several automatic replies can finish rendering in one uninterrupted busy period.
        record.pendingTurnEnds++;
        return;
      }
      if (signal.type === 'provider-released') {
        this.scheduleEviction(record);
        return;
      }
      const conversationId = runtime.conversationId;
      if (conversationId) this.deps.onSessionSignal?.(conversationId, signal);
    });
    record.unsubscribe = () => { unsubscribeChanged(); unsubscribeSignals(); };
    return record;
  }

  /**
   * Holds a session for a presentation that will reattach it by key. Only a draft depends on
   * the hold: a session bound to a conversation stays reachable by its conversation anyway.
   */
  holdDraft(runtime: ChatSessionRuntime): DraftSessionHold {
    const record = this.records.get(runtime);
    if (!record) throw new Error('Session is not owned by this pool');
    record.holds += 1;
    let held = true;
    return {
      key: runtime.sessionKey,
      runtime,
      release: () => {
        if (!held) return;
        held = false;
        record.holds -= 1;
        if (this.#isCurrent(record)) this.changed(record);
      },
    };
  }

  release(attachment: SessionAttachment): void {
    const record = this.records.get(attachment.runtime);
    if (!record || record.attachment !== attachment) return;
    record.runtime.peekModel?.detach();
    record.attachment = null;
    record.viewedAt = ++this.viewSequence;
    this.changed(record);
  }

  private changed(record: SessionRecord): void {
    const previous = record.status;
    const status = readStatus(record.runtime);
    const promoted = status.conversationId !== previous.conversationId;
    record.status = status;
    // Streaming, usage and presentation changes leave session lists untouched.
    if (promoted) this.deps.onChanged();
    else if (status.isWorking !== previous.isWorking || status.attention !== previous.attention
      || status.hasStoppableMainWork !== previous.hasStoppableMainWork) this.deps.onStatusChanged();
    this.publishTurnEnds(record, previous);
    if (!status.isWorking) this.settleWaiters(record, true);
    if (record.retired) {
      if (this.isReleasable(record)) void this.disposeRecord(record).catch(error => this.deps.onError(error));
      return;
    }
    // A direct send can replace an outdated binding while its turn still owns
    // the visible transcript. Reuse guarded hydration once that turn lets go.
    if (previous.hasActiveTurn && !status.hasActiveTurn && record.attachment && status.conversationId) {
      const attachment = record.attachment;
      const id = status.conversationId;
      void record.runtime.history.drain().then(() => {
        if (record.runtime.history.needsRefresh) return this.revalidate(id, attachment);
      }).catch(error => this.deps.onError(error));
    }
    if (record.eviction || !this.canEvict(record)) return;
    if (record.viewedAt > 0 && this.deps.retainedDetachedSessions) {
      // A newly retained session can push the least recently viewed one past the limit. A session with
      // a pending save retries it on its own changes, not on every other session's detach.
      for (const other of this.records.values()) {
        if (other !== record && !other.runtime.peekModel?.state.hasPendingConversationSave) this.scheduleEviction(other);
      }
    }
    this.scheduleEviction(record);
  }

  private publishTurnEnds(record: SessionRecord, previous: SessionStatus): void {
    const { conversationId, hasActiveTurn, hasPendingTurnWork } = record.status;
    if (!conversationId) return;
    if (previous.hasActiveTurn && !hasActiveTurn) record.pendingTurnEnds++;
    if (hasPendingTurnWork) return;

    // Preserve completions for work that settles without a foreground turn or visible reply.
    const standalone = previous.hasPendingTurnWork && !hasActiveTurn;
    const count = record.pendingTurnEnds || (standalone ? 1 : 0);
    record.pendingTurnEnds = 0;
    for (let index = 0; index < count; index++) this.deps.onTurnEnded?.(conversationId);
  }

  private scheduleEviction(record: SessionRecord): void {
    if (record.eviction || !this.canEvict(record)) return;
    // Retention keeps history loaded; a pending save is still flushed on detach.
    if (this.isRetained(record) && !record.runtime.peekModel?.state.hasPendingConversationSave) return;
    // Let the initiating operation publish all of its state before examining retention.
    record.eviction = Promise.resolve().then(() => this.evict(record))
      .then(interrupted => {
        record.eviction = null;
        // Work may have settled while this attempt was yielding. Its notification could not
        // schedule another attempt until this one released ownership.
        if (interrupted) this.changed(record);
      }, error => {
        record.eviction = null;
        this.deps.onError(error);
      });
  }

  private canEvict(record: SessionRecord): boolean {
    const { runtime } = record;
    return this.#isCurrent(record) && !this.disposal.started && !record.attachment
      && runtime.isIdle && (!runtime.peekModel || runtime.peekModel.canEvict);
  }

  /**
   * A live provider session can start a turn at any time. Its history stays loaded to receive that output: a load
   * started by the output would read some of it from native history too, with no shared identity to tell the copies
   * apart. Among other loaded, evictable conversation sessions, only the most recently viewed keep their history.
   */
  private isRetained(record: SessionRecord): boolean {
    if (record.runtime.executionCoordinator.hasProviderSession) return true;
    const limit = this.deps.retainedDetachedSessions ?? 0;
    if (limit <= 0 || record.viewedAt === 0 || !record.runtime.conversationId || !record.runtime.peekModel) return false;
    let newer = 0;
    for (const other of this.records.values()) {
      if (other !== record && other.viewedAt > record.viewedAt && other.runtime.conversationId
        && other.runtime.peekModel && this.canEvict(other) && ++newer >= limit) return false;
    }
    return true;
  }

  /** Returns true when changing retention conditions interrupted the attempt. */
  private async evict(record: SessionRecord, options: { retain: boolean } = { retain: true }): Promise<boolean> {
    const { runtime } = record;
    const model = runtime.peekModel;
    const eligible = () => this.canEvict(record) && runtime.peekModel === model;
    if (!eligible()) return true;
    if (!runtime.conversationId) {
      // A held draft is reattached by its key; otherwise nothing can acquire it again.
      if (record.holds > 0) return false;
      await this.disposeRecord(record);
      return false;
    }
    if (!model) return false;
    if (model.state.hasPendingConversationSave) {
      await model.conversationController.save(false);
      if (!eligible()) return true;
      // Releasing would drop changes the save did not persist; the next eviction retries them first.
      if (model.state.hasPendingConversationSave) return false;
    }
    const retained = () => options.retain && this.isRetained(record);
    if (retained()) return false;
    const releasable = () => eligible() && !retained();
    const released = await this.deps.releaseHistory(runtime.conversationId, releasable);
    if (!releasable()) return true;
    if (released) runtime.releaseModel(model);
    return false;
  }

  private settleWaiters(record: SessionRecord, settled: boolean): void {
    for (const resolve of record.settledWaiters.splice(0)) resolve(settled);
  }

  private remove(record: SessionRecord): void {
    this.settleWaiters(record, false);
    record.unsubscribe();
    this.records.delete(record.runtime);
    this.keys.delete(record.runtime.sessionKey);
    if (record.runtime.conversationId) this.conversations.delete(record.runtime.conversationId);
  }

  /**
   * Resolves true once the conversation's session has no work, or has no session. Resolves false
   * when shutdown or removal supersedes the wait; shutdown then owns the session's drain.
   */
  whenSettled(id: string): Promise<boolean> {
    const record = this.conversations.get(id);
    if (this.disposal.started) return Promise.resolve(false);
    if (!record?.runtime.isWorking) return Promise.resolve(true);
    return new Promise(resolve => record.settledWaiters.push(resolve));
  }

  /**
   * Disposes a deleted conversation's session without saving, once no view shows it and it has no
   * work. A view that still shows it, or work that outlived deletion, defers disposal until both end.
   */
  retire(id: string): Promise<void> {
    const record = this.conversations.get(id);
    if (!record) return Promise.resolve();
    record.retired = true;
    record.runtime.mailbox?.clear();
    return this.isReleasable(record) ? this.disposeRecord(record) : Promise.resolve();
  }

  private isReleasable(record: SessionRecord): boolean {
    return this.#isLive(record) && !record.attachment && !record.runtime.isWorking;
  }

  private disposeRecord(record: SessionRecord): Promise<void> {
    this.remove(record);
    const disposal = (async () => {
      // Retirement joins any history release; draft eviction must not await itself.
      if (record.retired) await record.eviction;
      await record.runtime.dispose({ save: !record.retired });
    })().finally(() => { this.draining.delete(disposal); });
    this.draining.add(disposal);
    return disposal;
  }

  beginShutdown(): void {
    if (!this.disposal.begin()) return;
    for (const record of this.records.values()) {
      this.settleWaiters(record, false);
      record.runtime.beginShutdown();
    }
  }

  dispose(): Promise<void> {
    this.beginShutdown();
    return this.disposal.run(async () => {
      const records = [...this.records.values()];
      const draining = [...this.draining];
      await Promise.allSettled(records.flatMap(record => record.eviction ? [record.eviction] : []));
      const results = await Promise.allSettled([...draining, ...records.map(record => this.disposeRecord(record))]);
      const failures = results.filter(result => result.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map(result => result.reason as unknown), 'Failed to drain session runtimes');
    });
  }

  /** The pool still owns this record; disposal or replacement ends it. */
  #isCurrent(record: SessionRecord): boolean {
    return this.records.get(record.runtime) === record;
  }

  /** Current and not fenced by plugin shutdown. */
  #isLive(record: SessionRecord): boolean {
    return this.#isCurrent(record) && !this.disposal.started;
  }
}
