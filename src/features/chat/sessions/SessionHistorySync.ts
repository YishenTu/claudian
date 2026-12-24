import type { ProviderNativeHistoryChange, ProviderNativeHistoryCheck, ProviderNativeHistoryWrite } from '@/core/execution';

import type { NativeHistoryPort } from '../execution/ChatExecutionCoordinator';
import type { ChatSessionRuntime } from './ChatSessionRuntime';

/** Bound a hung native host or file read, including on the send path. */
export const NATIVE_REVISION_READ_TIMEOUT_MS = 5_000;

type Baseline =
  | { state: 'initial' }
  | { state: 'unobserved' }
  // A provider can announce completion before its append becomes visible.
  | { state: 'current'; revision: string; write?: ProviderNativeHistoryWrite; writer?: symbol }
  | { state: 'uncertain'; revision: string; write?: ProviderNativeHistoryWrite };

type CachedHistory =
  | { state: 'loaded' }
  | { state: 'stale' }
  | { state: 'reloading'; revision: Promise<string | null> };

/**
 * A session's native checkpoint survives model and process release. Only a confirmed
 * mutation can advance it without a comparison. Preparation, rendering and task
 * status events carry no authority over the transcript.
 */
export class SessionHistorySync implements NativeHistoryPort {
  private baseline: Baseline = { state: 'initial' };
  // A replacement process can start tracking new writes before the cached model reloads.
  private cache: CachedHistory = { state: 'loaded' };
  private pending: Promise<void> | null = null;

  constructor(
    private readonly runtime: ChatSessionRuntime,
    private readonly readRevision?: (id: string) => Promise<string | null>,
  ) {}

  get canCheck(): boolean { return this.cache.state !== 'loaded' || this.baseline.state !== 'initial' || !!this.pending; }
  get needsRefresh(): boolean { return this.cache.state === 'stale'; }

  /** Sample before hydration so changes during the load remain detectable. */
  acquired(): void {
    if (!this.canCheck) this.enqueue(() => this.initialize());
  }

  evicted(): void {
    this.cache = { state: 'loaded' };
    this.baseline = { state: 'initial' };
  }

  /** Only successful hydration commits the revision sampled before a reload. */
  reloading(): void { this.cache = { state: 'reloading', revision: this.read() }; }

  hydrated(): void {
    this.enqueue(async () => {
      const cache = this.cache;
      if (cache.state === 'reloading') {
        const revision = await cache.revision;
        if (this.cache !== cache) return;
        this.cache = { state: 'loaded' };
        this.baseline = revision ? { state: 'current', revision } : { state: 'initial' };
      }
      // Hydration can make a previously unavailable native host readable.
      if (this.baseline.state === 'initial' || this.baseline.state === 'unobserved') await this.initialize();
    });
  }

  private async initialize(): Promise<void> {
    // A draft can gain its conversation ID and be reopened during its first reply.
    // Only settlement can establish a checkpoint for that in-progress transcript.
    const coordinator = this.runtime.executionCoordinator;
    const writing = () => coordinator.state === 'active' || coordinator.hasNativeBackgroundTurn || coordinator.isWritingNativeHistory;
    if (writing()) return;
    const baseline = this.baseline;
    const revision = await this.read();
    if (this.baseline === baseline && !writing()) this.baseline = revision ? { state: 'current', revision } : { state: 'unobserved' };
  }

  async drain(): Promise<void> {
    while (this.pending) await this.pending;
  }

  /** Sample delayed commits while an exclusive writer can still vouch for them. */
  async beforeIdleRelease(): Promise<void> {
    await this.drain();
    if (this.baseline.state === 'current' && this.baseline.writer) await this.compare(true);
  }

  /** Called after preparation, immediately before an operation that can change native history. */
  async beforeWrite(): Promise<'current' | 'stale' | 'unavailable'> {
    let verified = true;
    this.enqueue(async () => { verified = await this.compare(false); });
    await this.drain();
    if (!verified || this.cache.state === 'reloading') return 'unavailable';
    return this.needsRefresh ? 'stale' : 'current';
  }

  /** A refused or definitely unsent operation never enters this path. */
  settled(write: ProviderNativeHistoryWrite): void {
    this.enqueue(async () => {
      const baseline = this.baseline;
      const cache = this.cache;
      const check = this.runtime.executionCoordinator.beginNativeHistoryCheck();
      const deadline = new RevisionDeadline();
      try {
        const revision = await this.read(true, deadline);
        if (this.baseline !== baseline || this.cache !== cache || this.runtime.isDisposed) return;
        let change: ProviderNativeHistoryChange | null = 'unknown';
        if (revision && 'revision' in baseline && revision !== baseline.revision && check && check.isCurrent?.() !== false) {
          const result = deadline.classify(check, baseline.revision, revision, write);
          change = result instanceof Promise ? await result : result;
          if (this.baseline !== baseline || this.cache !== cache || this.runtime.isDisposed) return;
        }
        if (!revision || !change || change === 'pending' || check?.isCurrent?.() === false
          || this.runtime.executionCoordinator.hasNativeBackgroundTurn) {
          this.baseline = 'revision' in baseline
            ? { state: 'uncertain', revision: baseline.revision, write }
            : { state: 'unobserved' };
          return;
        }
        const writer = check?.exclusiveWriter?.(revision);
        if ('revision' in baseline && revision === baseline.revision) {
          this.baseline = { state: 'current', revision, write, writer };
          return;
        }
        if (change === 'external') this.invalidate();
        this.baseline = { state: 'current', revision, writer };
      } finally {
        deadline.dispose();
        check?.dispose();
      }
    });
  }

