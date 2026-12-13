import { AsyncDisposal } from '@/utils/AsyncDisposal';

import type { CodexAppServerConnection, CodexAppServerLease } from './CodexAppServerRuntime';
import type { Thread, ThreadReadResult, Turn } from './codexAppServerTypes';
import { CodexRPCResponseError } from './CodexRPCTransport';
import type { CodexThreadClient, CodexThreadRelinquishResult } from './CodexThreadRouter';

export interface CodexThreadObserver {
  notification(method: string, params: unknown): void;
  /**
   * Every notification on an owned thread, ahead of the turn fences that withhold a completed or
   * stopped turn's output: background work outlives its turn and still changes.
   */
  nativeActivity?(method: string, params: unknown): void;
  /** Codex started a turn on an owned root thread, even after this scope stopped delivering it. */
  rootTurnStarted(threadId: string): void;
  serverRequest(id: string | number, method: string, params: unknown): Promise<unknown>;
  stop(): Promise<void>;
  workChanged(): void;
}

interface OwnedThread {
  readonly id: string;
  readonly parentId: string | null;
  activity:
    | { phase: 'idle'; turnId: null }
    | { phase: 'starting' | 'active' | 'unknown'; turnId: string | null };
  // Native events advance the revision even when the reported phase is unchanged.
  revision: number;
  // An abandoned open can still subscribe, and an unsubscribed thread can still report status.
  subscribed: boolean;
  abandoned: boolean;
  /** Turns whose request/output lifetime ended; native cleanup may still be pending. */
  readonly completed: Set<string>;
  readonly inputs: Set<() => void>;
  // A start response may lag turn completion, and interruption can overlap either.
  starting?: Promise<unknown>;
  stopping?: Promise<void>;
}

/** Notifications that change an owned thread's state or membership. */
const THREAD_STATE_METHODS = new Set(['turn/started', 'turn/completed', 'thread/status/changed', 'thread/closed']);

/** Native ownership outlives the attached chat, within one process generation. */
export class CodexThreadScope implements CodexThreadClient {
  private readonly threads = new Map<string, OwnedThread>();
  #attachment:
    | { phase: 'attached'; observer: CodexThreadObserver }
    | { phase: 'detached'; cleanup: AsyncDisposal }
    | { phase: 'closed' };
  // A detached scope can retain or reacquire a native lease for late work.
  private lease: CodexAppServerLease | null;
  private openings = 0;
  #stop:
    | { phase: 'ready' | 'stopped' }
    | { phase: 'stopping'; pending: Promise<void> } = { phase: 'ready' };

  constructor(private readonly connection: CodexAppServerConnection, observer: CodexThreadObserver) {
    this.#attachment = { phase: 'attached', observer };
    this.lease = connection.retain();
    connection.threads.register(this);
  }

  private get observer(): CodexThreadObserver | null {
    return this.#attachment.phase === 'attached' ? this.#attachment.observer : null;
  }

  private get stopped(): boolean { return this.#stop.phase !== 'ready'; }

  get hasWork(): boolean {
    return this.openings > 0 || [...this.threads.values()].some(thread => thread.activity.phase !== 'idle' || thread.starting !== undefined || thread.stopping !== undefined);
  }

  get hasBackgroundWork(): boolean {
    return [...this.threads.values()].some(thread => thread.parentId !== null && thread.activity.phase !== 'idle');
  }

  /** Owned threads with their parent and the turn each is running, if any. */
  get ownedThreads(): readonly { id: string; parentId: string | null; activeTurnId: string | null }[] {
    return [...this.threads.values()].map(thread => ({
      id: thread.id,
      parentId: thread.parentId,
      activeTurnId: thread.activity.phase === 'active' || thread.activity.phase === 'starting' ? thread.activity.turnId ?? '' : null,
    }));
  }

  /** Interrupts an owned child's running turn, leaving its subscription and terminals alone. */
  async interruptChild(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread || thread.parentId === null) throw new Error('Unknown Codex agent thread.');
    if (thread.activity.phase !== 'active' && thread.activity.phase !== 'starting') return;
    await this.connection.transport.request('turn/interrupt', { threadId, turnId: thread.activity.turnId ?? '' });
  }

