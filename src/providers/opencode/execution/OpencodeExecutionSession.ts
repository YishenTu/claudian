import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import {
  type ChatRewindMode,
  type ProviderBackgroundTask,
  type ProviderBackgroundTurnCompletedEvent,
  type ProviderBackgroundTurnStartedEvent,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidationReason,
  type ProviderSessionSnapshot,
  RequestedRunChannel,
  type RewindableExecutionSession,
  SessionSnapshotState,
  type SteerableExecutionSession,
} from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { ChatMessage } from '@/core/types';
import { t } from '@/i18n/i18n';
import { errorMessage } from '@/utils/error';

import { ProviderModelUnavailableError } from '../../../core/providers/models/ProviderModelUnavailableError';
import { listOpencodeThinkingLevels, type OpencodeNativeModel } from '../http/OpencodeNativeModelCatalog';
import { type OpencodeServerService, withOpencodeServerLease } from '../http/OpencodeServerService';
import { projectOpencodeMetadata } from '../metadata/OpencodeMetadataProjection';
import { decodeOpencodeModelId, OPENCODE_DEFAULT_THINKING_LEVEL } from '../models';
import { buildOpencodePrompt } from '../runtime/buildOpencodePrompt';
import { resolveOpencodeSessionLaunch } from '../runtime/OpencodeBindingDatabase';
import { AUX_AGENT_IDS, OPENCODE_BUILD_AGENT_ID } from '../runtime/OpencodeExecutionAgents';
import { assertOpencodeModelAvailable } from '../runtime/OpencodeModelAvailability';
import { getOpencodeState } from '../types';
import { OpencodeHTTPSessionKernel } from './OpencodeHTTPSessionKernel';
import { rewindOpencodeSession } from './OpencodeRewind';
import {
  type OpencodeExecutionProfile,
  type OpencodeNativeOutput,
  type OpencodeNativeSessionInfo,
  type OpencodeSessionKernel,
  type OpencodeSessionKernelOptions,
  OpencodeSessionMissingError,
} from './OpencodeSessionContract';
import { OpencodeSessionPersistence } from './OpencodeSessionPersistence';

export type OpencodeSessionKernelFactory = (
  options: OpencodeSessionKernelOptions,
) => OpencodeSessionKernel;

export interface OpencodeExecutionSessionOptions {
  readonly serverService: OpencodeServerService;
  readonly createKernel?: OpencodeSessionKernelFactory;
}

interface KernelEpoch {
  retired: boolean;
  readonly metadata: AbortController;
}

function createKernelEpoch(): KernelEpoch {
  return { retired: false, metadata: new AbortController() };
}

/**
 * The kernel slot. A kernel connects, then opens the native session; disposal empties the slot
 * synchronously and keeps the in-flight teardown so the next turn waits for it.
 */
type OpencodeKernelSlot =
  | { readonly phase: 'none' }
  | { readonly phase: 'connecting'; readonly kernel: OpencodeSessionKernel }
  | {
      readonly phase: 'open';
      readonly kernel: OpencodeSessionKernel;
      /** The profile and system prompt the kernel was connected with. */
      readonly configurationKey: string;
      readonly native: OpencodeNativeSessionInfo;
    }
  | { readonly phase: 'disposing'; readonly disposal: Promise<void> };

const NO_KERNEL: OpencodeKernelSlot = { phase: 'none' };

/** One requested run and its live-output gate. */
interface OpencodeActiveRun {
  readonly run: RequestedRunChannel;
  /** Between the prompt being sent and the run ending; native output outside it is not this run's. */
  liveOutput: boolean;
  accepted: boolean;
  /**
   * Cancellation this session accepted: unlike the channel's request, a cancel arriving after native
   * completion leaves it false so the run still completes.
   */
  cancellationRequested: boolean;
  nativeCompleted: boolean;
  /** Whether this run started or configured native work that cancellation must stop. */
  ownsNativeWork: boolean;
}

