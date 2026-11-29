import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';

import { type DeepSeekRemoteClient, isRecord } from '../remote/DeepSeekRemoteClient';
import type { DeepSeekRoster } from '../runtime/DeepSeekRoster';

export interface DeepSeekQueueItem {
  readonly id: string;
  readonly content: readonly unknown[];
  /** `senderSessionId` names the sending child, of an `agent-message` or its `subagent-settled` notice. */
  readonly source?: { readonly kind?: string; readonly rpcId?: string; readonly senderSessionId?: string };
}
export interface DeepSeekJob {
  readonly id: string; readonly owner: string; readonly status: string;
  readonly kind?: string; readonly label?: string; readonly startedAt?: number;
}
export interface DeepSeekBackgroundRow {
  readonly task: Omit<ProviderBackgroundTask, 'since'> & { readonly since?: number };
  readonly owner: string;
}
export interface DeepSeekActiveAgent { readonly id: string; readonly parent?: string; readonly mode?: 'one-shot' | 'continuable'; readonly running: boolean }

interface Followed {
  mode?: 'one-shot' | 'continuable';
  ready: boolean;
  /** Latest of native status and follow turn boundaries; either stream may arrive first. */
  running: boolean;
  statusRunning: boolean;
  jobs?: DeepSeekJob[];
  readonly tools: Set<string>;
  off: () => void;
  offJobs?: () => void;
}

/** Authoritative projection of one claimed root and the native descendants it owns. */
export class DeepSeekSessionObserver {
  private readonly followed = new Map<string, Followed>();
  private readonly interactions = new Map<string, string>();
  /**
   * Jobs by id from `job/*` events: the call that launched one (a code-mode sub-call) and the card that shows it
   * (that call's root). `job/list` coalesces, so it can still list a job `job/settled` already ended.
   */
  private readonly jobCalls = new Map<string, { readonly phase: 'live'; readonly call: string; readonly card: string } | { readonly phase: 'settled' }>();
  /** `subagent-settled` notices native queued, by sending child; a continuable child settles once per round. */
  private readonly settledNotices = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly offRoster: Array<() => void> = [];
  private failure?: Error;

  constructor(
    private readonly client: DeepSeekRemoteClient,
    private readonly roster: DeepSeekRoster,
    readonly rootId: string,
    /** Applies one follow frame; the returned promise settles once the subscriber has applied it. */
    private readonly onFollow: (sessionId: string, frame: Record<string, unknown>) => Promise<void> | void,
    private readonly onError: (error: Error) => void,
  ) {}

