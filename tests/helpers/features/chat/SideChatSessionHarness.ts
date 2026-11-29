import { randomUUID } from 'node:crypto';

import type {
  ProviderBackgroundEventScope,
  ProviderBackgroundTask,
  ProviderExecutionBackend,
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderSessionConfig,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
  ProviderSessionStatus,
  SteerableExecutionSession,
} from '@/core/execution';

type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;

/** Narrow provider boundary with controllable snapshots and session-level events. */
export class FakeSideSession implements ProviderExecutionSession {
  readonly providerId = 'claude' as const;
  readonly sessionInstanceId = randomUUID();
  readonly requests: ProviderExecutionRequest[] = [];
  disposeCalls = 0;
  cancelCalls = 0;
  /** A native task that outlives its turn (Claude background shell), which the provider keeps the process for. */
  liveNativeTask = false;
  /** The live background tasks the session reports; announce changes with `background_tasks_changed`. */
  backgroundTasks: ProviderBackgroundTask[] = [];
  /** Stop requests in order; each settles through `stopResults` when one is queued. */
  readonly stoppedTasks: string[] = [];
  readonly stopResults: Array<Promise<void>> = [];
  private active: FakeRun | null = null;
  private lastBackgroundScope?: ProviderBackgroundEventScope;
  private latestRun: FakeRun | null = null;
  private status: Exclude<ProviderSessionStatus, 'invalidated'> = 'idle';
  private revision = 0;
  private providerSessionId: string | undefined;
  private providerState: Record<string, unknown> | undefined;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private sessionSequence = 0;
  private readonly backgrounds = new Map<string, number>();

  constructor(
    readonly config: ProviderSessionConfig,
    private readonly onExecute: (request: ProviderExecutionRequest) => void = () => undefined,
  ) {}

  blocksIdleRelease(): boolean { return this.liveNativeTask; }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] { return this.backgroundTasks; }

  stopBackgroundTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
    return this.stopResults.shift() ?? Promise.resolve();
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.active) throw new Error('A side execution is already active');
    this.requests.push(request);
    this.status = 'executing';
    const run = new FakeRun(this.sessionInstanceId, () => this.cancel());
    this.active = run;
    this.latestRun = run;
    run.emit({ accepted: true, type: 'turn_started' });
    this.onExecute(request);
    return run;
  }

  establishChild(providerSessionId: string, providerState?: Record<string, unknown>): void {
    this.providerSessionId = providerSessionId;
    this.providerState = providerState;
    this.revision += 1;
  }

  emitSessionEvent(event: WithoutScope<ProviderSessionEvent>): void {
    this.sessionSequence += 1;
    const scoped = {
      ...event,
      ...(event.type === 'task_notification' ? { afterBackgroundEvent: this.lastBackgroundScope } : {}),
      ...(event.type === 'task_notification' && this.latestRun ? { afterRequestedEvent: this.latestRun.currentScope() } : {}),
      scope: {
        kind: 'session' as const,
        sequence: this.sessionSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
    } as ProviderSessionEvent;
    for (const listener of this.listeners) listener(scoped);
  }

  emitRawSessionEvent(event: ProviderSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  emitBackgroundEvent(event: WithoutScope<ProviderSessionEvent>, turnId = 'background-1'): void {
    const sequence = (this.backgrounds.get(turnId) ?? 0) + 1;
    this.backgrounds.set(turnId, sequence);
    if (event.type === 'background_turn_completed') this.backgrounds.delete(turnId);
    this.lastBackgroundScope = { kind: 'background', turnId, sequence, sessionInstanceId: this.sessionInstanceId };
    const scoped = { ...event, scope: this.lastBackgroundScope } as ProviderSessionEvent;
    for (const listener of this.listeners) listener(scoped);
  }

  emitOutput(event: WithoutScope<ProviderExecutionEvent>): void {
    this.active?.emit(event);
  }

  emitText(text: string): void {
    this.active?.emit({ text, type: 'text_delta' });
  }

  complete(nativeAssistantId = `assistant-${this.revision}`): void {
    this.status = 'idle';
    this.active?.finish({ nativeAssistantId, reason: 'completed', type: 'turn_completed' });
    this.active = null;
  }

  fail(message: string, category: 'provider' | 'provider-session-missing' = 'provider'): void {
    this.status = 'idle';
    this.active?.finish({ category, message, recoverable: true, type: 'execution_error' });
    this.active = null;
  }

  cancel(): void {
    this.cancelCalls += 1;
    for (const turnId of [...this.backgrounds.keys()]) {
      this.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'provider-ended' }, turnId);
    }
    this.status = 'idle';
    this.active?.finish({ reason: 'Cancelled', type: 'cancelled' });
    this.active = null;
  }

  getSnapshot(): ProviderSessionSnapshot {
    return {
      providerId: this.providerId,
      ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
      ...(this.providerState ? { providerState: this.providerState } : {}),
      revision: this.revision,
      status: this.status,
    } as ProviderSessionSnapshot;
  }

  get activeTurnId(): string {
    if (!this.active) throw new Error('No active side run');
    return this.active.turnId;
  }

  getStatus(): ProviderSessionStatus {
    return this.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.cancel();
    this.status = 'disposed';
    this.listeners.clear();
  }
}

