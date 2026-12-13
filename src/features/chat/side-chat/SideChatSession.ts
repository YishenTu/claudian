import type {
  ProviderExecutionBackend,
  ProviderExecutionConfiguration,
  ProviderExecutionContext,
  ProviderExecutionEvent,
  ProviderExecutionInvalidationReason,
  ProviderExecutionLifecycleRegistry,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderInteractionPort,
  ProviderNativeResumeSeed,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
  ProviderToolPolicy,
} from '@/core/execution';
import { isSteerableExecutionSession } from '@/core/execution';
import { presentExecutionError } from '@/core/execution/presentExecutionError';
import type { ImageAttachment, ProviderId } from '@/core/types';
import type { SessionToolBinding } from '@/features/chat/execution/ChatExecutionCoordinator';
import { consumeExecutionEvents } from '@/features/chat/execution/consumeExecutionEvents';
import { ExecutionInteractions } from '@/features/chat/execution/ExecutionInteractions';
import { ExecutionSessionSupervisor } from '@/features/chat/execution/ExecutionSessionSupervisor';
import { SessionEventStream } from '@/features/chat/execution/SessionEventStream';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { toError } from '@/utils/error';

export interface SideChatTurnRequest {
  /** Revalidate transient interaction ownership after asynchronous preparation. */
  readonly assertBeforeHandoff?: () => void;
  readonly text: string;
  readonly images: readonly ImageAttachment[];
  readonly context?: ProviderExecutionContext;
  readonly configuration: ProviderExecutionConfiguration;
  readonly toolPolicy?: ProviderToolPolicy;
}

export type SideChatTurnResult = {
  readonly accepted: boolean;
  readonly nativeUserMessageId?: string;
} & (
  | { readonly status: 'completed'; readonly checkpointId?: string }
  | { readonly status: 'cancelled' | 'invalidated' }
  | { readonly status: 'error'; readonly error: Extract<ProviderExecutionEvent, { type: 'execution_error' }> }
);

export type SideChatTurnStatus = SideChatTurnResult['status'];

export interface SideChatSessionDeps {
  readonly providerId: ProviderId;
  readonly ephemeral: boolean;
  readonly lifecycleRegistry: ProviderExecutionLifecycleRegistry;
  readonly resolveBackend: (providerId: ProviderId) => ProviderExecutionBackend;
  /**
   * Produces the captured fork state once; the provider owns how it is materialized.
   * Retries reuse it instead of refolding a newer source checkpoint.
   */
  readonly buildChildResumeState: () => Promise<Readonly<Record<string, unknown>>>;
  readonly workingDirectory: string;
  readonly interactionPort: ProviderInteractionPort;
  /** Binds the parent conversation's session tools for each provider session the child acquires. */
  readonly bindSessionTools?: () => SessionToolBinding | undefined;
  readonly onRequestedEvent?: (event: ProviderExecutionEvent) => void | Promise<void>;
  readonly onSessionEvent?: (event: ProviderSessionEvent, isCurrent: () => boolean) => void | Promise<void>;
  readonly onBackgroundWorkChanged?: () => void;
  readonly onInvalidated?: (reason: ProviderExecutionInvalidationReason) => void;
  readonly onError?: (error: unknown) => void;
}

interface ActiveSideExecution {
  readonly phase: 'active';
  readonly request: SideChatTurnRequest;
  readonly session: ProviderExecutionSession;
  readonly generation: number;
  readonly run: ProviderExecutionRun;
  readonly controller: AbortController;
  terminationOverride: 'cancelled' | 'invalidated' | null;
}

interface SideSessionBinding {
  readonly phase: 'bound';
  readonly events: SessionEventStream;
  readonly tools?: SessionToolBinding;
  model?: string;
  lastSnapshotRevision: number;
}

/**
 * Memory-owned multi-turn execution for one side chat.
 *
 * It holds a lifecycle lease of its own until disposal, and keeps the
 * child's normalized resume state in memory. Nothing here reaches conversation
 * persistence, the accepted-input ledger, or the parent's execution owner.
 */