  /** A lost acknowledgement must not establish a new trusted head. */
  uncertain(): void {
    this.enqueue(async () => {
      if ('revision' in this.baseline) this.baseline = { state: 'uncertain', revision: this.baseline.revision };
    });
  }

  private enqueue(operation: () => Promise<void>): void {
    if (!this.runtime.conversationId || !this.readRevision || this.runtime.isDisposed) return;
    const next = (this.pending ?? Promise.resolve()).then(operation).finally(() => {
      if (this.pending === next) this.pending = null;
    });
    this.pending = next;
  }

  async needsReload(eligible: () => boolean): Promise<boolean> {
    await this.drain();
    if (eligible()) await this.compare(true);
    return this.cache.state !== 'loaded';
  }

  private invalidate(): void {
    this.cache = { state: 'stale' };
    this.runtime.executionCoordinator.markNativeHistoryChanged();
  }

  private async compare(idle: boolean): Promise<boolean> {
    const baseline = this.baseline;
    const coordinator = this.runtime.executionCoordinator;
    if (baseline.state === 'initial' || this.cache.state === 'reloading' || coordinator.hasNativeBackgroundTurn) return true;
    const cache = this.cache;
    const superseded = () => this.baseline !== baseline || this.cache !== cache || this.runtime.isDisposed
      || coordinator.hasNativeBackgroundTurn || (idle && (this.pending || this.runtime.isMainWorking));
    const check = coordinator.beginNativeHistoryCheck();
    const deadline = new RevisionDeadline();
    try {
      const revision = await this.read(false, deadline);
      if (superseded()) return true;
      if (check?.isCurrent?.() === false) return false;
      if (!revision && baseline.state === 'unobserved') return true;
      if (revision && baseline.state !== 'unobserved') {
        if (revision === baseline.revision) return true;
        // A newly acquired lease says nothing about changes before acquisition.
        if (baseline.state === 'current' && baseline.writer && baseline.writer === check?.exclusiveWriter?.(revision)) {
          this.baseline = { state: 'current', revision, writer: baseline.writer };
          return true;
        }
        const result = check ? deadline.classify(check, baseline.revision, revision, baseline.write) : 'unknown';
        const change = result instanceof Promise ? await result : result;
        if (superseded()) return true;
        if (check?.isCurrent?.() === false) return false;
        if (change === 'pending') return true;
        if (change === 'local') {
          this.baseline = { state: 'current', revision };
          return true;
        }
        if (change === 'external' || (change === 'unknown' && baseline.state === 'current')) {
          this.invalidate();
          this.baseline = { state: 'current', revision };
          return true;
        }
      }
      // With no comparable samples, recover from a fresh binding when safe. A
      // retained task gets another chance to verify instead of a permanent refusal.
      if (coordinator.historyReplacementBlocked) return false;
      this.invalidate();
      this.baseline = revision ? { state: 'current', revision } : { state: 'unobserved' };
      return true;
    } finally {
      deadline.dispose();
      check?.dispose();
    }
  }

  private async read(retry = false, shared?: RevisionDeadline): Promise<string | null> {
    const id = this.runtime.conversationId;
    const reader = this.readRevision;
    if (!id || !reader || this.runtime.isDisposed) return null;
    const deadline = shared ?? new RevisionDeadline();
    const sample = async () => {
      try { return await reader(id); } catch { return null; }
    };
    try {
      const revision = await deadline.wait(sample());
      if (revision === null && retry && !this.runtime.isDisposed) return await deadline.wait(sample()) ?? null;
      return revision ?? null;
    } finally {
      if (!shared) deadline.dispose();
    }
  }
}

/** A sample and its optional range lookup share one send-path timeout. */
class RevisionDeadline {
  private readonly controller = new AbortController();
  private readonly timeout = new Promise<undefined>(resolve => {
    this.controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  private readonly timer = window.setTimeout(() => this.controller.abort(), NATIVE_REVISION_READ_TIMEOUT_MS);

  wait<T>(result: Promise<T>): Promise<T | undefined> {
    return Promise.race([result, this.timeout]);
  }

  classify(check: ProviderNativeHistoryCheck, previous: string, current: string, write?: ProviderNativeHistoryWrite) {
    try {
      const result = check.classify(previous, current, write, this.controller.signal);
      return typeof result === 'string' ? result : this.wait(result).then(value => value ?? null, () => null);
    } catch {
      return null;
    }
  }

  dispose(): void { window.clearTimeout(this.timer); }
}