/** A session whose provider accepts every steer; side sessions are not steerable unless a test opts in. */
export class SteerableFakeSideSession extends FakeSideSession implements SteerableExecutionSession {
  readonly steerRequests: ProviderExecutionRequest[] = [];
  private readonly steerListeners = new Set<(request: ProviderExecutionRequest) => void>();

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    this.steerRequests.push(request);
    for (const listener of [...this.steerListeners]) listener(request);
    return true;
  }

  /** Arm before submitting to observe the next steer. */
  nextSteer(): Promise<ProviderExecutionRequest> {
    return new Promise(resolve => {
      const listener = (request: ProviderExecutionRequest): void => {
        this.steerListeners.delete(listener);
        resolve(request);
      };
      this.steerListeners.add(listener);
    });
  }
}

export class FakeSideBackend implements ProviderExecutionBackend {
  readonly providerId = 'claude' as const;
  readonly sessions: FakeSideSession[] = [];
  private readonly requestListeners = new Set<(request: ProviderExecutionRequest) => void>();

  constructor(private readonly options: { steerable?: boolean } = {}) {}

  /** Arm before submitting so tests observe provider handoff without polling the DOM. */
  nextRequest(matches: (request: ProviderExecutionRequest) => boolean): Promise<ProviderExecutionRequest> {
    return new Promise(resolve => {
      const listener = (request: ProviderExecutionRequest): void => {
        if (!matches(request)) return;
        this.requestListeners.delete(listener);
        resolve(request);
      };
      this.requestListeners.add(listener);
    });
  }

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    const onExecute = (request: ProviderExecutionRequest): void => {
      for (const listener of [...this.requestListeners]) listener(request);
    };
    const session = this.options.steerable ? new SteerableFakeSideSession(config, onExecute) : new FakeSideSession(config, onExecute);
    this.sessions.push(session);
    return session;
  }

  get latest(): FakeSideSession {
    const session = this.sessions.at(-1);
    if (!session) throw new Error('No side session was created');
    return session;
  }

  get latestSteerable(): SteerableFakeSideSession {
    const session = this.latest;
    if (!(session instanceof SteerableFakeSideSession)) throw new Error('The latest session is not steerable');
    return session;
  }
}

export async function waitFor(
  predicate: () => boolean,
  message = 'side chat condition',
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

class FakeRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  private readonly queue = new EventQueue<ProviderExecutionEvent>();
  private sequence = 0;

  constructor(
    private readonly sessionInstanceId: string,
    private readonly onCancel: () => void,
  ) {
    this.events = this.queue;
  }

  emit(event: WithoutScope<ProviderExecutionEvent>): void {
    this.queue.push({ ...event, scope: this.scope() } as ProviderExecutionEvent);
  }

  finish(event: WithoutScope<ProviderExecutionEvent>): void {
    this.emit(event);
    this.queue.close();
  }

  cancel(): void {
    this.onCancel();
  }

  private scope() {
    this.sequence++;
    return this.currentScope();
  }

  currentScope() {
    return {
      executionId: this.executionId,
      kind: 'requested' as const,
      sequence: this.sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: this.turnId,
    };
  }
}

class EventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private closed = false;
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise(resolve => this.waiters.push(resolve));
  }

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}