  claim(threadId: string): void { this.#adopt(threadId, null); }

  adoptChild(thread: Pick<Thread, 'id' | 'status'>, parentId: string, completedTurnIds?: ReadonlySet<string>): void {
    const child = this.#adopt(thread.id, parentId);
    for (const turnId of completedTurnIds ?? []) child.completed.add(turnId);
    if (thread.status.type === 'active') child.activity = { phase: 'active', turnId: child.activity.turnId };
    else this.#idle(child);
    if (this.stopped) void this.#stopThread(child);
    this.observer?.workChanged();
  }

  async open<T extends { thread: Thread }>(
    method: 'thread/start' | 'thread/resume' | 'thread/fork', params: unknown,
  ): Promise<T> {
    await this.waitUntilReady();
    const resumeId = method === 'thread/resume' ? (params as { threadId: string }).threadId : null;
    if (resumeId) {
      const thread = this.#adopt(resumeId, null);
      if (thread.subscribed) {
        await this.connection.transport.request('thread/unsubscribe', { threadId: resumeId });
        thread.subscribed = false;
      }
    }
    this.openings++;
    let abandoned = false;
    const native = this.connection.transport.request<T>(method, params, 0).then(result => {
      this.connection.assertAlive();
      const thread = this.#adopt(result.thread.id, null);
      thread.abandoned = abandoned;
      thread.subscribed = true;
      if (this.stopped || abandoned) void this.#stopThread(thread);
      return result;
    }).finally(() => { this.openings--; this.#releaseIdleLease(); });
    // Keep observing native identity after the caller's deadline. Transport has
    // no thread-lifetime policy; this owner cleans up an abandoned result.
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        abandoned = true;
        reject(new Error(`Request timeout: ${method} (30000ms)`));
      }, 30_000);
      void native.then(result => { window.clearTimeout(timer); resolve(result); }, error => {
        window.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async waitUntilReady(): Promise<void> {
    if (this.#stop.phase === 'stopping') await this.#stop.pending;
    if (!this.observer) throw new Error('Codex thread scope is detached.');
    if (this.stopped && this.hasWork) throw new Error('The previous Codex work is still stopping. Retry when it finishes.');
  }

  async beforeTurn(): Promise<void> {
    await this.waitUntilReady();
    this.#stop = { phase: 'ready' };
  }

  async startTurn<T>(method: 'turn/start' | 'thread/compact/start', params: { threadId: string } & Record<string, unknown>, releaseInput?: () => void): Promise<T> {
    const thread = this.#adopt(params.threadId, null);
    thread.activity = { phase: 'starting', turnId: null };
    thread.revision++;
    if (releaseInput) thread.inputs.add(releaseInput);
    const request = this.connection.transport.request<T>(method, params);
    thread.starting = request;
    try {
      const result = await request;
      const turn = (result as { turn?: Turn }).turn;
      if (thread.starting === request && turn && !thread.completed.has(turn.id)) {
        thread.activity = { phase: 'active', turnId: turn.id };
        thread.revision++;
      }
      return result;
    } catch (error) {
      if (thread.starting === request) {
        if (ambiguous(error)) thread.activity = { phase: 'unknown', turnId: thread.activity.turnId };
        else this.#idle(thread);
      }
      throw error;
    } finally {
      if (thread.starting === request) {
        thread.starting = undefined;
        this.#releaseInputs(thread);
        if (this.stopped) void this.#stopThread(thread);
      }
      this.#releaseIdleLease();
      this.observer?.workChanged();
    }
  }

  async steer<T>(params: { threadId: string } & Record<string, unknown>, releaseInput: () => void): Promise<T> {
    const thread = this.#adopt(params.threadId, null);
    thread.inputs.add(releaseInput);
    try {
      const result = await this.connection.transport.request<T>('turn/steer', params);
      thread.inputs.delete(releaseInput);
      releaseInput();
      return result;
    } catch (error) {
      if (!ambiguous(error)) { thread.inputs.delete(releaseInput); releaseInput(); }
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.observer) await this.observer.stop();
    await this.detach();
  }

  /** Stop retains the observer; detachment uses the same native cleanup path. */
  stop(): Promise<void> {
    if (this.#stop.phase === 'stopping') return this.#stop.pending;
    const pending = this.#stopThreads().finally(() => {
      this.#stop = { phase: 'stopped' };
      this.#releaseIdleLease();
    });
    this.#stop = { phase: 'stopping', pending };
    return pending;
  }

  async #stopThreads(): Promise<void> {
    // Known children can stop while a requested root start is awaiting identity.
    await Promise.all([...this.threads.values()].map(thread => this.#stopThread(thread)));
    await Promise.allSettled([...this.threads.values()].flatMap(thread => thread.starting ? [thread.starting] : []));
    await Promise.all([...this.threads.values()].map(thread => this.#stopThread(thread)));
  }

  detach(): Promise<void> {
    if (this.#attachment.phase === 'closed') return Promise.resolve();
    if (this.#attachment.phase === 'attached') this.#attachment = { phase: 'detached', cleanup: new AsyncDisposal() };
    return this.#attachment.cleanup.run(async () => {
      await this.stop();
      await Promise.all([...this.threads.values()].map(thread => this.#unsubscribeIdle(thread)));
      this.#releaseIdleLease();
    });
  }

  /** Explicit reattachment may replace an inactive, detached cleanup observer. */
  relinquish(threadId: string, receiver: CodexThreadClient): CodexThreadRelinquishResult {
    const thread = this.threads.get(threadId);
    if (this.observer || !thread) return 'owned';
    if (this.openings) return 'stopping';
    const subtree = [thread];
    for (let i = 0; i < subtree.length; i++) {
      for (const child of this.threads.values()) {
        if (child.parentId === subtree[i].id) subtree.push(child);
      }
    }
    if (subtree.some(owned => owned.activity.phase !== 'idle' || owned.starting !== undefined || owned.stopping !== undefined)) return 'stopping';
    for (const owned of subtree) this.#forget(owned.id);
    for (const child of subtree.slice(1)) {
      receiver.adoptChild({ id: child.id, status: { type: 'idle' } }, child.parentId!, child.completed);
    }
    return { completedTurnIds: thread.completed };
  }

  /** Retires client authority without claiming that native work has stopped. */
  releaseTurn(threadId: string, turnId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    thread.completed.add(turnId);
    // Server requests can identify a turn before its start acknowledgement.
    // Preserve that native identity until cleanup, even though client authority ended.
    if (thread.activity.phase === 'starting' && !thread.activity.turnId) thread.activity.turnId = turnId;
  }

  serverRequest(id: string | number, method: string, params: unknown): Promise<unknown> {
    const data = params as { threadId?: string; turnId?: string };
    if (data.threadId && data.turnId && this.threads.get(data.threadId)?.completed.has(data.turnId)) {
      return Promise.reject(new Error('Stale Codex server request'));
    }
    return this.observer?.serverRequest(id, method, params)
      ?? Promise.reject(new Error('Codex chat has closed.'));
  }

  notification(method: string, params: unknown): void {
    const data = params as { threadId?: string; thread?: Thread; turnId?: string; turn?: Turn; status?: { type: string }; item?: { type: string; agentThreadId?: string } };
    const id = data.threadId ?? data.thread?.id;
    const thread = id ? this.threads.get(id) : undefined;
    if (!thread) return;
    if (!thread.abandoned) this.observer?.nativeActivity?.(method, params);
    const turnId = data.turn?.id ?? data.turnId;
    if (method === 'turn/started' && thread.parentId === null && !thread.abandoned) this.observer?.rootTurnStarted(thread.id);
    // Streamed output leaves the owned work as it was; only these change it.
    let workChanged = THREAD_STATE_METHODS.has(method);
    if (method === 'item/completed' && data.item?.type === 'subAgentActivity' && data.item.agentThreadId) {
      workChanged = true;
      const child = this.#adopt(data.item.agentThreadId, thread.id);
      child.abandoned ||= thread.abandoned;
      if (this.stopped || child.abandoned) void this.#stopThread(child);
      else void this.#readState(child);
    }
    if (turnId && thread.completed.has(turnId) && data.item?.type !== 'subAgentActivity') {
      // An errored run can settle locally before its native turn stops. Keep that
      // cleanup, but never let its late completion idle a newer start or turn.
      if (method === 'turn/completed' && thread.activity.turnId === turnId) {
        this.#idle(thread);
        this.observer?.workChanged();
      }
      return;
    }
    if (method === 'turn/started') {
      thread.activity = { phase: 'active', turnId: turnId ?? null };
      thread.revision++;
    } else if (method === 'turn/completed') {
      if (turnId) thread.completed.add(turnId);
      if (!thread.activity.turnId || thread.activity.turnId === turnId) this.#idle(thread);
    } else if (method === 'thread/status/changed') {
      if (data.status?.type === 'active') { thread.activity = { phase: 'active', turnId: thread.activity.turnId }; thread.revision++; }
      else if (data.status && (!thread.starting || this.stopped)) this.#idle(thread);
    } else if (method === 'thread/closed') {
      this.#idle(thread);
      this.#forget(thread.id);
    }
    if ((this.stopped || thread.abandoned) && thread.activity.phase === 'active') void this.#stopThread(thread);
    if (!thread.abandoned && !(this.stopped && thread.parentId === null && turnId)) this.observer?.notification(method, params);
    if (workChanged) this.observer?.workChanged();
  }

  closed(): void {
    for (const thread of this.threads.values()) this.#idle(thread);
    this.threads.clear();
    if (this.#attachment.phase === 'attached') this.#attachment = { phase: 'closed' };
    void this.lease?.release();
    this.lease = null;
  }

  #adopt(threadId: string, parentId: string | null): OwnedThread {
    const existing = this.threads.get(threadId);
    if (existing) return existing;
    const completed = this.connection.threads.claim(threadId, this);
    const thread: OwnedThread = { id: threadId, parentId, activity: { phase: parentId === null ? 'idle' : 'unknown', turnId: null }, revision: 0, subscribed: parentId !== null, abandoned: false, completed: new Set(completed), inputs: new Set() };
    this.threads.set(threadId, thread);
    return thread;
  }

  #stopThread(thread: OwnedThread): Promise<void> {
    if (thread.stopping) return thread.stopping;
    if (!this.connection.isAlive()) return Promise.resolve();
    const observedRevision = thread.revision;
    const stopping = (async () => {
      if (thread.starting && !thread.activity.turnId) return;
      if (thread.activity.phase === 'unknown' && !await this.#readState(thread)) return;
      if (thread.activity.phase === 'active' || thread.activity.phase === 'starting') {
        this.lease ??= this.connection.retain();
        const revision = thread.revision;
        const turnId = thread.activity.turnId;
        try {
          await this.connection.transport.request('turn/interrupt', { threadId: thread.id, turnId: turnId ?? '' });
          // Empty-ID interrupts acknowledge submission only. Global idle/closed
          // notifications remain observable even after unsubscribe.
          if (turnId && revision === thread.revision) this.#idle(thread);
        } catch {
          await this.#readState(thread);
        }
      }
      await this.#unsubscribeIdle(thread);
    })().finally(() => {
      thread.stopping = undefined;
      if ((this.stopped || thread.abandoned) && thread.activity.phase === 'active' && thread.revision !== observedRevision) void this.#stopThread(thread);
      this.#releaseIdleLease();
      this.observer?.workChanged();
    });
    thread.stopping = stopping;
    return stopping;
  }

  async #readState(thread: OwnedThread): Promise<boolean> {
    const revision = thread.revision;
    try {
      const { thread: native } = await this.connection.transport.request<ThreadReadResult>('thread/read', { threadId: thread.id, includeTurns: false });
      if (revision === thread.revision) {
        if (native.status.type === 'active') thread.activity = { phase: 'active', turnId: thread.activity.turnId };
        else this.#idle(thread);
      }
      return true;
    } catch (error) {
      if (error instanceof CodexRPCResponseError && /no rollout found|thread not (?:found|loaded)/i.test(error.message)) {
        this.#idle(thread);
        return true;
      }
      return false;
    } finally {
      this.observer?.workChanged();
    }
  }

  async #unsubscribeIdle(thread: OwnedThread): Promise<void> {
    if ((this.observer && !thread.abandoned) || thread.activity.phase !== 'idle' || !thread.subscribed || !this.connection.isAlive()) return;
    thread.subscribed = false;
    await this.connection.transport.request('thread/unsubscribe', { threadId: thread.id }).catch(() => undefined);
    // Keep only this scope's status ownership until thread/closed or explicit
    // reattachment. It carries no idle process lease or UI references.
  }

  #idle(thread: OwnedThread): void {
    if (this.stopped && thread.activity.turnId) thread.completed.add(thread.activity.turnId);
    thread.activity = { phase: 'idle', turnId: null };
    thread.revision++;
    this.#releaseInputs(thread);
    if (!this.observer) void this.#unsubscribeIdle(thread);
    this.#releaseIdleLease();
  }

  #releaseInputs(thread: OwnedThread): void {
    // A status snapshot can precede the pending start's native acceptance.
    if (this.connection.isAlive() && (thread.activity.phase !== 'idle' || thread.starting)) return;
    for (const release of thread.inputs) release();
    thread.inputs.clear();
  }

  #releaseIdleLease(): void {
    if (this.observer || this.hasWork) return;
    const lease = this.lease;
    this.lease = null;
    void lease?.release().catch(() => undefined);
    if (!this.threads.size) this.connection.threads.release(this);
  }

  #forget(threadId: string): void {
    this.threads.delete(threadId);
    this.connection.threads.release(this, threadId);
    this.#releaseIdleLease();
  }
}

/** Only a native error response proves the request was not applied. */
function ambiguous(error: unknown): boolean {
  return !(error instanceof CodexRPCResponseError);
}
