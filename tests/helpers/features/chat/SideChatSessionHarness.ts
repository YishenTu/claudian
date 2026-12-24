import { randomUUID } from 'node:crypto';

import { FakeExecutionRun, type WithoutScope } from '@test/helpers/core/FakeExecutionRun';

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
  SteerableExecutionSession,
} from '@/core/execution';

/** Narrow provider boundary with controllable snapshots and session-level events. */
export class FakeSideSession implements ProviderExecutionSession {
  readonly sessionInstanceId = randomUUID();
  readonly requests: ProviderExecutionRequest[] = [];
  disposeCalls = 0;
  cancelCalls = 0;
  /** A native task that outlives its turn (Claude background shell), which the provider keeps the process for. */
  liveNativeTask = false;
  /** The peer can take the prompt before it confirms admission. */
  confirmOnExecute = true;
  beginNativeHistoryCheck?: ProviderExecutionSession['beginNativeHistoryCheck'];
  blocksSessionMessage?: ProviderExecutionSession['blocksSessionMessage'];
  hasBackgroundWork?: ProviderExecutionSession['hasBackgroundWork'];
  /** The live background tasks the session reports; announce changes with `background_tasks_changed`. */
  backgroundTasks: ProviderBackgroundTask[] = [];
  /** Stop requests in order; each settles through `stopResults` when one is queued. */
  readonly stoppedTasks: string[] = [];
  readonly stopResults: Array<Promise<void>> = [];
  private lastBackgroundScope?: ProviderBackgroundEventScope;
  // Task notifications still refer to the latest run after it settles.
  private state:
    | { status: 'idle' | 'disposed'; latest?: FakeExecutionRun }
    | { status: 'executing'; latest: FakeExecutionRun } = { status: 'idle' };
  private revision = 0;
  private providerSessionId: string | undefined;
  private providerState: Record<string, unknown> | undefined;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private sessionSequence = 0;
  private readonly backgrounds = new Map<string, number>();

  constructor(
    readonly config: ProviderSessionConfig,
    private readonly onExecute: (request: ProviderExecutionRequest) => void = () => undefined,
    readonly providerId: string = 'claude',
  ) {}

  private get active(): FakeExecutionRun | null {
    return this.state.status === 'executing' ? this.state.latest : null;
  }

  blocksIdleRelease(): boolean { return this.liveNativeTask; }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] { return this.backgroundTasks; }

  stopBackgroundTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
    return this.stopResults.shift() ?? Promise.resolve();
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.active) throw new Error('A side execution is already active');
    this.requests.push(request);
    const run = new FakeExecutionRun(this.sessionInstanceId, () => this.cancel());
    this.state = { status: 'executing', latest: run };
    if (this.confirmOnExecute) run.emit({ accepted: true, type: 'turn_started' });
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
      ...(event.type === 'task_notification' && this.state.latest ? { afterRequestedEvent: this.state.latest.currentScope() } : {}),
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
    this.active?.finish({ nativeAssistantId, reason: 'completed', type: 'turn_completed' });
    this.state = { status: 'idle', latest: this.state.latest };
  }

  fail(message: string, category: 'provider' | 'provider-session-missing' = 'provider'): void {
    this.active?.finish({ category, message, recoverable: true, type: 'execution_error' });
    this.state = { status: 'idle', latest: this.state.latest };
  }

  cancel(): void {
    this.cancelCalls += 1;
    for (const turnId of [...this.backgrounds.keys()]) {
      this.emitBackgroundEvent({ type: 'background_turn_completed', reason: 'provider-ended' }, turnId);
    }
    this.active?.finish({ reason: 'Cancelled', type: 'cancelled' });
    this.state = { status: 'idle', latest: this.state.latest };
  }

  getSnapshot(): ProviderSessionSnapshot {
    return {
      providerId: this.providerId,
      ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
      ...(this.providerState ? { providerState: this.providerState } : {}),
      revision: this.revision,
      status: this.state.status,
    };
  }

  get activeTurnId(): string {
    if (!this.active) throw new Error('No active side run');
    return this.active.turnId;
  }


  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.cancel();
    this.state = { status: 'disposed', latest: this.state.latest };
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
  readonly providerId: string;
  readonly sessions: FakeSideSession[] = [];
  private readonly requestListeners = new Set<(request: ProviderExecutionRequest) => void>();

  constructor(private readonly options: { steerable?: boolean; providerId?: string } = {}) {
    this.providerId = options.providerId ?? 'claude';
  }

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
    const Session = this.options.steerable ? SteerableFakeSideSession : FakeSideSession;
    const session = new Session(config, onExecute, this.providerId);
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