  async start(signal?: AbortSignal): Promise<void> {
    this.offRoster.push(this.roster.onChange(() => this.reconcile()));
    // A reconnect voids every follow stream; reconcile re-follows once the roster rebaselines.
    this.offRoster.push(this.roster.onReset(() => { this.unfollowAll(); this.interactions.clear(); }));
    this.reconcile();
    await this.waitUntil(() => this.isReady(), 30_000, signal);
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  /** The observer failed and no longer tracks native state. */
  get failed(): boolean { return !!this.failure; }

  isReady(): boolean {
    return this.roster.ready && !!this.roster.row(this.rootId) && this.ownedIds().every(id => {
      const state = this.followed.get(id);
      return (id !== this.rootId && !this.roster.row(id)?.available) || (!!state?.ready && state.jobs !== undefined);
    });
  }

  hasWork(): boolean {
    return !this.isReady() || this.ownedIds().some(id => this.running(id) || (this.followed.get(id)?.tools.size ?? 0) > 0
      || this.queuedItems(id).length > 0 || this.followed.get(id)?.jobs?.some(job => isLiveJob(job.status)))
      || [...this.interactions.values()].some(id => this.owns(id));
  }

  permissionBoundaryAvailable(): boolean {
    return this.isReady() && !this.ownedIds().some(id => this.running(id) || (this.followed.get(id)?.tools.size ?? 0) > 0)
      && ![...this.interactions.values()].some(id => this.owns(id));
  }

  owns(id: string): boolean { return this.roster.owner(id) === this.rootId; }

  ownedJobs(): DeepSeekJob[] { return this.ownedIds().flatMap(id => this.followed.get(id)?.jobs ?? []).filter(job => isLiveJob(job.status)); }

  activeAgents(): DeepSeekActiveAgent[] {
    return this.ownedIds().filter(id => id === this.rootId || this.roster.row(id)?.available).map(id => ({
      id, running: this.running(id), mode: this.followed.get(id)?.mode,
      ...(id !== this.rootId ? { parent: this.roster.row(id)?.parent } : {}),
    }));
  }

  settledNoticeCount(child: string): number { return this.settledNotices.get(child) ?? 0; }

  /**
   * Work that outlives its turn: live jobs whose launching call returned, and running continuable children.
   * A child's rows show on the root session's card for its outermost owned ancestor, as `cardOf` names it.
   * `owner` is the session that stops the row; `since` is absent until native reports it.
   */
  backgroundTasks(cardOf: (childId: string) => string | undefined): DeepSeekBackgroundRow[] {
    const tasks: DeepSeekBackgroundRow[] = [];
    for (const id of this.ownedIds()) {
      if (id === this.rootId || this.followed.get(id)?.mode !== 'continuable' || !this.running(id)) continue;
      const parent = this.roster.row(id)?.parent;
      const catalog = parent ? this.roster.projection(parent)?.subagentCatalog : undefined;
      const entry: unknown = Array.isArray(catalog) ? catalog.find(item => isRecord(item) && item.id === id) : undefined;
      const timing = this.roster.projection(id)?.subagentTiming;
      const active = isRecord(timing) && isRecord(timing.active) ? timing.active.since : undefined;
      const card = cardOf(this.outermostChild(id));
      tasks.push({ owner: id, task: {
        id, kind: 'agent',
        description: isRecord(entry) && typeof entry.label === 'string' && entry.label ? entry.label : id,
        ...(parent && parent !== this.rootId ? { parentId: parent } : {}),
        ...(card ? { toolCallId: card } : {}),
        // A continuable child idles between rounds; its timer counts the current round.
        ...(typeof active === 'number' ? { since: active } : {}),
      } });
    }
    for (const id of this.ownedIds()) {
      const state = this.followed.get(id);
      for (const job of state?.jobs ?? []) {
        const known = this.jobCalls.get(job.id);
        // A job its launching call still waits on is that turn's work.
        if (!isLiveJob(job.status) || known?.phase === 'settled' || (known && state?.tools.has(known.call))) continue;
        const card = id === this.rootId ? known?.card : cardOf(this.outermostChild(id));
        tasks.push({ owner: id, task: {
          id: job.id, kind: jobKind(job.kind),
          description: job.label || job.id,
          // The projector shows a job top level when its owner is not a listed task.
          ...(id !== this.rootId ? { parentId: id } : {}),
          ...(card ? { toolCallId: card } : {}),
          ...(job.startedAt !== undefined ? { since: job.startedAt } : {}),
        } });
      }
    }
    return tasks;
  }

  queuedItems(id: string): DeepSeekQueueItem[] {
    if (!this.owns(id)) return [];
    const inbox = this.roster.projection(id)?.inbox;
    if (!isRecord(inbox)) return [];
    return ['next-turn', 'next-step'].flatMap(key => {
      const items = inbox[key];
      return Array.isArray(items) ? items.filter((item): item is DeepSeekQueueItem => isRecord(item)
        && typeof item.id === 'string' && Array.isArray(item.content)) : [];
    });
  }

  setInteraction(eventId: string, owner: string | undefined): void {
    if (owner) this.interactions.set(eventId, owner); else this.interactions.delete(eventId);
    this.changed();
  }

  /** The conversation's interactions ended with its binding; a retained observer keeps tracking only native work. */
  clearInteractions(): void {
    this.interactions.clear();
    this.changed();
  }

  /** Remaining milliseconds of a budget that Host recovery pauses; that recovery has its own bounded budget. */
  connectedBudget(timeoutMs: number): () => number {
    let left = timeoutMs;
    let last = Date.now();
    let connected = !this.roster.recovering;
    return () => {
      const now = Date.now();
      if (connected) left -= now - last;
      last = now; connected = !this.roster.recovering;
      return left;
    };
  }

  /** The deadline pauses while the Host recovers the transport; a retired process ends the wait. */
  async waitUntil(predicate: () => boolean, timeoutMs = 30_000, signal?: AbortSignal): Promise<void> {
    if (this.failure) throw this.failure;
    if (signal?.aborted) throw new Error('DeepSeek observation cancelled.');
    if (predicate()) return;
    const remaining = this.connectedBudget(timeoutMs);
    await new Promise<void>((resolve, reject) => {
      let timer: number | undefined;
      const finish = (error?: Error): void => {
        window.clearTimeout(timer); off(); signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const abort = (): void => finish(new Error('DeepSeek observation cancelled.'));
      const arm = (): void => {
        window.clearTimeout(timer); timer = undefined;
        const left = remaining();
        if (this.roster.disposed) finish(new Error('DeepSeek process ended.'));
        else if (left <= 0) finish(new Error('DeepSeek native state did not reconcile before the deadline.'));
        else if (!this.roster.recovering) timer = window.setTimeout(arm, left);
      };
      const off = this.onChange(() => {
        if (this.failure) finish(this.failure); else if (predicate()) finish(); else arm();
      });
      signal?.addEventListener('abort', abort, { once: true });
      arm();
    });
  }

  dispose(): void {
    for (const off of this.offRoster.splice(0)) off();
    this.unfollowAll(); this.failure = new Error('DeepSeek observation disposed.');
    this.changed(); this.listeners.clear();
  }

  /** The root's own child that `id` descends from, or `id` itself. */
  private outermostChild(id: string): string {
    let current = id;
    for (let parent = this.roster.row(current)?.parent; parent && parent !== this.rootId; parent = this.roster.row(current)?.parent) current = parent;
    return current;
  }

  /** Tool and job boundaries, which a re-follow's snapshot replays. */
  private track(state: Followed, event: Record<string, unknown>): void {
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === 'turn/end') state.tools.clear();
    if (event.type === 'tool/call' && typeof data.callId === 'string') state.tools.add(data.callId);
    if (event.type === 'tool/result' && isRecord(data.message) && typeof data.message.toolCallId === 'string') state.tools.delete(data.message.toolCallId);
    // A code-mode sub-call returns on its own, while its root call can keep running.
    if (event.type === 'tool/ptc-dispatch-start' && typeof data.subCallId === 'string') state.tools.add(data.subCallId);
    if (event.type === 'tool/ptc-dispatch' && typeof data.subCallId === 'string') state.tools.delete(data.subCallId);
    if (typeof data.jobId !== 'string') return;
    const call = isRecord(data.toolCall) ? data.toolCall.callId : undefined;
    if (event.type === 'job/registered' && typeof call === 'string') {
      const root = isRecord(data.toolCall) && typeof data.toolCall.rootCallId === 'string' ? data.toolCall.rootCallId : call;
      this.jobCalls.set(data.jobId, { phase: 'live', call, card: root });
    }
    if (event.type === 'job/settled') this.jobCalls.set(data.jobId, { phase: 'settled' });
  }

  /** Root first, then descendants whose nearest claimed ancestor is this root. */
  private ownedIds(): string[] {
    const ids = [this.rootId];
    for (const row of this.roster.allRows()) if (row.id !== this.rootId && this.owns(row.id)) ids.push(row.id);
    return ids;
  }

  private running(id: string): boolean {
    const state = this.followed.get(id);
    return state ? state.running : !!this.roster.row(id)?.running;
  }

  private reconcile(): void {
    if (!this.roster.ready) { this.changed(); return; }
    const owned = new Set(this.ownedIds());
    for (const [id, state] of this.followed) {
      const row = this.roster.row(id);
      if (!owned.has(id) || (id !== this.rootId && !row?.available)) { state.off(); state.offJobs?.(); this.followed.delete(id); continue; }
      if (row && row.running !== state.statusRunning) { state.statusRunning = row.running; state.running = row.running; }
    }
    for (const id of owned) {
      if (this.followed.has(id) || (id !== this.rootId && !this.roster.row(id)?.available)) continue;
      let mode: Followed['mode'];
      const parent = this.roster.row(id)?.parent;
      if (id !== this.rootId) {
        const catalog = parent ? this.roster.projection(parent)?.subagentCatalog : undefined;
        const descriptor: unknown = Array.isArray(catalog) ? catalog.find(item => isRecord(item) && item.id === id) : undefined;
        // The native catalog supplies the address discriminator. Never guess a mode or activate cold children.
        if (!isRecord(descriptor) || (descriptor.mode !== 'one-shot' && descriptor.mode !== 'continuable')) continue;
        // rc.2 rejects following a child listed before its durable `subagent/descriptor` identity.
        if (!isRecord(this.roster.projection(id)?.subagent)) continue;
        mode = descriptor.mode;
      }
      this.follow(id, mode, parent);
    }
    this.changed();
  }

  private follow(id: string, mode: Followed['mode'], parent: string | undefined): void {
    // Unfollowing removes the entry and a re-follow creates new state, so identity fences stale streams.
    const live = (): boolean => this.followed.get(id) === state;
    const fail = (error: Error): void => {
      if (!live()) return;
      this.failure = error; this.changed(); this.onError(error);
    };
    const followJobs = (): (() => void) => this.client.subscribe('job/list', { request: { sessionId: id } }, frame => {
      if (!live()) return;
      if (!isRecord(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) throw new Error('Malformed DeepSeek jobs.');
      state.jobs = frame.jobs.filter((job): job is DeepSeekJob => isRecord(job) && job.owner === id
        && typeof job.id === 'string' && typeof job.status === 'string');
      this.changed();
    }, fail);
    const address = id === this.rootId ? { kind: 'session', sessionId: id }
      : { kind: 'subagent', childSessionId: id, parentSessionId: parent, mode };
    const statusRunning = !!this.roster.row(id)?.running;
    const state: Followed = { mode, ready: false, running: statusRunning, statusRunning, tools: new Set(), off: () => {} };
    this.followed.set(id, state);
    state.off = this.client.subscribe('session/follow', { request: { address, assistantStream: true } }, frame => {
      if (!live()) return;
      if (!isRecord(frame)) throw new Error('Malformed DeepSeek follow frame.');
      if (frame.type === 'snapshot') {
        state.ready = true;
        if (Array.isArray(frame.records)) for (const record of frame.records) if (isRecord(record) && isRecord(record.event)) this.track(state, record.event);
      }
      if (frame.type === 'event' && isRecord(frame.event)) {
        this.track(state, frame.event);
        const event = frame.event;
        const data = isRecord(event.data) ? event.data : {};
        if (event.type === 'turn/start') state.running = true;
        if (event.type === 'turn/end') {
          state.running = false;
          // job/list coalesces pushes; reacquire its immediate anchor before publishing quiescence.
          state.offJobs?.(); state.jobs = undefined; state.offJobs = followJobs();
        }
        if (event.type === 'agent/inbox/spliced' && Array.isArray(data.inserted)) {
          for (const item of data.inserted) {
            const sender = isRecord(item) && isRecord(item.source) && item.source.kind === 'subagent-settled' ? item.source.senderSessionId : undefined;
            if (typeof sender === 'string') this.settledNotices.set(sender, this.settledNoticeCount(sender) + 1);
          }
        }
      }
      const applied = this.onFollow(id, frame);
      // Subscribers apply frames asynchronously; listeners and waiters re-evaluate once this one is applied.
      if (applied) void applied.then(() => { if (live()) this.changed(); }); else this.changed();
    }, fail);
    state.offJobs = followJobs();
  }

  private unfollowAll(): void {
    for (const state of this.followed.values()) { state.off(); state.offJobs?.(); }
    this.followed.clear();
  }

  private changed(): void { for (const listener of [...this.listeners]) listener(); }
}

function isLiveJob(status: string): boolean { return status === 'running' || status === 'stopping'; }

function jobKind(kind: string | undefined): ProviderBackgroundTaskKind {
  if (kind === 'bash' || kind === 'pwsh') return 'shell';
  return kind === 'workflow' ? 'workflow' : 'other';
}
