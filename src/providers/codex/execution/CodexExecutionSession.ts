import { randomUUID } from 'crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import {
  type ChatRewindMode,
  type ChatRewindResult,
  type ProviderBackgroundTask,
  type ProviderExecutionErrorCategory,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  RequestedRunChannel,
  type RewindableExecutionSession,
  SessionSnapshotState,
  type SteerableExecutionSession,
} from '@/core/execution';
import { ProviderModelUnavailableError } from '@/core/providers/models/ProviderModelUnavailableError';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { StreamChunk } from '@/core/types';
import { createTurnStats, isTokenCount } from '@/core/types';
import { t } from '@/i18n/i18n';
import { resolveCodexReasoningSummary } from '@/providers/codex/config';
import {
  deriveCodexSessionsRootFromSessionPath,
  findCodexSessionFileAsync,
} from '@/providers/codex/history/CodexHistoryStore';
import { codexHistoryCheck } from '@/providers/codex/history/codexRolloutRevision';
import type { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import type {
  ConfigReadParams,
  ConfigReadResult,
  GuardianReviewCompleted,
  ItemCompletedNotification,
  ServerRequestResolvedNotification,
  ThreadCompactStartResult,
  ThreadReadResult,
  TurnCompletedNotification,
  TurnStartedNotification,
  TurnStartResult,
  TurnSteerResult,
} from '@/providers/codex/runtime/codexAppServerTypes';
import { assertCodexModelAvailable } from '@/providers/codex/runtime/CodexModelAvailability';
import { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';
import { CodexRPCResponseError } from '@/providers/codex/runtime/CodexRPCTransport';
import { CODEX_MCP_STARTUP_METHOD, CodexSessionToolServer } from '@/providers/codex/runtime/CodexSessionToolServer';
import { describeAutoReview, describeReviewAction, isReportedReview, reviewActionSummary } from '@/providers/codex/runtime/notifications/codexAutoReview';
import {
  clearCodexResumeState,
  type CodexPendingForkTarget,
  type CodexProviderState,
  getCodexState,
} from '@/providers/codex/types';
import { AsyncDisposal } from '@/utils/AsyncDisposal';
import { trimmedStringOrNull } from '@/utils/plainData';

import type { CodexActiveRun } from './CodexActiveRun';
import { CodexBackgroundTasks } from './CodexBackgroundTasks';
import { CodexCompletionRecovery } from './CodexCompletionRecovery';
import { adaptCodexStreamChunk } from './CodexExecutionEventNormalizer';
import { CodexExecutionServerRequestRouter } from './CodexExecutionServerRequestRouter';
import { CodexInputBundles } from './CodexInputBundles';
import { CodexSessionConnection } from './CodexSessionConnection';
import { CodexSubagentTracker } from './CodexSubagentTracker';
import { CodexThreadBinder } from './CodexThreadBinder';
import { CodexTurnBinding, extractNotificationScope } from './CodexTurnBinding';
import {
  buildCodexTurnPrompt,
  resolveCodexBaseInstructions,
  resolveCodexServiceTier,
  resolveCodexTurnModel,
  resolveCodexTurnPolicy,
  resolveCodexTurnReasoningEffort,
  resolveCodexTurnSandboxPolicy,
  resolveCodexTurnSettings,
} from './codexTurnConfig';
import { submitCodexReviewOverride } from './submitCodexReviewOverride';

const CODEX_CONSUMED_FORK_STATE_KEYS = [
  'forkSource',
  'forkSourceSessionFilePath',
  'forkSourceTranscriptRootPath',
  'pendingForkTarget',
] as const;
const JSON_RPC_PRE_HANDOFF_REJECTION_CODES = new Set([
  -32600,
  -32601,
  -32602,
]);

// Codex writes the rollout only once a new thread's first turn is accepted.
type ThreadBinding =
  | { phase: 'unbound'; threadId: null }
  | { phase: 'provisional' | 'published'; threadId: string };

// A transcript can outlive its binding when a missing thread is reset.
type Transcript =
  | { phase: 'unknown' | 'searched' }
  | { phase: 'located'; path: string };

export class CodexExecutionSession
  implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  readonly providerId = 'codex' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly state: SessionSnapshotState;
  private readonly serverRequestRouter: CodexExecutionServerRequestRouter;
  private readonly connection: CodexSessionConnection;
  private readonly inputBundles = new CodexInputBundles(
    hostPath => this.#mapRequiredHostPath(hostPath),
  );
  private readonly threads: CodexThreadBinder;
  private readonly completionRecovery: CodexCompletionRecovery;
  private readonly turn: CodexTurnBinding;
  private recentDenials: GuardianReviewCompleted[] = [];

  private activeRun: CodexActiveRun | null = null;
  private readonly disposal = new AsyncDisposal();
  private lifecycleGeneration = 0;

  private readonly subagents = new CodexSubagentTracker(
    subagent => {
      this.state.emit({ type: 'subagent_updated', subagent });
      this.#releaseRetiredConnection();
    },
    async threadId => {
      const transport = this.connection.transport;
      if (!transport) throw new Error('Codex transport is unavailable');
      return (await transport.request<ThreadReadResult>('thread/read', { threadId, includeTurns: true }, 5_000)).thread;
    },
    () => this.connection.targetWorkingDirectory(),
  );

  private readonly backgroundTasks = new CodexBackgroundTasks({
    transport: () => this.connection.transport,
    threads: () => this.connection.scope?.ownedThreads ?? [],
    describeAgent: threadId => this.subagents.describe(threadId),
    interruptThread: async (threadId) => {
      const scope = this.connection.scope;
      if (!scope) throw new Error('Codex is not running.');
      await scope.interruptChild(threadId);
    },
    changed: () => { this.state.emit({ type: 'background_tasks_changed' }); },
  });

  hasBackgroundWork(): boolean { return this.connection.hasBackgroundWork; }

  /** Releasing would unsubscribe the thread, and Codex then unloads it and kills its terminals. */
  blocksIdleRelease(): boolean { return this.backgroundTasks.hasLiveTerminal; }

  beginNativeHistoryCheck() { return codexHistoryCheck(this.threadId); }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] { return this.backgroundTasks.tasks; }

  stopBackgroundTask(taskId: string): Promise<void> { return this.backgroundTasks.stop(taskId); }

  private binding: ThreadBinding;
  private transcript: Transcript;
  private workspaceDependencyToolVersion: number | null;
  private sessionToolVersion: number | null;
  private readonly sessionToolServer: CodexSessionToolServer | null;

  private get threadId(): string | null { return this.binding.threadId; }
  private get sessionFilePath(): string | null {
    return this.transcript.phase === 'located' ? this.transcript.path : null;
  }

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly runtime: CodexAppServerRuntime,
  ) {
    const codexState = (config.resumeSeed?.providerState ?? {}) as CodexProviderState;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      sessionInstanceId: this.sessionInstanceId,
      providerState: config.resumeSeed?.providerState,
      readProviderSessionId: () => this.#publishedThreadId(),
      projectProviderState: state => this.#projectProviderState(state),
    });
    this.connection = new CodexSessionConnection({
      workingDirectory: config.workingDirectory,
      observer: {
        notification: (method, params) => this.handleNotification(method, params),
        nativeActivity: (method, params) => this.backgroundTasks.observe(method, params),
        rootTurnStarted: threadId => this.#acceptStartedThread(threadId),
        serverRequest: (id, method, params) => this.serverRequestRouter.handleServerRequest(id, method, params),
        stop: () => this.dispose(),
        workChanged: () => {
          this.backgroundTasks.schedule();
          this.#releaseRetiredConnection();
        },
      },
      onExit: () => this.#handleConnectionExit(),
      onRetired: () => this.#releaseRetiredConnection(),
      onRelease: () => {
        this.serverRequestRouter.abortAll('session-disposed');
        this.subagents.clear();
        this.backgroundTasks.reset();
        this.recentDenials = [];
        this.threads.unload();
        this.serverRequestRouter.setDynamicToolRegistry(null);
      },
    }, config.sessionTools);
    const { sessionTools } = config;
    this.sessionToolServer = sessionTools
      ? new CodexSessionToolServer(host.sessionToolEndpoint, call => this.serverRequestRouter.callSessionTool(call, sessionTools))
      : null;
    this.threads = new CodexThreadBinder(
      {
        threadResumed: thread => this.subagents.seed(thread),
        threadStarted: (active, identity) => {
          this.workspaceDependencyToolVersion = identity.workspaceDependencyToolVersion;
          this.sessionToolVersion = identity.sessionToolVersion;
          this.binding = { phase: 'provisional', threadId: identity.threadId };
          this.transcript = identity.sessionFilePath ? { phase: 'located', path: identity.sessionFilePath } : { phase: 'unknown' };
          this.#retainUnboundTranscript();
          this.#publishNativeOwnershipSnapshot(active);
        },
        forkTargetAdopted: (active, target) => this.#adoptPendingForkTarget(active, target),
        forkConsumed: (active) => {
          for (const key of CODEX_CONSUMED_FORK_STATE_KEYS) {
            this.state.deleteProviderStateValue(key);
          }
          // Publishes the new provider state mid-run; the run keeps executing.
          this.state.bumpRevision();
          this.#emitSnapshot(active);
        },
      },
      this.connection,
      codexState.forkSource,
      normalizePendingForkTarget(codexState.pendingForkTarget),
      this.sessionToolServer,
    );
    const pendingForkTarget = this.threads.pendingForkTarget;
    const threadId = pendingForkTarget?.threadId
      ?? codexState.threadId
      ?? config.resumeSeed?.providerSessionId
      ?? null;
    this.binding = threadId ? { phase: 'published', threadId } : { phase: 'unbound', threadId: null };
    const path = pendingForkTarget?.sessionFilePath ?? codexState.sessionFilePath;
    this.transcript = path ? { phase: 'located', path } : { phase: 'unknown' };
    this.workspaceDependencyToolVersion =
      codexState.workspaceDependencyToolVersion ?? null;
    this.sessionToolVersion = codexState.sessionToolVersion ?? null;
    this.serverRequestRouter = new CodexExecutionServerRequestRouter(
      this.sessionInstanceId,
      config.interactionPort,
      (threadId, turnId) => this.turn.observe(threadId, turnId),
      () => {
        const active = this.activeRun;
        if (!active || !('turnId' in active.native) || active.run.isTerminal) return null;
        return {
          localTurnId: active.run.turnId,
          nativeThreadId: active.native.threadId,
          nativeTurnId: active.native.turnId,
          cancellation: active.cancellation,
          toolPolicy: active.toolPolicy,
        };
      },
      () => this.connection.supportsReviewGrants,
    );
    this.completionRecovery = new CodexCompletionRecovery({
      transport: () => this.connection.transport,
      replayNotification: (method, params) => this.connection.scope?.notification(method, params),
      fail: (active, message) => this.#finishError(active, 'provider', message, true),
    });
    this.turn = new CodexTurnBinding(
      {
        activeRun: () => this.activeRun,
        turnAccepted: active => this.#acceptTurn(active),
      },
      this.completionRecovery,
    );
  }

  async previewRewind(_userId: string, _assistantId: string | undefined, mode: ChatRewindMode = 'conversation') {
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    if (this.binding.phase !== 'published' || this.threads.pendingFork || !this.#resolveNativePersistence()) {
      return { canRewind: false, error: t('chat.rewind.targetMissing') };
    }
    if (this.disposal.started || this.activeRun || this.connection.hasBackgroundWork || this.blocksIdleRelease()) {
      return { canRewind: false, error: t('chat.rewind.busy') };
    }
    return { canRewind: true };
  }

  async rewind(userId: string, assistantId: string | undefined, mode: ChatRewindMode = 'conversation'): Promise<ChatRewindResult> {
    const preview = await this.previewRewind(userId, assistantId, mode);
    if (!preview.canRewind || !this.threadId) return preview;
    const threadId = this.threadId;
    const generation = this.lifecycleGeneration;
    await this.#ensureConnection(generation, new AbortController().signal);
    const isCurrent = () => this.#isLifecycleCurrent(generation) && this.threadId === threadId
      && !this.activeRun && !this.connection.scope?.hasWork && !this.blocksIdleRelease();
    if (!isCurrent()) return { canRewind: false, error: t('chat.rewind.busy') };
    const result = await this.threads.rewindTurn(threadId, userId, isCurrent);
    if ('error' in result) return { canRewind: false, error: result.error };
    this.transcript = { phase: 'located', path: result.path };
    this.recentDenials = [];
    this.subagents.clear();
    this.state.bumpRevision();
    return { canRewind: true, sessionStrategy: 'preserve-provider-session' };
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposal.started) {
      throw new Error('Codex execution session has been disposed.');
    }
    if (this.activeRun) {
      throw new Error('Codex execution session already has an active requested run.');
    }

    const active: CodexActiveRun = {
      run: new RequestedRunChannel({
        sessionInstanceId: this.sessionInstanceId,
        onCancel: () => {
          active.cancellation.abort();
          this.#cancelRun(active);
        },
      }),
      cancellation: new AbortController(),
      toolPolicy: request.toolPolicy,
      native: { phase: 'preparing' },
    };
    this.activeRun = active;
    active.run.attachAbortSignal(request.signal);
    if (!active.run.isCancellationRequested) {
      void this.#executeRun(active, request);
    }
    return active.run;
  }

  cancel(): void {
    if (this.activeRun) {
      this.activeRun.run.cancel();
      return;
    }
    this.serverRequestRouter.abortAll('cancelled');
    void this.connection.scope?.stop();
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    try { assertCodexModelAvailable(this.host, request.configuration.model); }
    catch (error) { if (error instanceof ProviderModelUnavailableError) return false; throw error; }
    const active = this.activeRun;
    const scope = this.connection.scope;
    if (
      this.disposal.started
      || !active
      || active.run.isTerminal
      || active.run.isCancellationRequested
      || !('turnId' in active.native)
      || !scope
      || request.signal.aborted
    ) {
      return false;
    }

    const { threadId: nativeThreadId, turnId: nativeTurnId } = active.native;
    const bundle = this.inputBundles.create(request);
    try {
      const result = await scope.steer<TurnSteerResult>({
        threadId: nativeThreadId,
        input: bundle.input,
        expectedTurnId: nativeTurnId,
      }, this.inputBundles.handOff(bundle));
      if (
        !result
        || typeof result !== 'object'
        || result.turnId !== nativeTurnId
      ) {
        throw new Error('Codex returned an ambiguous steer acknowledgement.');
      }
      return true;
    } catch (error) {
      if (
        error instanceof CodexRPCResponseError
        && JSON_RPC_PRE_HANDOFF_REJECTION_CODES.has(error.code)
      ) {
        return false;
      }
      throw error;
    }
  }

  dispose(): Promise<void> {
    return this.disposal.run(() => {
      this.lifecycleGeneration += 1;
      this.cancel();
      this.serverRequestRouter.abortAll('session-disposed');
      return this.#disposeInternal();
    });
  }

  async #disposeInternal(): Promise<void> {
    this.inputBundles.releaseAll();
    this.turn.release();
    this.sessionToolServer?.dispose();
    try {
      const [releaseResult] = await Promise.allSettled([
        this.#releaseConnectionAfterForkIdentity(),
        this.threads.settleForkSetup(),
      ]);
      if (releaseResult.status === 'rejected') {
        throw releaseResult.reason;
      }
    } finally {
      this.state.setStatus('disposed');
      this.#emitSessionState();
      this.state.clearListeners();
    }
  }

  async #executeRun(
    active: CodexActiveRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    const generation = this.lifecycleGeneration;
    try {
      assertCodexModelAvailable(this.host, request.configuration.model);
      let settings = resolveCodexTurnSettings(this.host);
      let model = resolveCodexTurnModel(request, settings);
      if (!model) {
        this.#finishError(
          active,
          'configuration',
          'No Codex model is selected. Enable a model in Claudian settings.',
          true,
        );
        return;
      }
      let effort = resolveCodexTurnReasoningEffort(request, settings, model);

      const compact = parseCompactCommand(request.input.filter(block => block.type === 'text').map(block => block.text).join('\n\n'));
      if (!this.#isRunCurrent(active, generation)) return;
      await this.#ensureConnection(generation, active.cancellation.signal);
      if (!this.#isRunCurrent(active, generation)) return;
      // Connection acquisition can wait out a settings transition.
      settings = resolveCodexTurnSettings(this.host);
      model = resolveCodexTurnModel(request, settings)!;
      effort = resolveCodexTurnReasoningEffort(request, settings, model);

      const policy = resolveCodexTurnPolicy(request, settings);
      const serviceTier = resolveCodexServiceTier(request, model, settings);
      const thread = await this.threads.ensureThread(
        active,
        {
          model,
          policy,
          serviceTier,
          baseInstructions: resolveCodexBaseInstructions(request),
          persistExtendedHistory: this.#resolveNativePersistence(),
          toolPolicy: request.toolPolicy,
        },
        {
          threadId: this.threadId,
          sessionFilePath: this.sessionFilePath,
          workspaceDependencyToolVersion: this.workspaceDependencyToolVersion,
          sessionToolVersion: this.sessionToolVersion,
        },
        () => this.#isRunCurrent(active, generation),
      );
      if (!this.#isRunCurrent(active, generation)) return;
      const threadIdentityChanged = this.threadId !== thread.threadId
        || (
          thread.sessionFilePath !== null
          && this.sessionFilePath !== thread.sessionFilePath
        );
      if (this.threadId !== thread.threadId) this.binding = { phase: 'published', threadId: thread.threadId };
      if (thread.sessionFilePath) this.transcript = { phase: 'located', path: thread.sessionFilePath };
      if (threadIdentityChanged || this.state.status !== 'executing') {
        this.state.setStatus('executing');
        this.#emitSnapshot(active);
      }
      await this.sessionToolServer?.waitForRelay(active.cancellation.signal);
      if (!this.#isRunCurrent(active, generation)) return;

      if (policy.approvalsReviewer === 'auto_review' && !this.threads.supportsApprovalReviewer) {
        throw new Error('Codex did not enable automatic approval review. Update Codex or choose Ask for approval.');
      }

      this.turn.begin(active, thread.threadId, new CodexNotificationRouter(
        chunk => this.handleStreamChunk(active, chunk),
        this.connection.targetWorkingDirectory(),
        false,
        (phase, event) => {
          if (phase === 'completed' && isReportedReview(event)) active.run.emit({ type: 'notice', message: this.#reviewMessage(event) });
        },
      ));

      assertCodexModelAvailable(this.host, request.configuration.model);
      if (compact && !compact.instructions) {
        if (!await this.#allowRequestedTurn(active, generation)) return;
        await this.connection.scope!.startTurn<ThreadCompactStartResult>(
          'thread/compact/start',
          { threadId: thread.threadId },
        );
        return;
      }
      if (compact) {
        this.#finishError(
          active,
          'configuration',
          '/compact does not accept arguments',
          true,
        );
        return;
      }

      const turnInput = buildCodexTurnPrompt(request);
      const bundle = this.inputBundles.create(request, turnInput);
      const collaborationMode = {
        mode: 'default' as const,
        settings: {
          model,
          reasoning_effort: effort,
          developer_instructions: null,
        },
      };

      const sandboxPolicy = await resolveCodexTurnSandboxPolicy(
        policy,
        this.threads.loadedThreadSandbox,
        () => this.connection.transport!.request<ConfigReadResult>('config/read', {
          cwd: this.connection.targetWorkingDirectory(),
        } satisfies ConfigReadParams),
      );
      if (!this.#isRunCurrent(active, generation)) return;
      // The override may take effect before, or without, its acknowledgement.
      const confirmSandbox = sandboxPolicy ? this.threads.beginSandboxOverride(policy.sandbox) : null;

      if (!await this.#allowRequestedTurn(active, generation)) return;
      const result = await this.connection.scope!.startTurn<TurnStartResult>('turn/start', {
        threadId: thread.threadId,
        clientUserMessageId: active.run.turnId,
        input: bundle.input,
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        model,
        serviceTier,
        effort,
        summary: resolveCodexReasoningSummary(settings.codex, model),
        personality: settings.codex.responseStyle,
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        collaborationMode,
      }, this.inputBundles.handOff(bundle));
      confirmSandbox?.();
      this.#acceptTurn(active);
      // A deferred cancellation still releases this native turn when it settles.
      if (active.run.isCancellationRequested && active.native.phase === 'submitted') {
        active.native = { phase: 'bound', threadId: thread.threadId, turnId: result.turn.id, responseTokens: new Map() };
      }
      if (!this.#isRunCurrent(active, generation)) return;
      this.turn.observe(thread.threadId, result.turn.id);
    } catch (error) {
      if (!this.#isRunCurrent(active, generation) || active.run.isCancellationRequested) {
        return;
      }
      this.#handleExecutionFailure(active, error);
    }
  }

  get #canApproveReview(): boolean {
    return this.config.supportsReviewDenialPicker === true && this.connection.supportsReviewGrants
      && (!this.activeRun || this.activeRun.toolPolicy.kind === 'provider-default');
  }

  #reviewMessage(event: GuardianReviewCompleted): string {
    const denied = this.#canApproveReview && event.review.status === 'denied';
    if (denied) this.#rememberDenial(event);
    return describeAutoReview(event, denied);
  }

  #rememberDenial(event: GuardianReviewCompleted): void {
    const others = this.recentDenials.filter(entry => entry.threadId !== event.threadId || entry.reviewId !== event.reviewId);
    this.recentDenials = [event, ...others].slice(0, 10);
  }

  getReviewDenials() {
    if (!this.#canApproveReview) return [];
    return this.recentDenials.filter(event => event.threadId === this.threadId).map(event => ({
      value: event.reviewId, label: describeReviewAction(event.action), description: event.review.rationale ?? undefined,
      action: reviewActionSummary(event.action),
      approve: async (): Promise<boolean> => {
        const transport = this.connection.transport;
        if (!transport || !this.#canApproveReview || event.threadId !== this.threadId || !this.recentDenials.includes(event)) return false;
        this.recentDenials = this.recentDenials.filter(entry => entry !== event);
        try {
          const idleRollout = !this.activeRun && this.connection.persistsIdleReviewGrants ? this.sessionFilePath : null;
          await submitCodexReviewOverride(transport, event, idleRollout);
        } catch (error) {
          // A missing acknowledgement can follow a successful native write.
          if (!(error instanceof CodexRPCResponseError)) throw new Error(t('chat.approval.review.retryUnconfirmed'), { cause: error });
          if (transport === this.connection.transport && event.threadId === this.threadId) this.#rememberDenial(event);
          throw error;
        }
        return true;
      },
    }));
  }

  async #ensureConnection(generation: number, signal: AbortSignal): Promise<void> {
    await this.connection.settleRelease();
    await this.connection.scope?.waitUntilReady();
    if (!this.#isLifecycleCurrent(generation)) {
      throw new Error('Codex execution session has been disposed.');
    }
    // Acquisition also waits out provider transitions and checks the launch fingerprint.
    const lease = await this.runtime.acquire({ signal });
    try {
      if (!this.#isLifecycleCurrent(generation) || this.connection.isAttachedTo(lease.connection)) {
        return;
      }
      if (this.connection.isDraining()) {
        throw new Error('Codex background work is still draining from the previous environment. Retry when it finishes.');
      }
      if (this.#resolveNativePersistence() === false && this.threadId) {
        throw new Error('This non-persistent Codex session cannot be restored after its process ends. Start a new side chat.');
      }
      await this.connection.release();
      if (!this.#isLifecycleCurrent(generation)) return;
      this.serverRequestRouter.setDynamicToolRegistry(await this.connection.attach(lease.connection));
    } finally {
      await lease.release();
    }
  }

  #releaseRetiredConnection(): void {
    if (!this.activeRun && this.connection.isReleasable()) {
      void this.connection.release().catch(() => undefined);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === 'item/completed') {
      const notification = params as ItemCompletedNotification;
      if (notification.item.type === 'subAgentActivity') {
        if (notification.threadId === this.threadId) this.subagents.activity(notification.item, notification.turnId);
        else this.subagents.childActivity(notification.threadId, notification.item, notification.turnId);
      }
    }
    if (this.disposal.started) return;
    if (method === CODEX_MCP_STARTUP_METHOD) {
      this.sessionToolServer?.observeStartup(params);
      return;
    }
    if (method === 'thread/closed') {
      const closed = params as { threadId: string };
      if (closed.threadId !== this.threadId) {
        this.subagents.threadClosed(closed.threadId);
        return;
      }
      const active = this.activeRun;
      this.lifecycleGeneration += 1;
      void this.connection.release().catch(() => undefined);
      if (active && !active.run.isTerminal) {
        this.#finishError(active, 'provider', 'Codex thread was closed.', true);
      }
      return;
    }
    // Guardian warnings carry a thread but no turn, including on child threads.
    if (method === 'guardianWarning' && (params as { threadId: string }).threadId !== this.threadId) return;
    if (method === 'serverRequest/resolved') {
      const resolved = params as ServerRequestResolvedNotification;
      this.serverRequestRouter.resolveNativeRequest(
        resolved.requestId,
        resolved.threadId,
      );
      return;
    }

    if (method === 'turn/started') {
      const started = params as TurnStartedNotification;
      if (this.subagents.turnStarted(started.threadId, started.turn.id)) return;
    }
    if (method === 'turn/completed') {
      const completed = params as TurnCompletedNotification;
      if (this.subagents.turnCompleted(completed.threadId, completed.turn)) return;
    }

    const childScope = extractNotificationScope(method, params);
    if (childScope && this.subagents.handleNotification(childScope.threadId, childScope.turnId, method, params)) return;

    this.turn.handleNotification(method, params);
  }

  /** The active run's native turn proves Codex wrote the thread's rollout. */
  #acceptTurn(active: CodexActiveRun): void {
    if (this.binding.phase !== 'provisional') return;
    this.binding.phase = 'published';
    this.#publishNativeOwnershipSnapshot(active);
  }

  /** A started turn proves Codex wrote the thread's rollout, even when its run already ended. */
  #acceptStartedThread(threadId: string): void {
    if (this.binding.phase !== 'provisional' || this.binding.threadId !== threadId) return;
    this.binding.phase = 'published';
    this.state.bumpRevision();
    this.#publishSnapshot();
  }

  #publishedThreadId(): string | null {
    return this.binding.phase === 'published' ? this.binding.threadId : null;
  }

  private handleStreamChunk(active: CodexActiveRun, chunk: StreamChunk): void {
    if (this.activeRun !== active || active.run.isTerminal) return;
    if (chunk.type === 'error') {
      this.#finishError(
        active,
        chunk.code === 'provider_session_missing'
          ? 'provider-session-missing'
          : 'provider',
        chunk.content,
        chunk.code === 'provider_session_missing',
      );
      return;
    }
    if (chunk.type === 'done') {
      const completion = active.native.phase === 'completed' ? active.native.completion : null;
      if (completion?.status === 'failed') {
        this.#finishError(
          active,
          'provider',
          completion.errorMessage ?? 'Codex turn failed.',
          true,
        );
      } else if (
        completion?.status === 'interrupted'
        || active.run.isCancellationRequested
      ) {
        this.#finishCancelled(active);
      } else {
        this.#finishCompleted(active);
      }
      return;
    }

    const event = adaptCodexStreamChunk(chunk);
    if (event) active.run.emit(event);
  }

  #adoptPendingForkTarget(
    active: CodexActiveRun,
    target: CodexPendingForkTarget,
  ): void {
    this.binding = { phase: 'published', threadId: target.threadId };
    this.transcript = target.sessionFilePath ? { phase: 'located', path: target.sessionFilePath } : { phase: 'unknown' };
    // Publishes the adopted target mid-run; the run keeps executing.
    this.state.bumpRevision();
    this.#emitSnapshot(active);
  }

  /** Stops this session's native work on the shared server; `finishCancelled` is false for failures. */
  #cancelRun(active: CodexActiveRun, finishCancelled = true): void {
    if (this.activeRun !== active || active.run.isTerminal) return;
    this.completionRecovery.cancel();
    this.lifecycleGeneration += 1;
    this.serverRequestRouter.abortAll('cancelled');
    const stopping = this.connection.scope?.stop() ?? Promise.resolve();
    if (finishCancelled && this.threads.hasForkSetup) {
      void Promise.allSettled([stopping, this.threads.settleForkSetup()])
        .then(() => this.#finishCancelled(active));
    } else if (finishCancelled) {
      this.#finishCancelled(active);
    }
  }

  async #allowRequestedTurn(active: CodexActiveRun, generation: number): Promise<boolean> {
    await this.connection.scope!.beforeTurn();
    if (!this.#isRunCurrent(active, generation)) return false;
    if (active.native.phase === 'ready') active.native.phase = 'submitted';
    return true;
  }

  #finishCompleted(active: CodexActiveRun): void {
    if (this.activeRun !== active || active.run.isTerminal) return;
    this.#finishRunState(active);
    const native = active.native;
    const nativeCheckpointId = native.phase === 'completed' ? native.turnId : undefined;
    const counts = 'responseTokens' in native ? [...native.responseTokens.values()] : [];
    const turnStats = createTurnStats(
      counts.length > 0 && counts.every(isTokenCount) ? counts.reduce((sum, count) => sum + count, 0) : undefined,
      native.phase === 'completed' ? native.completion.durationMs : undefined,
    );
    active.run.finish({
      type: 'turn_completed',
      ...(turnStats ? { turnStats } : {}),
      reason: 'completed',
      // Codex forks resume at turn IDs, not streaming agent-message item IDs.
      ...(nativeCheckpointId ? { nativeAssistantId: nativeCheckpointId, nativeCheckpointId } : {}),
    });
    this.#releaseRun(active);
  }

  #finishCancelled(active: CodexActiveRun): void {
    if (this.activeRun !== active || active.run.isTerminal) return;
    // A deferred cancellation may settle after the process exited; its invalidation stands.
    this.#finishRunState(active);
    active.run.finish({
      type: 'cancelled',
      reason: 'cancelled',
    });
    this.#releaseRun(active);
  }

  #finishError(
    active: CodexActiveRun,
    category: ProviderExecutionErrorCategory,
    message: string,
    recoverable: boolean,
  ): void {
    if (this.activeRun !== active || active.run.isTerminal) return;
    const invalidationReason: ProviderSessionInvalidation['reason'] | null =
      category === 'provider-session-missing'
        ? 'provider-session-missing'
        : category === 'process-exited'
          ? 'process-exited'
          : category === 'transport'
            ? 'transport-closed'
            : null;
    if (invalidationReason) {
      this.state.invalidate({ reason: invalidationReason, recoverable, message });
    } else {
      this.state.setStatus('idle');
    }
    this.#emitSnapshot(active);
    active.run.finish({
      type: 'execution_error',
      category,
      message,
      recoverable,
    });
    this.#releaseRun(active);
  }

  #finishRunState(active: CodexActiveRun): void {
    this.state.settleActivity(false);
    this.#emitSnapshot(active);
  }

  #releaseRun(active: CodexActiveRun): void {
    if ('turnId' in active.native) {
      this.connection.scope?.releaseTurn(active.native.threadId, active.native.turnId);
    }
    active.cancellation.abort();
    this.completionRecovery.cancel();
    this.turn.release();
    this.serverRequestRouter.abortAll(
      active.run.isCancellationRequested ? 'cancelled' : 'resolved',
    );
    this.inputBundles.releaseAll();
    if (this.activeRun === active) {
      this.activeRun = null;
    }
    this.#discoverSessionFile();
    this.#releaseRetiredConnection();
  }

  #handleExecutionFailure(
    active: CodexActiveRun,
    error: unknown,
  ): void {
    const message = error instanceof Error
      ? error.message
      : 'Unknown Codex error';
    if (isMissingThreadError(message)) {
      this.#finishError(
        active,
        'provider-session-missing',
        message,
        true,
      );
      return;
    }
    const category = error instanceof ProviderModelUnavailableError ? 'configuration' : isTransportError(message) ? 'transport' : 'provider';
    // A missing start acknowledgement does not establish that native work stopped.
    // Keep the execution error visible while joining the same targeted cleanup as cancellation.
    if (category === 'transport' && (active.native.phase === 'submitted' || 'turnId' in active.native)) {
      this.#cancelRun(active, false);
    }
    this.#finishError(active, category, message, category === 'transport');
  }

  #handleConnectionExit(): void {
    if (this.disposal.started) return;
    this.lifecycleGeneration += 1;
    const active = this.activeRun;
    // The dead transport cannot deliver an unresolved fork identity.
    const release = this.connection.release();
    const message = 'Codex app-server process exited unexpectedly.';
    if (active && !active.run.isTerminal && !active.run.isCancellationRequested) {
      if (this.threads.hasForkSetup) {
        void Promise.allSettled([
          release,
          this.threads.settleForkSetup(),
        ]).then(() => {
          this.#finishError(active, 'process-exited', message, true);
        });
      } else {
        this.#finishError(active, 'process-exited', message, true);
      }
    } else {
      this.state.invalidate({ reason: 'process-exited', recoverable: true, message });
      this.#emitSessionState();
    }
    void release.catch(() => undefined);
  }

  async #releaseConnectionAfterForkIdentity(): Promise<void> {
    await this.threads.settleForkIdentity();
    await this.connection.release();
  }

  #emitSnapshot(active: CodexActiveRun): void {
    active.run.emit({
      type: 'session_state_changed',
      snapshot: this.state.getSnapshot(),
    });
  }

  #emitSessionState(): void {
    this.state.emit({ type: 'session_state_changed', snapshot: this.state.getSnapshot() });
  }

  /** Publishes on the active run's stream while it is open, otherwise on the session channel. */
  #publishSnapshot(): void {
    const active = this.activeRun;
    if (active && !active.run.isTerminal) {
      this.#emitSnapshot(active);
    } else {
      this.#emitSessionState();
    }
  }

  #publishNativeOwnershipSnapshot(active: CodexActiveRun): void {
    const isCurrentExecution = (
      this.activeRun === active
      && !active.run.isTerminal
      && !active.run.isCancellationRequested
      && this.state.status !== 'invalidated'
    );
    if (isCurrentExecution) {
      this.state.setStatus('executing');
    } else {
      this.state.bumpRevision();
    }
    if (this.activeRun === active && !active.run.isTerminal) {
      this.#emitSnapshot(active);
    } else {
      this.#emitSessionState();
    }
  }

  /**
   * A fresh thread replaces the stored transcript locator. One left without a thread binding
   * (e.g. by an older missing-thread reset) still holds the earlier turns, so keep it as history.
   */
  #retainUnboundTranscript(): void {
    const stored = getCodexState(this.state.providerState);
    if (!stored.sessionFilePath || stored.threadId || stored.forkSource) return;
    const draft = { sessionId: null, providerState: { ...this.state.providerState } };
    if (!clearCodexResumeState(draft)) return;
    this.state.setProviderStateValue('previousSegments', draft.providerState.previousSegments);
    // Recorded deletes override projection, so drop only stale values the new thread does not replace.
    const replaced = {
      sessionFilePath: this.sessionFilePath,
      sessionToolVersion: this.sessionToolVersion,
      workspaceDependencyToolVersion: this.workspaceDependencyToolVersion,
    };
    for (const [key, value] of Object.entries(replaced)) {
      if (value === null && this.state.hasProviderStateValue(key)) this.state.deleteProviderStateValue(key);
    }
  }

  /** Overlays the session's native identity onto the stored resume state. */
  #projectProviderState(state: Record<string, unknown>): Record<string, unknown> {
    const pendingForkTarget = this.threads.pendingForkTarget;
    const transcriptRootPath = this.#resolveTranscriptRootHost();
    if (this.binding.phase === 'provisional') {
      return { ...state, ...(transcriptRootPath ? { transcriptRootPath } : {}) };
    }
    return {
      ...state,
      ...(this.threadId ? { threadId: this.threadId } : {}),
      ...(this.sessionFilePath
        ? { sessionFilePath: this.sessionFilePath }
        : {}),
      ...(transcriptRootPath ? { transcriptRootPath } : {}),
      ...(this.workspaceDependencyToolVersion !== null
        ? {
            workspaceDependencyToolVersion:
              this.workspaceDependencyToolVersion,
          }
        : {}),
      ...(this.sessionToolVersion !== null ? { sessionToolVersion: this.sessionToolVersion } : {}),
      ...(pendingForkTarget
        ? { pendingForkTarget: { ...pendingForkTarget } }
        : {}),
    } satisfies CodexProviderState & Record<string, unknown>;
  }

  #resolveNativePersistence(): boolean {
    if (this.config.nativePersistence === 'enabled') return true;
    if (this.config.nativePersistence === 'disabled-if-supported') return false;
    return this.config.lifecycle === 'persistent';
  }

  #mapRequiredHostPath(hostPath: string): string {
    const targetPath = this.connection.toTargetPath(hostPath);
    if (!targetPath) {
      throw new Error(
        `Codex cannot access path from the selected target: ${hostPath}`,
      );
    }
    return targetPath;
  }

  #resolveTranscriptRootHost(): string | null {
    return this.connection.sessionsDirHost
      ?? deriveCodexSessionsRootFromSessionPath(this.sessionFilePath);
  }

  #discoverSessionFile(): void {
    const threadId = this.threadId;
    if (
      this.transcript.phase !== 'unknown'
      || !threadId
      // Non-persistent threads are started and forked ephemeral; they never write a rollout.
      || this.#resolveNativePersistence() === false
    ) {
      return;
    }
    // One bounded background lookup per thread; a miss is not retried after later runs.
    this.transcript = { phase: 'searched' };
    void findCodexSessionFileAsync(
      threadId,
      this.#resolveTranscriptRootHost() ?? undefined,
    ).then(
      found => this.#adoptDiscoveredSessionFile(threadId, found),
      () => undefined,
    );
  }

  #adoptDiscoveredSessionFile(threadId: string, found: string | null): void {
    if (!found || this.disposal.started || this.threadId !== threadId || this.sessionFilePath) {
      return;
    }
    this.transcript = { phase: 'located', path: found };
    this.state.bumpRevision();
    this.#publishSnapshot();
  }

  #isLifecycleCurrent(generation: number): boolean {
    return !this.disposal.started && generation === this.lifecycleGeneration;
  }

  #isRunCurrent(
    active: CodexActiveRun,
    generation: number,
  ): boolean {
    return (
      this.#isLifecycleCurrent(generation)
      && this.activeRun === active
      && !active.run.isTerminal
      && !active.run.isCancellationRequested
    );
  }
}

function normalizePendingForkTarget(
  value: unknown,
): CodexPendingForkTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const threadId = trimmedStringOrNull(record.threadId);
  if (!threadId) return undefined;
  const sessionFilePath = trimmedStringOrNull(record.sessionFilePath);
  return {
    threadId,
    ...(sessionFilePath ? { sessionFilePath } : {}),
  };
}

function isMissingThreadError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('thread') && (
      normalized.includes('not found')
      || normalized.includes('does not exist')
      || normalized.includes('missing')
      // `thread/resume` of a thread absent from the current CODEX_HOME.
      || normalized.includes('no rollout found')
    )
  );
}

function isTransportError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('transport')
    || normalized.includes('request timeout')
    || normalized.includes('process exited')
  );
}