export class OpencodeExecutionSession implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  readonly providerId = 'opencode' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly persistence: OpencodeSessionPersistence;
  private readonly createKernel: OpencodeSessionKernelFactory;
  private activeRun: OpencodeActiveRun | null = null;
  private kernelSlot: OpencodeKernelSlot = NO_KERNEL;
  /**
   * The kernel generation callbacks belong to. A retired epoch admits no new turn; its metadata
   * work is aborted when it is retired, superseded, or replaced.
   * Kept outside `kernelSlot` for its different lifetime: it is replaced before the kernel exists,
   * and disposal installs a fresh one that fences the old kernel's callbacks while no kernel is set.
   */
  private kernelEpoch: KernelEpoch = createKernelEpoch();

  private nativeSessionId: string | null;
  private nativeConversationContextEstablished: boolean;
  private databasePath: string | null;
  private readonly seedProviderState: Readonly<Record<string, unknown>>;
  private readonly state: SessionSnapshotState;
  // Separate on purpose: `disposed` flips before teardown runs listeners; the promise exists only after.
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  private lifecycleGeneration = 0;
  private readonly backgroundScopes = new Map<string, { id: string; sequence: number; originatingTurnId?: string }>();
  private backgroundTurn: { id: string; sequence: number } | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: OpencodeExecutionSessionOptions,
  ) {
    this.persistence = new OpencodeSessionPersistence(config);
    this.createKernel = options.createKernel
      ?? ((kernelOptions) => new OpencodeHTTPSessionKernel(kernelOptions, options.serverService, this.persistence));
    const providerState = getOpencodeState(config.resumeSeed?.providerState);
    this.nativeSessionId = config.resumeSeed?.providerSessionId ?? providerState.sessionId ?? null;
    this.seedProviderState = Object.freeze({ ...providerState });
    this.databasePath = providerState.databasePath ?? null;
    this.nativeConversationContextEstablished = typeof providerState
      .nativeConversationContextEstablished === 'boolean'
      ? providerState.nativeConversationContextEstablished
      : this.nativeSessionId !== null;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: this.seedProviderState,
      readProviderSessionId: () => this.nativeSessionId,
      projectProviderState: state => ({
        ...state,
        ...(this.databasePath ? { databasePath: this.databasePath } : {}),
        ...(
          this.nativeSessionId
          || typeof state.nativeConversationContextEstablished === 'boolean'
            ? {
                nativeConversationContextEstablished:
                  this.nativeConversationContextEstablished,
              }
            : {}
        ),
      }),
      sessionInstanceId: this.sessionInstanceId,
    });
  }

  previewRewind(userId: string, _assistantId: string | undefined, mode: ChatRewindMode = 'code-and-conversation') {
    return this.#rewind(userId, mode, true);
  }

  rewind(userId: string, _assistantId: string | undefined, mode: ChatRewindMode = 'code-and-conversation') {
    return this.#rewind(userId, mode, false);
  }

  async #rewind(userId: string, mode: ChatRewindMode, preview: boolean) {
    const sessionId = this.nativeSessionId;
    const idle = () => !this.disposed && !this.activeRun && !this.backgroundTurn && !this.blocksIdleRelease() && !this.#currentKernel()?.hasNativeWork;
    if (!sessionId || this.state.hasProviderStateValue('forkSource')) return { canRewind: false, error: t('chat.rewind.targetMissing') };
    if (!idle()) return { canRewind: false, error: t('chat.rewind.busy') };
    const cwd = this.config.workingDirectory;
    const service = this.options.serverService;
    const { launch, database } = await resolveOpencodeSessionLaunch(this.host, service, cwd, this.databasePath);
    if (!database.accessible) return { canRewind: false, error: t('chat.rewind.targetMissing') };
    const result = await withOpencodeServerLease(service, launch.cliPath, cwd, launch.environment,
      client => rewindOpencodeSession(client, sessionId, userId, mode, preview, idle), launch.target);
    if (result.emptied) {
      this.nativeConversationContextEstablished = false;
      this.state.bumpRevision();
    }
    return result;
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('OpenCode execution session is disposed');
    if (this.activeRun || this.backgroundTurn) {
      throw new Error('OpenCode execution session already has an active run');
    }
    const run = new RequestedRunChannel({
      onCancel: () => this.#cancelRun(active),
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: OpencodeActiveRun = {
      cancellationRequested: false,
      nativeCompleted: false,
      ownsNativeWork: false,
      run,
      liveOutput: false,
      accepted: false,
    };
    this.activeRun = active;
    run.attachAbortSignal(request.signal);
    if (!active.cancellationRequested) {
      void this.#startRun(active, request);
    }
    return run;
  }

  cancel(): void {
    if (this.activeRun && !this.activeRun.run.isTerminal) {
      this.activeRun.run.cancel();
      return;
    }
    if (this.disposed || (!this.backgroundTurn && this.backgroundScopes.size === 0)) return;
    this.lifecycleGeneration += 1;
    this.#interruptKernel();
    if (this.backgroundTurn) {
      // The native interrupt records the turn's `idle` outcome as interrupted, which history replays.
      this.#emitBackground({ type: 'background_turn_completed', reason: 'interrupted', providerSessionId: this.nativeSessionId ?? undefined });
      this.backgroundTurn = null;
    }
    this.#invalidate('cancelled', true, new Error('Cancelled'));
    this.#emitSessionSnapshot();
    void this.#disposeKernel();
  }

  /** Accepts only while the requested run can still deliver input to its native inbox. */
  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    try {
      assertOpencodeModelAvailable(this.host, request.configuration.model);
    } catch (error) {
      if (error instanceof ProviderModelUnavailableError) return false;
      throw error;
    }
    const active = this.activeRun;
    const slot = this.kernelSlot;
    if (
      !active
      || active.run.isTerminal
      || active.cancellationRequested
      || !isAcceptingLiveOutput(active)
      || slot.phase !== 'open'
      || request.signal.aborted
    ) return false;
    return slot.kernel.steer(slot.native.sessionId, buildPrompt(request, false));
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.#currentKernel()?.backgroundTasks ?? [];
  }

  stopBackgroundTask(taskId: string): Promise<void> {
    const kernel = this.#currentKernel();
    if (!kernel) return Promise.reject(new Error('OpenCode is not running.'));
    return kernel.stopBackgroundTask(taskId);
  }

  /** Releasing disposes the kernel, which interrupts its child sessions and forgets the jobs. */
  blocksIdleRelease(): boolean {
    return this.getBackgroundTasks().length > 0;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.lifecycleGeneration += 1;
    const active = this.activeRun;
    if (active && !active.run.isTerminal) {
      active.cancellationRequested = true;
      active.liveOutput = false;
      active.run.finish(active.nativeCompleted
        ? { reason: 'completed', type: 'turn_completed' }
        : { reason: 'session-disposed', type: 'cancelled' });
    }
    this.activeRun = null;
    this.backgroundTurn = null;
    this.state.clearListeners();
    this.state.setStatus('disposed');
    this.disposePromise = this.#disposeKernel().finally(() => this.persistence.dispose());
    return this.disposePromise;
  }

  async #startRun(
    active: OpencodeActiveRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    const { run } = active;
    const generation = ++this.lifecycleGeneration;
    let phase: 'connect' | 'open' | 'run' = 'connect';
    let resumeAttempt: string | null = null;
    // A new kernel's catalog, published once the selected model is resolved against it.
    let openedModels: readonly OpencodeNativeModel[] | undefined;
    try {
      await this.options.serverService.waitUntilAvailable(request.signal);
      if (!this.#isRunCurrent(active, generation)) return;
      assertOpencodeModelAvailable(this.host, request.configuration.model);
      if (this.kernelSlot.phase === 'disposing') {
        await this.kernelSlot.disposal;
        if (!this.#isRunCurrent(active, generation)) return;
      }
      const profile = resolveProfile(request);
      // Instructions are fixed per kernel: a changed prompt reopens the native session on a new one at this turn.
      const systemPrompt = request.configuration.systemInstructions.instructions;
      const kernelConfigurationKey = JSON.stringify([profile, systemPrompt]);
      const current = this.kernelSlot.phase === 'open' ? this.kernelSlot : null;
      let kernel = current?.kernel ?? null;
      let native = current?.native ?? null;
      if (
        current
        && (this.kernelEpoch.retired || current.configurationKey !== kernelConfigurationKey)
      ) {
        // A new turn cannot reuse a retired generation or interrupt its descendants.
        if (this.kernelEpoch.retired) {
          await current.kernel.whenIdle();
          if (!this.#isRunCurrent(active, generation)) return;
        }
        await this.#disposeKernel();
        if (!this.#isRunCurrent(active, generation)) return;
        kernel = null;
        native = null;
      }
      if (!kernel || !native) {
        active.ownsNativeWork = true;
        const epoch = this.kernelEpoch = createKernelEpoch();
        const isCurrentKernel = (): boolean => epoch === this.kernelEpoch && !this.disposed;
        kernel = this.createKernel({
          onNativeWorkChanged: () => {
            if (isCurrentKernel()) this.#releaseRetiredKernel();
          },
          // Also a replaced kernel's: disposing it clears its list, which the session no longer reads.
          onBackgroundTasksChanged: () => {
            if (!this.disposed) this.state.emit({ type: 'background_tasks_changed' });
          },
          onSuperseded: () => {
            if (isCurrentKernel()) epoch.metadata.abort();
          },
          onRetired: () => {
            if (!isCurrentKernel()) return;
            epoch.retired = true;
            epoch.metadata.abort();
            this.#releaseRetiredKernel();
          },
          config: this.config,
          databasePath: this.databasePath ?? undefined,
          forkSource: getOpencodeState(this.seedProviderState).forkSource,
          getActiveTurnId: () => this.activeRun?.run.turnId ?? this.backgroundTurn?.id ?? null,
          openNativeInteraction: () => {
            if (!isCurrentKernel()) return;
            const key = randomUUID();
            const turn = this.#openBackgroundScope(key);
            return { turnId: turn.id, close: () => this.#closeBackgroundScope(key, 'completed') };
          },
          onNativeTaskStarted: (sessionId, originatingTurnId) => {
            if (!isCurrentKernel()) return;
            return this.#openBackgroundScope(sessionId, originatingTurnId).id;
          },
          onNativeTaskCompleted: (event, childEnded) => {
            if (!isCurrentKernel()) return;
            this.state.emit(event);
            if (childEnded) this.#closeBackgroundScope(event.subagentId, event.status === 'completed' ? 'completed' : 'provider-ended');
          },
          onNativeSubagentProgress: (progress) => {
            if (!isCurrentKernel()) return;
            this.state.emit({ type: 'subagent_progress', progress });
          },
          onNativeTurn: (status, error, requested) => {
            if (!isCurrentKernel()) return;
            if (status === 'started' && !requested) {
              this.state.setStatus('executing');
              this.#emitSessionSnapshot();
              this.backgroundTurn = { id: randomUUID(), sequence: 0 };
              this.#emitBackground({ type: 'background_turn_started', providerSessionId: this.nativeSessionId ?? undefined });
            } else if (status === 'completed' && !requested && this.backgroundTurn) {
              if (error) this.#emitBackground({ type: 'notice', level: 'warning', message: error });
              this.#emitBackground({ type: 'background_turn_completed', reason: 'completed', providerSessionId: this.nativeSessionId ?? undefined });
              this.backgroundTurn = null;
              this.state.settleActivity(this.backgroundScopes.size > 0);
              this.#emitSessionSnapshot();
              this.#releaseRetiredKernel();
            }
          },
          onNativeOutput: (event, childSessionId) => {
            if (!isCurrentKernel()) return;
            const current = this.activeRun;
            const child = childSessionId ? this.backgroundScopes.get(childSessionId) : undefined;
            if (child && (current?.run.turnId !== child.originatingTurnId || !current || !isAcceptingLiveOutput(current))) {
              this.#emitBackground(event, child);
            } else if (this.backgroundTurn) {
              this.#emitBackground(event);
            } else if (current && isAcceptingLiveOutput(current)) {
              this.#acceptRun(current);
              current.run.emit(event);
            }
          },
          onClosed: (error) => {
            this.#handleKernelClosed(epoch, error);
          },
          host: this.host,
          sessionInstanceId: this.sessionInstanceId,
        });
        this.kernelSlot = { phase: 'connecting', kernel };
        resumeAttempt = this.nativeSessionId;
        await kernel.connect({
          profile,
          systemPrompt,
          ...(resumeAttempt ? { resumeSessionId: resumeAttempt } : {}),
        });
        if (!this.#isRunCurrent(active, generation)) return;
        phase = 'open';
        native = await kernel.openSession(resumeAttempt ?? undefined);
        this.#captureNativeSessionOwnership(native, active);
        if (!this.#isRunCurrent(active, generation)) return;
        phase = 'run';
        if (this.kernelSlot.phase === 'connecting' && this.kernelSlot.kernel === kernel) {
          this.kernelSlot = { phase: 'open', kernel, configurationKey: kernelConfigurationKey, native };
        }
        openedModels = native.models;
      } else {
        // Configuring a reused kernel is native work: cancellation must stop it.
        active.ownsNativeWork = true;
        this.state.setStatus('executing');
        phase = 'run';
      }
      assertOpencodeModelAvailable(this.host, request.configuration.model);
      await this.#applyConfiguration(kernel, native, request, openedModels);
      if (!this.#isRunCurrent(active, generation)) return;

      assertOpencodeModelAvailable(this.host, request.configuration.model);
      const text = getInputText(request);
      const compact = parseCompactCommand(text);
      if (compact && !this.nativeConversationContextEstablished && request.conversationHistory?.length) {
        throw new Error('Send a normal message to restore the native conversation before using /compact.');
      }
      active.liveOutput = true;
      const prompt = compact
        ? { text: text.trim(), files: [], userText: null }
        : buildPrompt(request, !this.nativeConversationContextEstablished);
      const startedAt = Date.now();
      const response = await kernel.prompt(native.sessionId, prompt, {
        toolPolicy: request.toolPolicy, signal: request.signal, autoApprove: request.configuration.permissionMode === 'yolo',
      });
      this.#markNativeConversationContextEstablished(active);
      if (!this.#isRunCurrent(active, generation)) return;
      active.nativeCompleted = response.stopReason !== 'cancelled';
      this.#acceptRun(active, response.userMessageId);
      // Native completion is already authoritative: cancellation cannot rewrite the turn
      // while optional statistics load, and a failed read never fails it.
      const turnStats = active.nativeCompleted
        ? await kernel.readTurnStats(native.sessionId, { userMessageId: response.userMessageId, startedAt }).catch(() => undefined)
        : undefined;
      if (!this.#isRunCurrent(active, generation)) return;
      this.state.settleActivity(Boolean(this.backgroundTurn) || this.backgroundScopes.size > 0);
      this.#emitRunSnapshot(active);
      run.finish(response.stopReason === 'cancelled'
        ? { reason: 'provider-cancelled', type: 'cancelled' }
        : { reason: 'completed', type: 'turn_completed', ...(turnStats ? { turnStats } : {}) });
      this.activeRun = null;
      this.#releaseRetiredKernel();
    } catch (error) {
      if (!this.#isRunCurrent(active, generation)) return;
      // Connection refuses a resume whose database is inaccessible; opening reports a missing session.
      const missing = phase !== 'run'
        && resumeAttempt !== null
        && error instanceof OpencodeSessionMissingError
        && error.sessionId === resumeAttempt;
      this.#invalidate(
        missing ? 'provider-session-missing' : 'provider-error',
        true,
        error,
      );
      this.#emitRunSnapshot(active);
      run.finish({
        category: error instanceof ProviderModelUnavailableError ? 'configuration' : missing ? 'provider-session-missing' : 'provider',
        message: errorMessage(error),
        recoverable: true,
        type: 'execution_error',
      });
      this.activeRun = null;
      await this.#disposeKernel();
    }
  }

  #openBackgroundScope(key: string, originatingTurnId?: string): { id: string; sequence: number } {
    const turn = { id: randomUUID(), sequence: 0, originatingTurnId };
    this.backgroundScopes.set(key, turn);
    this.state.setStatus('executing');
    this.#emitSessionSnapshot();
    this.#emitBackground({ type: 'background_turn_started', providerSessionId: this.nativeSessionId ?? undefined }, turn);
    return turn;
  }

  #closeBackgroundScope(key: string, reason: 'completed' | 'provider-ended'): void {
    const turn = this.backgroundScopes.get(key);
    if (!turn) return;
    this.#emitBackground({ type: 'background_turn_completed', reason }, turn);
    this.backgroundScopes.delete(key);
    if (!this.activeRun && !this.backgroundTurn && this.backgroundScopes.size === 0) {
      this.state.setStatus('idle');
      this.#emitSessionSnapshot();
      this.#releaseRetiredKernel();
    }
  }

  #releaseRetiredKernel(): void {
    if (this.kernelEpoch.retired && !this.activeRun && !this.backgroundTurn && this.backgroundScopes.size === 0 && !this.#currentKernel()?.hasNativeWork) {
      void this.#disposeKernel();
    }
  }

  #emitBackground(event: Omit<ProviderBackgroundTurnStartedEvent, 'scope'>
    | Omit<ProviderBackgroundTurnCompletedEvent, 'scope'>
    | OpencodeNativeOutput, turn = this.backgroundTurn): void {
    if (!turn) return;
    const scoped: ProviderSessionEvent = { ...event, scope: {
      kind: 'background', sessionInstanceId: this.sessionInstanceId,
      turnId: turn.id, sequence: ++turn.sequence,
    } };
    this.state.notify(scoped);
  }

  async #applyConfiguration(
    kernel: OpencodeSessionKernel,
    native: OpencodeNativeSessionInfo,
    request: ProviderExecutionRequest,
    openedModels: readonly OpencodeNativeModel[] | undefined,
  ): Promise<void> {
    const selectedModel = this.#resolveSelectedRawModelId(
      request.configuration.model,
    );
    // `default` selects no native variant, which every selected model accepts.
    const reasoning = request.configuration.reasoning;
    const variant = reasoning && reasoning !== OPENCODE_DEFAULT_THINKING_LEVEL ? reasoning : undefined;
    const { model, models = openedModels } = selectedModel ? await kernel.findModel(selectedModel) : {};
    // A reused kernel's unchanged snapshot can be older than the catalog published since.
    await projectOpencodeMetadata(this.host, {
      ...(models ? { models } : {}),
      ...(selectedModel ? { selectedRawModelId: selectedModel, thinkingLevels: listOpencodeThinkingLevels(model) } : {}),
    }, this.kernelEpoch.metadata.signal);
    if (selectedModel && !model) throw new ProviderModelUnavailableError('OpenCode');
    if (reasoning && (!selectedModel || (variant && !model?.variants.includes(variant)))) {
      throw new Error(`OpenCode model "${selectedModel}" does not support thinking level "${reasoning}".`);
    }
    if (selectedModel) await kernel.setModel(native.sessionId, selectedModel, variant);

    const profile = resolveProfile(request);
    // Resumed sessions may still name an agent clone from an earlier lease.
    await kernel.setAgent(
      native.sessionId,
      profile === 'managed' ? OPENCODE_BUILD_AGENT_ID : AUX_AGENT_IDS[profile],
    );
  }

  #resolveSelectedRawModelId(explicit?: string): string | null {
    const selection = explicit ?? this.host.selection.model ?? '';
    return decodeOpencodeModelId(selection) ?? (selection || null);
  }

  #interruptKernel(): void {
    if (this.nativeSessionId) {
      try {
        this.#currentKernel()?.cancel(this.nativeSessionId);
      } catch {
        // Disposal below remains authoritative when native cancellation fails.
      }
    }
  }

  #cancelRun(active: OpencodeActiveRun): void {
    if (!this.#isRunCurrent(active, this.lifecycleGeneration) || active.nativeCompleted) return;
    active.cancellationRequested = true;
    active.liveOutput = false;
    const generation = ++this.lifecycleGeneration;
    if (!active.ownsNativeWork) {
      // The kernel may still serve an earlier turn's descendants; only stop waiting.
      this.state.settleActivity(Boolean(this.backgroundTurn) || this.backgroundScopes.size > 0);
      this.#emitRunSnapshot(active);
      active.run.finish({ reason: 'cancelled', type: 'cancelled' });
      this.activeRun = null;
      this.#releaseRetiredKernel();
      return;
    }
    // A prompt OpenCode admitted but had not started keeps its id natively, so a rewind can still find it.
    const admittedPromptId = this.#currentKernel()?.unannouncedPromptId;
    this.#interruptKernel();
    this.#invalidate('cancelled', true, new Error('Cancelled'));
    this.#emitRunSnapshot(active);
    void this.#disposeKernel().finally(() => {
      if (this.disposed || generation !== this.lifecycleGeneration) return;
      if (admittedPromptId) {
        this.#acceptRun(active);
        active.run.emit({ type: 'user_message_started', nativeUserMessageId: admittedPromptId });
      }
      active.run.finish({
        reason: 'cancelled',
        type: 'cancelled',
      });
      this.activeRun = null;
    });
  }

  #handleKernelClosed(
    epoch: KernelEpoch,
    error: Error,
  ): void {
    if (epoch !== this.kernelEpoch) return;
    const active = this.activeRun;
    if (!active || active.run.isTerminal || this.disposed) {
      if (!this.disposed) {
        this.#invalidate('process-exited', true, error);
        this.#emitSessionSnapshot();
        this.#emitSessionError(error);
      }
      void this.#disposeKernel();
      return;
    }
    this.lifecycleGeneration += 1;
    this.#invalidate('process-exited', true, error);
    this.#emitRunSnapshot(active);
    // Native success stands; only the optional statistics read dies with the runtime.
    active.run.finish(active.nativeCompleted
      ? { reason: 'completed', type: 'turn_completed' }
      : {
          category: 'process-exited',
          message: errorMessage(error),
          recoverable: true,
          type: 'execution_error',
        });
    this.activeRun = null;
    void this.#disposeKernel();
  }

  #captureNativeSessionOwnership(
    native: OpencodeNativeSessionInfo,
    active: OpencodeActiveRun,
  ): void {
    if (this.disposed) return;
    this.nativeSessionId = native.sessionId;
    this.databasePath = native.databasePath;
    // A fork's source is spent once its first send binds the forked session.
    if (this.state.hasProviderStateValue('forkSource')) this.state.deleteProviderStateValue('forkSource');
    this.#publishNativeOwnershipSnapshot(active);
  }

  /** Emits `turn_started` once, after the native turn first proves it accepted this run. */
  #acceptRun(active: OpencodeActiveRun, nativeUserMessageId?: string | null): void {
    if (active.accepted || active.run.isTerminal) return;
    active.accepted = true;
    this.#markNativeConversationContextEstablished(active);
    active.run.emit({
      accepted: true,
      ...(nativeUserMessageId ? { nativeUserMessageId } : {}),
      type: 'turn_started',
    });
  }

  #markNativeConversationContextEstablished(
    active: OpencodeActiveRun,
  ): void {
    if (this.disposed || this.nativeConversationContextEstablished) return;
    this.nativeConversationContextEstablished = true;
    this.#publishNativeOwnershipSnapshot(active);
  }

  #publishNativeOwnershipSnapshot(active: OpencodeActiveRun): void {
    const status = this.state.status;
    const isCurrentExecution = (
      this.activeRun === active
      && !active.run.isTerminal
      && !active.cancellationRequested
      && !this.disposed
      && status !== 'invalidated'
      && status !== 'disposed'
    );
    if (isCurrentExecution) {
      this.state.setStatus('executing');
      this.#emitRunSnapshot(active);
    } else {
      this.state.bumpRevision();
      this.#emitSessionSnapshot();
    }
  }

  #isRunCurrent(
    active: OpencodeActiveRun,
    generation: number,
  ): boolean {
    return (
      !this.disposed
      && this.activeRun === active
      && !active.run.isTerminal
      && generation === this.lifecycleGeneration
    );
  }

  async #disposeKernel(): Promise<void> {
    if (this.kernelSlot.phase === 'disposing') return this.kernelSlot.disposal;
    for (const turn of this.backgroundScopes.values()) {
      this.#emitBackground({ type: 'background_turn_completed', reason: 'provider-ended' }, turn);
    }
    this.backgroundScopes.clear();
    if (this.backgroundTurn) {
      this.#emitBackground({ type: 'background_turn_completed', reason: 'provider-ended' });
      this.backgroundTurn = null;
    }
    const kernel = this.#currentKernel();
    const releaseCleanup = this.kernelEpoch.retired && !this.disposed;
    this.kernelEpoch.metadata.abort();
    this.kernelEpoch = createKernelEpoch();
    this.kernelSlot = NO_KERNEL;
    if (!kernel) return;

    const pending = (async () => {
      try {
        await kernel.dispose();
      } catch {
        // Kernel disposal already owns best-effort cleanup for every resource.
      } finally {
        if (releaseCleanup) await this.persistence.releaseClient();
      }
    })();
    this.kernelSlot = { phase: 'disposing', disposal: pending };
    void pending.then(() => {
      if (this.kernelSlot.phase === 'disposing' && this.kernelSlot.disposal === pending) {
        this.kernelSlot = NO_KERNEL;
      }
    });
    await pending;
  }

  #currentKernel(): OpencodeSessionKernel | null {
    const slot = this.kernelSlot;
    return slot.phase === 'connecting' || slot.phase === 'open' ? slot.kernel : null;
  }

  #emitRunSnapshot(active: OpencodeActiveRun): void {
    active.run.emit({
      snapshot: this.state.getSnapshot(),
      type: 'session_state_changed',
    });
  }

  #emitSessionSnapshot(): void {
    this.state.emit({
      snapshot: this.state.getSnapshot(),
      type: 'session_state_changed',
    });
  }

  #emitSessionError(error: Error): void {
    this.state.emit({
      category: 'process-exited',
      message: error.message,
      recoverable: true,
      type: 'session_error',
    });
  }

  #invalidate(
    reason: Extract<
      ProviderSessionInvalidationReason,
      'cancelled' | 'process-exited' | 'provider-error' | 'provider-session-missing'
    >,
    recoverable: boolean,
    error: unknown,
  ): void {
    this.state.invalidate({
      message: errorMessage(error),
      reason,
      recoverable,
    });
  }
}

function isAcceptingLiveOutput(active: OpencodeActiveRun): boolean {
  return active.liveOutput && !active.run.isTerminal;
}

function resolveProfile(request: ProviderExecutionRequest): OpencodeExecutionProfile {
  if (request.toolPolicy.kind === 'passive') return 'passive';
  if (request.toolPolicy.kind === 'read-only') return 'readonly';
  return 'managed';
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input
    .filter((block): block is Extract<typeof block, { type: 'text' }> => (
      block.type === 'text'
    ))
    .map(({ text: value }) => value)
    .join('\n');
}

function buildPrompt(
  request: ProviderExecutionRequest,
  bootstrapHistory: boolean,
) {
  const images = request.input
    .filter((block): block is Extract<typeof block, { type: 'image' }> => (
      block.type === 'image'
    ))
    .map(({ image }) => image);
  return buildOpencodePrompt({
    context: request.context,
    images,
    text: getInputText(request),
  }, bootstrapHistory
    ? [...(request.conversationHistory ?? [])] as ChatMessage[]
    : []);
}