export class SideChatSession {
  readonly #supervisor: ExecutionSessionSupervisor;
  readonly #interactions: ExecutionInteractions;
  #session:
    | { phase: 'unbound' | 'ended' }
    | SideSessionBinding
    | { phase: 'disposed'; disposal: AsyncDisposal } = { phase: 'unbound' };
  // The seed survives provider replacement. A turn can be preparing before a binding or settling after it.
  #seed: ProviderNativeResumeSeed | null = null;
  #execution: { phase: 'preparing' | 'settling'; controller: AbortController } | ActiveSideExecution | null = null;
  // Admitted background deliveries finish independently of their native session.
  #pendingWorkCount = 0;

  constructor(private readonly deps: SideChatSessionDeps) {
    this.#supervisor = new ExecutionSessionSupervisor(deps.lifecycleRegistry);
    this.#interactions = new ExecutionInteractions({
      port: deps.interactionPort,
      isCurrent: request => this.#isInteractionCurrent(request),
      staleError: id => new SideChatInteractionStaleError(id),
    });
  }

  /** Native child identity once the provider established one; undefined before that. */
  get providerSessionId(): string | undefined {
    return this.#seed?.providerSessionId;
  }

  get #active(): ActiveSideExecution | null {
    return this.#execution?.phase === 'active' ? this.#execution : null;
  }

  get #binding(): SideSessionBinding | null {
    return this.#session.phase === 'bound' ? this.#session : null;
  }

  get #disposed(): boolean {
    return this.#session.phase === 'disposed';
  }

  get hasBackgroundWork(): boolean {
    return this.#binding?.events.hasBackgroundWork || this.#pendingWorkCount > 0
      || (this.#supervisor.current?.session.hasBackgroundWork?.() ?? false);
  }

  async execute(request: SideChatTurnRequest): Promise<SideChatTurnResult> {
    this.#assertAvailable();
    if (this.#execution) {
      throw new Error('A side chat execution is already active');
    }
    const controller = new AbortController();
    this.#execution = { phase: 'preparing', controller };
    try {
      return await this.#executeRequest(request, controller);
    } finally {
      this.#execution = null;
    }
  }

  async #executeRequest(request: SideChatTurnRequest, controller: AbortController): Promise<SideChatTurnResult> {
    let session: ProviderExecutionSession;
    try {
      session = await this.#prepare(controller.signal);
      controller.signal.throwIfAborted();
    } catch (error) {
      if (controller.signal.aborted) {
        return { accepted: false, status: this.#disposed ? 'invalidated' : 'cancelled' };
      }
      throw error;
    }
    const supervised = this.#supervisor.current;
    const binding = this.#binding;
    if (!binding || !supervised || supervised.session !== session) {
      throw new Error('Side chat execution session became stale before handoff');
    }

    request.assertBeforeHandoff?.();
    binding.model = request.configuration.model;
    const run = session.execute({
      configuration: request.configuration,
      ...(request.context ? { context: request.context } : {}),
      input: [
        ...(request.text ? [{ text: request.text, type: 'text' as const }] : []),
        ...request.images.map(image => ({ image, type: 'image' as const })),
      ],
      signal: controller.signal,
      toolPolicy: request.toolPolicy ?? { kind: 'provider-default' },
    });
    const active: ActiveSideExecution = {
      request,
      controller,
      generation: supervised.generation,
      run,
      phase: 'active',
      session,
      terminationOverride: null,
    };
    this.#execution = active;
    try {
      return await this.#consumeRun(active);
    } finally {
      this.#interactions.dismissTurn(active.run.turnId, 'native-rejected');
      this.#execution = { phase: 'settling', controller };
      this.#captureSnapshot();
    }
  }

  /** Deliver an answer to the current child turn without preparing or replacing its session. */
  async steer(text: string): Promise<boolean> {
    const active = this.#active;
    if (!this.#binding || !active || active.controller.signal.aborted
      || !this.#supervisor.isCurrent(active.session, active.generation)
      || !isSteerableExecutionSession(active.session)) return false;
    return active.session.steer({
      configuration: active.request.configuration,
      input: [{ type: 'text', text }],
      signal: active.controller.signal,
      toolPolicy: active.request.toolPolicy ?? { kind: 'provider-default' },
    });
  }

  cancel(): void {
    this.#execution?.controller.abort();
    const active = this.#active;
    if (!active) {
      if (this.#binding?.events.hasBackgroundWork || this.#supervisor.current?.session.hasBackgroundWork?.()) this.#supervisor.current?.session.cancel();
      return;
    }
    active.terminationOverride = 'cancelled';
    this.#interactions.dismissTurn(active.run.turnId, 'cancelled');
    active.run.cancel();
  }

  dispose(): Promise<void> {
    const binding = this.#binding;
    if (this.#session.phase !== 'disposed') this.#session = { phase: 'disposed', disposal: new AsyncDisposal() };
    return this.#session.disposal.run(() => {
      this.#execution?.controller.abort();
      this.#invalidateRun();
      this.#interactions.dismissAll('session-disposed');
      binding?.tools?.dispose();
      return this.#supervisor.release();
    });
  }

  async #prepare(signal: AbortSignal): Promise<ProviderExecutionSession> {
    signal.throwIfAborted();
    const existing = this.#supervisor.current;
    if (existing && this.#supervisor.isCurrent(existing.session, existing.generation)) {
      return existing.session;
    }

    const seed = await this.#resolveSeed();
    signal.throwIfAborted();
    this.#assertAvailable();
    const backend = this.deps.resolveBackend(this.deps.providerId);
    if (backend.providerId !== this.deps.providerId) {
      throw new Error(
        `Side chat backend provider mismatch: expected ${this.deps.providerId}, got ${backend.providerId}`,
      );
    }
    this.#binding?.tools?.dispose();
    const sessionTools = this.deps.bindSessionTools?.();
    let supervised;
    try {
      supervised = this.#supervisor.acquire(
        backend,
        {
          interactionPort: this.#interactions,
          lifecycle: this.deps.ephemeral ? 'ephemeral' : 'persistent',
          nativePersistence: this.deps.ephemeral ? 'disabled-if-supported' : 'enabled',
          resumeSeed: seed,
          workingDirectory: this.deps.workingDirectory,
          ...(sessionTools ? { sessionTools: sessionTools.port } : {}),
        },
        reason => this.#handleInvalidation(reason),
        event => this.#handleSessionEvent(event),
      );
    } catch (error) {
      sessionTools?.dispose();
      throw error;
    }
    this.#session = {
      phase: 'bound',
      events: new SessionEventStream(supervised.session.sessionInstanceId),
      tools: sessionTools,
      lastSnapshotRevision: -1,
    };
    return supervised.session;
  }

  async #resolveSeed(): Promise<ProviderNativeResumeSeed> {
    if (this.#seed) return this.#seed;
    // Only the admitted foreground turn prepares a child. Failed preparation leaves the seed unset for retry.
    const providerState = await this.deps.buildChildResumeState();
    // The parent's provider session id is deliberately absent: seeding it would
    // bypass pending-fork handling and risk resuming the source conversation.
    this.#seed = { providerState };
    return this.#seed;
  }

  async #consumeRun(active: ActiveSideExecution): Promise<SideChatTurnResult> {
    let accepted = false;
    let nativeUserMessageId: string | undefined;

    const terminal = await consumeExecutionEvents(
      active.run, active.session.sessionInstanceId, active.request.configuration.model, () => this.#active === active,
      async event => {
        if (event.type === 'turn_started' && event.accepted) {
          accepted = true;
          nativeUserMessageId = event.nativeUserMessageId ?? nativeUserMessageId;
        } else if (event.type === 'user_message_started') {
          nativeUserMessageId = event.nativeUserMessageId ?? nativeUserMessageId;
        } else if (event.type === 'session_state_changed' || event.type === 'permission_mode_changed') {
          this.#applySnapshot(event.snapshot);
        }

        await this.#deliverRequestedEvent(event);
      },
    );
    if (active.terminationOverride
      && !(active.terminationOverride === 'cancelled' && terminal?.type === 'turn_completed')) {
      return { accepted, status: active.terminationOverride };
    }
    if (!terminal) {
      return { accepted, status: 'cancelled' };
    }
    if (terminal.type === 'turn_completed') {
      const checkpointId = terminal.nativeAssistantId ?? terminal.nativeCheckpointId;
      return { accepted, checkpointId, nativeUserMessageId, status: 'completed' };
    }
    if (terminal.type === 'cancelled') {
      return { accepted, nativeUserMessageId, status: 'cancelled' };
    }
    return {
      accepted,
      error: presentExecutionError(terminal),
      nativeUserMessageId,
      status: 'error',
    };
  }

  async #deliverRequestedEvent(event: ProviderExecutionEvent): Promise<void> {
    try {
      await this.deps.onRequestedEvent?.(event);
    } catch (error) {
      this.deps.onError?.(toError(error, 'Side chat event handler failed'));
    }
  }

  #handleSessionEvent(event: ProviderSessionEvent): void {
    const binding = this.#binding;
    const current = this.#supervisor.current;
    if (!binding || !current) return;
    const admitted = binding.events.accept(event, binding.model);
    if (!admitted) return;
    if (event.type === 'background_turn_completed') {
      // The child tracks queued rendering separately in #trackWork.
      binding.events.settleBackgroundTurn(event.scope.turnId);
      this.#interactions.dismissTurn(event.scope.turnId, 'native-rejected');
    } else if (event.type === 'session_error') {
      binding.events.endBackgroundTurns();
      binding.model = undefined;
      this.#interactions.dismissAll('native-rejected');
    }
    if (event.type === 'session_state_changed' || event.type === 'permission_mode_changed') {
      this.#applySnapshot(event.snapshot);
    }
    const isCurrent = () => !this.#disposed && this.#supervisor.current === current;
    const deliver = async () => {
      if (isCurrent()) await this.deps.onSessionEvent?.(admitted, isCurrent);
    };
    // The renderer admits events synchronously, then owns its rendering queue.
    this.#trackWork(deliver());
  }

  #handleInvalidation(reason: ProviderExecutionInvalidationReason): void {
    const binding = this.#binding;
    if (!this.#disposed) this.#session = { phase: this.deps.ephemeral ? 'ended' : 'unbound' };
    binding?.tools?.dispose();
    this.#invalidateRun();
    this.#interactions.dismissAll('provider-transition');
    this.deps.onInvalidated?.(reason);
    this.deps.onBackgroundWorkChanged?.();
  }

  #invalidateRun(): void {
    const active = this.#active;
    if (active) {
      active.terminationOverride = 'invalidated';
      active.controller.abort();
      active.run.cancel();
    }
  }

  #captureSnapshot(): void {
    const current = this.#supervisor.current;
    if (!current) return;
    this.#applySnapshot(current.session.getSnapshot());
  }

  /** Keeps the child's normalized resume state in memory only. */
  #applySnapshot(snapshot: ProviderSessionSnapshot): void {
    const binding = this.#binding;
    if (!binding || snapshot.providerId !== this.deps.providerId || snapshot.revision <= binding.lastSnapshotRevision) return;
    binding.lastSnapshotRevision = snapshot.revision;
    const providerSessionId = snapshot.providerSessionId ?? this.providerSessionId;
    const retained = { ...(this.#seed?.providerState ?? {}) };
    for (const key of snapshot.providerStateDeletes ?? []) delete retained[key];
    const providerState = { ...retained, ...snapshot.providerState };
    this.#seed = {
      ...(providerSessionId ? { providerSessionId } : {}),
      ...(Object.keys(providerState).length > 0 ? { providerState } : {}),
    };
  }

  #trackWork(work: Promise<unknown>): void {
    this.#pendingWorkCount += 1;
    this.deps.onBackgroundWorkChanged?.();
    void work
      .catch(error => this.deps.onError?.(toError(error, 'Side chat session event failed')))
      .finally(() => {
        this.#pendingWorkCount = Math.max(0, this.#pendingWorkCount - 1);
        this.deps.onBackgroundWorkChanged?.();
      });
  }

  #isInteractionCurrent(request: {
    sessionInstanceId: string;
    turnId: string;
  }): boolean {
    const current = this.#supervisor.current;
    if (
      this.#disposed
      || !current
      || request.sessionInstanceId !== current.session.sessionInstanceId
    ) {
      return false;
    }
    return this.#active?.run.turnId === request.turnId
      || (this.#binding?.events.hasBackgroundTurn(request.turnId) ?? false);
  }

  #assertAvailable(): void {
    if (this.#disposed) {
      throw new Error('Side chat session is disposed');
    }
    if (this.#session.phase === 'ended') {
      throw new Error('This side chat has ended. Discard it and start a new side chat.');
    }
  }
}

export class SideChatInteractionStaleError extends Error {
  constructor(readonly interactionId: string) {
    super(`Side chat interaction is stale: ${interactionId}`);
    this.name = 'SideChatInteractionStaleError';
  }
}
