import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import { SESSION_TOOL_ROUTE_HEADER, type SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { createWSLSessionToolRelay } from '@/core/session-tools/WSLSessionToolRelay';
import { isSessionTool } from '@/core/tools/toolNames';
import { t } from '@/i18n/i18n';
import {
  type ACPContentBlock,
  ACPInteractionController,
  type ACPLoadSessionResponse,
  type ACPMCPServer,
  ACPNativeOwnerSlot,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionConfigOption,
  type ACPSessionModelState,
  type ACPSessionNotification,
  type ACPUsage,
  allowACPPermission,
  buildACPUsageInfo,
  CANCELLED_ACP_PERMISSION_RESPONSE,
  isKnownACPSessionUpdate,
} from '@/providers/acp';
import { AsyncDisposal } from '@/utils/AsyncDisposal';

import {
  type ChatRewindMode,
  type ChatRewindPreview,
  type ChatRewindResult,
  type ProviderBackgroundTask,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderNativeHistoryCheck,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  type RewindableExecutionSession,
  SessionSnapshotState,
  type SteerableExecutionSession,
} from '../../../core/execution';
import { ProviderModelUnavailableError } from '../../../core/providers/models/ProviderModelUnavailableError';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { createTurnStats, type SlashCommand } from '../../../core/types';
import { decodeGrokConfig } from '../config';
import { isGrokAgentHostRevision, readGrokAgentHostWorkspace, resolveGrokAgentHostSessionDirectory } from '../history/GrokAgentHostStore';
import { type GrokHistoryEnvironment,resolveGrokHistoryEnvironment } from '../history/GrokHistoryEnvironment';
import {
  resolveGrokSessionCwd,
  resolveGrokSessionDirectory,
} from '../history/GrokHistoryPathResolver';
import {
  grokAgentFinishes,
  isHiddenGrokUserChunk,
  nameGrokReplyAfterPrompt,
  readGrokTaskReminder,
  readHiddenGrokPromptId,
  resolveGrokLiveMessageId,
  resolveGrokReplayPromptIndex,
} from '../history/GrokHistoryStore';
import { isGrokReplayComplete } from '../history/GrokReplayReader';
import { resolveGrokSessionHome } from '../history/GrokSessionStore';
import {
  decodeGrokModelId,
  findGrokModel,
  getGrokAvailableReasoningEfforts,
  type GrokDiscoveredModel,
  normalizeGrokDiscoveredModels,
} from '../models';
import { normalizeGrokCommands } from '../normalization/grokCommandNormalization';
import { getGrokHookNotice, isGrokPromptRefusal } from '../normalization/GrokHookNotice';
import { mapGrokNativePaths } from '../normalization/grokNativePaths';
import { getGrokStopHookFeedback } from '../normalization/grokStopHook';
import { createGrokToolStreamAdapter, normalizeGrokToolName, normalizeGrokToolUpdate } from '../normalization/grokToolNormalization';
import { parseGrokPromptUsage, parseGrokUsage } from '../normalization/grokUsage';
import { shouldAutoApproveGrokPermission } from '../permissionModes';
import { waitForGrokCancelDelivery } from '../runtime/GrokCancelDelivery';
import type { GrokCLIBuild, GrokCLIBuildDetector } from '../runtime/GrokCLIBuildDetector';
import { resolveGrokExecutionContext } from '../runtime/GrokExecutionContext';
import { assertGrokModelAvailable } from '../runtime/GrokModelAvailability';
import type { GrokModelCatalogCoordinator } from '../runtime/GrokModelCatalogCoordinator';
import { computeGrokRuntimeInputHash } from '../runtime/GrokRuntimeEnvironment';
import { GrokSessionNotificationMirrorDeduplicator } from '../runtime/GrokSessionNotificationMirrorDeduplicator';
import { parseGrokProviderState } from '../types';
import { GrokBackgroundWork } from './GrokBackgroundWork';
import { GrokExecutionInteractionRouter } from './GrokExecutionInteractionRouter';
import type {
  GrokExecutionNativeConnection,
  GrokExecutionNativeFactory,
} from './GrokExecutionNativeConnection';
import type { GrokSessionLeaseHolder, GrokSessionLeases } from './GrokSessionLeases';
import {
  normalizeGrokSessionModelMetadata,
  normalizeGrokSetModelMetadata,
} from './GrokSessionModelMetadata';
import { GrokWakeTurn } from './GrokWakeTurn';

interface GrokExecutionSessionOptions {
  readonly modelCatalogCoordinator?: Pick<GrokModelCatalogCoordinator, 'mergeLiveModels'>;
  readonly nativeFactory: GrokExecutionNativeFactory;
  readonly sessionLeases?: GrokSessionLeases;
  /** Which build the configured CLI is. */
  readonly cliBuild: Pick<GrokCLIBuildDetector, 'detect'>;
  readonly resolvePromptIndex: (
    sessionDirectory: string,
    providerSessionId: string,
    assistantMessageId: string,
  ) => Promise<number | null>;
}

/** The session a process has loaded, and what it was loaded with, which a reload must send again. */
interface GrokLoadedSession {
  readonly configurationKey: string | null;
  readonly id: string;
  readonly meta: Record<string, unknown>;
}

interface PendingInterjection {
  // The reply and the applied notification can arrive in either order. Both retire the entry.
  phase: 'pending' | 'acknowledged' | 'applied';
  readonly text: string;
}

/** Session state ACP reports during a prompt, which shows nothing of the prompt's acceptance. */
const SESSION_METADATA_UPDATES = new Set(['available_commands_update', 'config_option_update', 'current_mode_update']);

/** How long Stop waits for Grok to answer the cancelled prompt before ending its process. */
const CANCEL_SETTLE_MS = 2_000;

interface ApprovalPolicy {
  readonly permissionMode: ProviderExecutionRequest['configuration']['permissionMode'];
  readonly toolPolicy: ProviderExecutionRequest['toolPolicy'];
}

type GrokPrompt =
  | { phase: 'preparing' }
  | { phase: 'sent'; response: Promise<ACPPromptResponse> }
  | { phase: 'answered'; response: ACPPromptResponse };

interface ActiveExecution {
  readonly abortController: AbortController;
  /** Sent as the prompt's `_meta.promptId`; Grok tags the prompt's updates and `turn_completed` with it. */
  readonly promptId: string;
  prompt: GrokPrompt;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  readonly turn: ACPRequestedTurn;
  promptUsage: ACPUsage | null;
  readonly interjections: Map<string, PendingInterjection>;
  observedTurnCompletions: number;
  // A steer needs one completion after it applies. The total independently determines turn statistics.
  awaitingSteerCompletion: boolean;
  /** Calls this run streamed; Grok omits the prompt id on a call's first progress update. */
  readonly toolCallIds: Set<string>;
  /** A UserPromptSubmit hook refused the prompt: Grok never records it, so it takes no native id. */
  promptRefused?: boolean;
  /** Grok's `elapsed_ms` for the run's latest native turn. */
  turnElapsedMs?: unknown;
  /** The latest steer applied on Grok Build unified, which restores the reply after it under the steer's id. */
  latestSteerId?: string;
}

interface GrokNativeSession {
  readonly native: GrokExecutionNativeConnection;
  readonly sessionId: string;
}

interface GrokNativeOwner {
  readonly launch: TargetLaunchSpec;
  /** The build this process runs, checked as it started; null when its version could not be read. */
  readonly build: GrokCLIBuild | null;
  /** Work earlier turns left running in this process. */
  readonly backgroundWork: GrokBackgroundWork;
  /** The commands Grok last announced per session; they can precede the session's id. */
  readonly commandsBySession: Map<string, SlashCommand[]>;
  /** Prompts Claudian sent this process and turns it closed: their late output opens no turn. */
  readonly claimedPromptIds: Set<string>;
  /**
   * This process tagged a prompt's output with the id Claudian sent, so an id it did not send is
   * Grok's own turn. Until then (older Grok tags turns with ids of its own) such output belongs to the run.
   */
  echoesPromptIds: boolean;
  closeUnsubscribe: () => void;
  readonly historyContext: GrokHistoryEnvironment;
  state:
    | { phase: 'initializing' | 'ready' }
    | { phase: 'loaded'; session: GrokLoadedSession; lease: symbol }
    | { phase: 'stopping'; completion: Promise<void> };
  modeUnsubscribe: () => void;
  interjectionUnsubscribe: () => void;
  readonly modelContextKey: string;
  modelsUnsubscribe: () => void;
  readonly native: GrokExecutionNativeConnection;
  notificationUnsubscribe: () => void;
}

export class GrokExecutionSession
implements
ProviderExecutionSession,
SteerableExecutionSession,
RewindableExecutionSession,
GrokSessionLeaseHolder {
  readonly providerId = 'grok' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  /**
   * The turn Grok is running on its own. Independent of `active`: Grok queues a prompt sent during
   * this turn and starts it once this turn completes.
   */
  private wake: GrokWakeTurn | null = null;
  /** The approvals of the latest prompt sent, which Grok's own turns run under; null denies them. */
  private wakePolicy: ApprovalPolicy | null = null;
  private sessionToolRoute: Promise<SessionToolRoute> | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private readonly disposal = new AsyncDisposal();
  private forkCreationFlight: Promise<string> | null = null;
  /** Sessions this one created that Claudian does not keep, deleted once it is disposed; null keeps them all. */
  readonly #discardedSessionIds: Set<string> | null;
  private readonly nativeSlot = new ACPNativeOwnerSlot<GrokNativeOwner>((owner, wasCurrent) => {
    if (wasCurrent) {
      this.#endProcessWork(owner);
      owner.closeUnsubscribe();
      owner.notificationUnsubscribe();
      owner.modeUnsubscribe();
      owner.interjectionUnsubscribe();
      owner.modelsUnsubscribe();
    }
    if (owner.state.phase !== 'stopping') {
      owner.state = { phase: 'stopping', completion: Promise.resolve().then(() => owner.native.shutdown()) };
    }
    return owner.state.completion;
  });
  private quarantineGeneration = 0;
  private readonly interactionController: ACPInteractionController;
  private readonly interactionRouter: GrokExecutionInteractionRouter;
  private readonly mirrorDeduplicator = new GrokSessionNotificationMirrorDeduplicator();
  private providerSessionId: string | undefined;
  private readonly state: SessionSnapshotState;
  private permissions: { source: 'selection' | 'native-override'; selected: string }
    = { source: 'selection', selected: 'normal' };
  private readonly removeLeaseHolder: () => void;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: GrokExecutionSessionOptions,
  ) {
    this.providerSessionId = config.resumeSeed?.providerSessionId;
    this.#discardedSessionIds = config.nativePersistence === 'disabled-if-supported'
      || (config.nativePersistence === 'provider-default' && config.lifecycle === 'ephemeral')
      ? new Set() : null;
    const providerState = parseGrokProviderState(config.resumeSeed?.providerState);
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: { ...providerState },
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.interactionController = new ACPInteractionController({
      getTurnId: () => this.#interactionTurnId(),
      interactionPort: config.interactionPort,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.interactionRouter = new GrokExecutionInteractionRouter(
      config.interactionPort,
      this.sessionInstanceId,
      () => this.#interactionTurnId(),
      () => this.providerSessionId,
    );
    this.removeLeaseHolder = options.sessionLeases?.add(this) ?? (() => undefined);
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposal.started) throw new Error('Grok Build execution session is disposed.');
    if (this.active) throw new Error('Grok Build execution session is already executing.');
    const run = new RequestedRunChannel({
      onCancel: source => {
        void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled');
      },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveExecution = {
      abortController: new AbortController(),
      promptId: randomUUID(),
      prompt: { phase: 'preparing' },
      promptUsage: null,
      interjections: new Map(),
      observedTurnCompletions: 0,
      awaitingSteerCompletion: false,
      request,
      toolCallIds: new Set(),
      run,
      turn: new ACPRequestedTurn({
        run,
        toolStreamAdapter: createGrokToolStreamAdapter(),
      }),
    };
    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#performExecution(active);
    return run;
  }

  /** Cancels the active run, or else stops the turn Grok is running on its own. */
  cancel(): void {
    if (this.active) {
      this.active.run.cancel();
      return;
    }
    const sessionId = this.providerSessionId;
    if (!this.wake || !sessionId) return;
    this.nativeSlot.current?.native.cancel(sessionId);
    this.#closeWake('interrupted');
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    if (!owner || !sessionId) return undefined;
    return owner.commandsBySession.get(sessionId)?.map(command => ({ ...command }));
  }

  beginNativeHistoryCheck(): ProviderNativeHistoryCheck {
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    const loaded = owner?.build === 'unified' && owner.state.phase === 'loaded' ? owner.state : null;
    return {
      // Unified rejects a second writer until session/close. A reload in this very
      // process can follow a different client's turn, so the lease belongs to one load.
      exclusiveWriter: revision => {
        if (!owner || !loaded || owner.state !== loaded || !this.#isCurrentNativeOwner(owner)
          || !owner.native.isAlive?.() || loaded.session.id !== sessionId || this.providerSessionId !== sessionId) return undefined;
        return isGrokAgentHostRevision(revision, sessionId, owner.historyContext) ? loaded.lease : undefined;
      },
      classify: (previous, current, write) => {
        const finishes = grokAgentFinishes(previous, current);
        if (!finishes) return write ? 'unknown' : 'external';
        if (!owner || !this.#isCurrentNativeOwner(owner) || sessionId !== this.providerSessionId) return 'external';
        return finishes.every(item => item.sessionId === sessionId
          && owner.backgroundWork.ownsAgentAttempt(item.agentId, item.attemptId)) ? 'local' : 'external';
      },
      dispose() {},
    };
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    const owner = this.nativeSlot.current;
    return owner && owner.native.isAlive?.() !== false ? owner.backgroundWork.tasks : [];
  }

  async stopBackgroundTask(taskId: string): Promise<void> {
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    if (!owner || !sessionId) return;
    // Shells and monitors are Grok tasks; subagents are not.
    const kind = owner.backgroundWork.tasks.find(task => task.id === taskId)?.kind;
    if (kind === 'agent') await owner.native.cancelSubagent?.(sessionId, taskId);
    else if (kind) await owner.native.stopTask?.(sessionId, taskId);
  }

  /** Releasing the idle session ends Grok's process, and the work earlier turns left running in it. */
  blocksIdleRelease(): boolean {
    return this.wake !== null || this.getBackgroundTasks().length > 0;
  }

  /**
   * Grok leases a loaded session to one process. Closing it frees the lease at once, where an exiting process
   * frees it only a moment later, and keeps the process for the next send, which loads the session again.
   */
  async releaseIdleNativeSession(sessionId: string): Promise<boolean> {
    const owner = this.nativeSlot.current;
    if (
      owner?.state.phase !== 'loaded' || owner.state.session.id !== sessionId
      || !owner.native.closeSession || this.disposal.started || this.active
      || this.cancellationFlight || this.forkCreationFlight || this.blocksIdleRelease()
    ) return false;
    owner.state = { phase: 'ready' };
    await owner.native.closeSession(sessionId);
    // A closed session announces no commands; the next send loads it, and Grok announces them again.
    if (owner.commandsBySession.delete(sessionId)) this.state.emit({ type: 'commands_changed' });
    return true;
  }

  dispose(): Promise<void> {
    return this.disposal.run(async () => {
      this.removeLeaseHolder();
      this.quarantineGeneration += 1;
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        this.#closeWake('interrupted');
        await this.#joinForkCreation();
        await this.#deleteDiscardedSessions();
        await this.#shutdownNative();
      } finally {
        const route = await this.sessionToolRoute?.catch(() => null);
        route?.dispose();
        this.interactionController.dispose();
        this.interactionRouter.dismissAll('session-disposed');
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
      }
    });
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    try { assertGrokModelAvailable(this.host, request.configuration.model); }
    catch (error) { if (error instanceof ProviderModelUnavailableError) return false; throw error; }
    const active = this.active;
    const native = this.#readyNative();
    if (
      !active
      || this.#isCancellationRequested(active)
      || !native?.interject
      || !this.providerSessionId
      || request.signal.aborted
    ) return false;
    const blocks = buildPromptBlocks(request);
    const interjectionId = randomUUID();
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
    const pending: PendingInterjection = { phase: 'pending', text };
    active.interjections.set(interjectionId, pending);
    try {
      await native.interject({ content: blocks, interjectionId, sessionId: this.providerSessionId, text }, request.signal);
      if (pending.phase === 'applied') active.interjections.delete(interjectionId);
      else pending.phase = 'acknowledged';
      return true;
    } catch (error) {
      active.interjections.delete(interjectionId);
      throw error;
    } finally {
      this.#finishCompletedIfReady(active);
    }
  }

  async previewRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
  ): Promise<ChatRewindPreview> {
    return this.#performRewind(userMessageId, assistantMessageId, mode, false);
  }

  async rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
  ): Promise<ChatRewindResult> {
    const result = await this.#performRewind(userMessageId, assistantMessageId, mode, true);
    return {
      ...result,
      sessionStrategy: 'preserve-provider-session',
    };
  }

  async #performExecution(active: ActiveExecution): Promise<void> {
    let unsubscribeClose: (() => void) | undefined;
    try {
      assertGrokModelAvailable(this.host, active.request.configuration.model);
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;
      // Interjections are literal turn input; only requested prompts resolve native commands.
      const compact = parseCompactCommand(getInputText(active.request));
      const { native, sessionId } = await this.#ensureSession(
        await this.#ensureNative(active),
        active.request,
        active,
      );
      if (this.#isCancellationRequested(active)) return;
      await this.#applyConfiguration(native, sessionId, active.request, active);
      if (this.#isCancellationRequested(active)) return;
      assertGrokModelAvailable(this.host, active.request.configuration.model);
      active.turn.beginLiveOutput();
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = native.onClose?.(error => {
          reject(new Error('Grok Build transport closed', { cause: error }));
        });
      });
      this.#getNativeOwner(native).claimedPromptIds.add(active.promptId);
      // Grok's own turns between prompts run under the latest prompt's approvals.
      this.wakePolicy = allowsWakeTurns(active.request)
        ? { permissionMode: active.request.configuration.permissionMode, toolPolicy: active.request.toolPolicy }
        : null;
      const prompt = native.prompt({
        _meta: { promptId: active.promptId },
        prompt: compact
          ? [{ type: 'text', text: `/compact${compact.instructions ? ` ${compact.instructions}` : ''}` }]
          : buildPromptBlocks(active.request),
        sessionId,
      });
      active.prompt = { phase: 'sent', response: prompt };
      const response = await Promise.race([closed, prompt]);
      if (this.#isCancellationRequested(active)) return;
      this.#acceptPrompt(active);
      active.prompt = { phase: 'answered', response };
      active.promptUsage = parseGrokPromptUsage(response) ?? active.promptUsage;
      this.#finishCompletedIfReady(active);
      await Promise.race([closed, active.run.terminated]);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;
      const category = classifyError(error);
      this.#updateSnapshot('invalidated', {
        message: error instanceof Error ? error.message : String(error),
        reason: category === 'provider-session-missing'
          ? 'provider-session-missing'
          : category === 'transport'
            ? 'transport-closed'
            : 'provider-error',
        recoverable: true,
      });
      this.#emitCurrentSnapshot();
      active.abortController.abort();
      this.#endRun(active, {
        category,
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
        type: 'execution_error',
      });
    } finally {
      unsubscribeClose?.();
    }
  }

  async #ensureNative(
    active?: ActiveExecution,
  ): Promise<GrokExecutionNativeConnection> {
    const owner = await this.nativeSlot.ensure(
      current => this.#readyNative() === current.native && current.native.isAlive?.() !== false,
      () => this.#startNative(this.quarantineGeneration),
    );
    this.#throwIfCancellationRequested(active);
    return owner.native;
  }

  async #startNative(
    quarantineGeneration: number,
  ): Promise<GrokNativeOwner> {
    const previousOwner = this.nativeSlot.current;
    if (previousOwner) await this.nativeSlot.detach(previousOwner);
    const context = await resolveGrokExecutionContext(this.host, this.config.workingDirectory);
    const launch = buildTargetLaunchSpec({ ...context, args: ['agent', '--no-leader', 'stdio'] });
    const [historyContext, build] = await Promise.all([
      resolveGrokHistoryEnvironment({
        environment: context.env, environmentText: this.host.environmentText,
        hostPlatform: process.platform, vaultPath: this.config.workingDirectory,
      }, context.target),
      this.options.cliBuild.detect({ fresh: true }),
    ]);
    if (quarantineGeneration !== this.quarantineGeneration || this.disposal.started) {
      throw new Error('Grok Build native startup was cancelled.');
    }
    if (context.target.method === 'wsl' && !resolveGrokSessionHome(historyContext.environment, process.platform, context.target)) {
      throw new Error('Could not determine the Grok WSL session store. Check Linux HOME/GROK_HOME and shell startup.');
    }
    const native = this.options.nativeFactory.create({
      ...launch,
      cwd: launch.spawnCwd,
      requestPermission: (request, signal) => this.#decidePermission(request, signal),
      requestExtension: (method, params, signal) => this.interactionRouter.handle(
        method,
        params,
        signal ?? this.wake?.signal ?? this.active?.abortController.signal,
      ),
      version: this.host.clientVersion ?? '0.0.0',
    });
    const owner: GrokNativeOwner = {
      build, launch, historyContext,
      state: { phase: 'initializing' },
      modeUnsubscribe: () => {},
      interjectionUnsubscribe: () => {},
      modelContextKey: computeGrokRuntimeInputHash(
        decodeGrokConfig(this.host.config, this.host.selection),
        this.host.environmentText,
        launch.target,
      ),
      modelsUnsubscribe: () => {},
      backgroundWork: new GrokBackgroundWork({
        onChange: () => {
          if (this.#isCurrentNativeOwner(owner)) this.state.emit({ type: 'background_tasks_changed' });
        },
        onSubagentUpdated: subagent => {
          if (this.#isCurrentNativeOwner(owner)) this.state.emit({ type: 'subagent_updated', subagent });
        },
      }),
      claimedPromptIds: new Set(),
      commandsBySession: new Map(),
      echoesPromptIds: false,
      closeUnsubscribe: () => {},
      native,
      notificationUnsubscribe: () => {},
    };
    this.nativeSlot.install(owner);
    try {
      this.mirrorDeduplicator.reset();
      owner.notificationUnsubscribe = native.onNotification((notification, source) => {
        if (!this.#isCurrentNativeOwner(owner)) return;
        if (notification.update.sessionUpdate === 'available_commands_update') {
          owner.commandsBySession.set(notification.sessionId, normalizeGrokCommands(notification.update.availableCommands));
          if (notification.sessionId === this.providerSessionId) this.state.emit({ type: 'commands_changed' });
        }
        if (notification.sessionId !== this.providerSessionId && owner.backgroundWork.observeSubagentSession(
          notification.sessionId, mapGrokNativePaths(notification.update, owner.launch.pathMapper),
        )) return;
        // Grok reports this work whether or not a run is active.
        if (notification.sessionId === this.providerSessionId) owner.backgroundWork.observe(notification.update);
        this.handleNotification(notification, source);
      });
      owner.closeUnsubscribe = native.onClose?.(() => {
        if (this.#isCurrentNativeOwner(owner)) this.#endProcessWork(owner);
      }) ?? (() => {});
      owner.interjectionUnsubscribe = native.onInterjection?.(notification => {
        if (this.#isCurrentNativeOwner(owner)) this.#handleInterjection(notification);
      }) ?? (() => {});
      owner.modeUnsubscribe = native.onModeChanged?.(mode => {
        if (!this.#isCurrentNativeOwner(owner)) return;
        const permissionMode = this.#resolveNativeAlwaysApproveChange(mode === 'yolo');
        if (!permissionMode) return;
        this.#updateSnapshot(this.active ? 'executing' : 'idle');
        this.#emitPermissionMode(permissionMode);
      }) ?? (() => {});
      owner.modelsUnsubscribe = native.onModelsChanged?.(models => {
        if (!this.#isCurrentNativeOwner(owner)) return;
        void this.#publishModelUpdate(owner, models).catch(() => {
          // Catalog synchronization is best-effort and cannot disrupt the session.
        });
      }) ?? (() => {});
      await native.initialize();
      if (
        quarantineGeneration !== this.quarantineGeneration
        || this.disposal.started
        || !this.#isCurrentNativeOwner(owner)
      ) {
        throw new Error('Grok Build native startup was cancelled.');
      }
      owner.state = { phase: 'ready' };
      return owner;
    } catch (error) {
      try {
        await this.nativeSlot.detach(owner);
      } catch {
        // Startup cleanup cannot replace the error that initiated quarantine.
      }
      throw error;
    }
  }

  async #ensureSession(
    native: GrokExecutionNativeConnection,
    request: ProviderExecutionRequest | undefined,
    active?: ActiveExecution,
  ): Promise<GrokNativeSession> {
    const owner = this.#getNativeOwner(native);
    const sessionConfigurationKey = request
      ? this.#buildSessionConfigurationKey(request)
      : null;
    if (this.providerSessionId) {
      if (owner.state.phase === 'loaded' && owner.state.session.id === this.providerSessionId) {
        if (
          request
          && owner.state.session.configurationKey !== sessionConfigurationKey
        ) {
          await this.#shutdownNative();
          this.#throwIfCancellationRequested(active);
          const replacement = await this.#ensureNative(active);
          return this.#ensureSession(replacement, request, active);
        }
        return { native, sessionId: this.providerSessionId };
      }
      const targetSessionId = this.providerSessionId;
      const { sessionId } = await this.#loadProviderSession(native, targetSessionId, {
        configurationKey: sessionConfigurationKey, meta: buildSessionMeta(request),
      }, active);
      return { native, sessionId };
    }
    const state = parseGrokProviderState(this.state.providerState);
    if (state.forkSource) {
      const forkSource = state.forkSource;
      const fork = native.fork?.bind(native);
      if (!fork) throw new Error('Grok Build fork metadata is incomplete.');
      if (owner.build === null) throw new Error(t('chat.grok.cliVersionUnreadable'));
      const target = {
        newCwd: owner.launch.targetCwd,
        ...(request?.configuration.model
          ? { newModelId: decodeGrokModelId(request.configuration.model) ?? undefined }
          : {}),
      };
      const forkedSessionId = await this.#createForkSession(active, fork, owner.build === 'unified'
        ? () => this.#prepareUnifiedFork(native, fork, owner, forkSource, target)
        : async () => {
          const checkpoint = await this.#locateLegacyForkCheckpoint(forkSource, state.forkSourceSessionDirectory);
          return { request: {
            ...target,
            sourceCwd: checkpoint.sourceCwd ?? owner.launch.targetCwd,
            sourceSessionId: forkSource.sessionId,
            targetPromptIndex: checkpoint.promptIndex,
          } };
        });
      this.#throwIfCancellationRequested(active);
      if (this.disposal.started) throw new GrokExecutionCancellationError();
      const { sessionId } = await this.#loadProviderSession(native, forkedSessionId, {
        configurationKey: sessionConfigurationKey, meta: buildSessionMeta(request),
      }, active);
      return { native, sessionId };
    }
    const mcpServers = await this.#getMCPServers();
    this.#throwIfCancellationRequested(active);
    const meta = buildSessionMeta(request);
    const response = await native.newSession({
      _meta: meta,
      cwd: owner.launch.targetCwd,
      mcpServers,
    });
    this.#discardedSessionIds?.add(response.sessionId);
    this.#throwIfCancellationRequested(active);
    await this.#captureProviderSession(response.sessionId, null);
    // Stop may land while the history directory is looked up; its invalidation must stand.
    this.#throwIfCancellationRequested(active);
    owner.state = {
      phase: 'loaded',
      lease: Symbol(),
      session: { configurationKey: sessionConfigurationKey, id: response.sessionId, meta },
    };
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    await this.#publishSessionModels(response, owner.modelContextKey);
    this.#throwIfCancellationRequested(active);
    return { native, sessionId: response.sessionId };
  }

  /** Loads a session into the process; Grok replays its history first, which the result carries. */
  async #loadProviderSession(
    native: GrokExecutionNativeConnection,
    targetSessionId: string,
    settings: Omit<GrokLoadedSession, 'id'>,
    active: ActiveExecution | undefined,
  ): Promise<{ locate: GrokReplayLocator; sessionId: string }> {
    const owner = this.#getNativeOwner(native);
    const mcpServers = await this.#getMCPServers();
    this.#throwIfCancellationRequested(active);
    const { locate, response } = await loadGrokReplay(native, targetSessionId, () => (
      owner.backgroundWork.whileReplaying(native.loadSession({
        _meta: settings.meta,
        cwd: owner.launch.targetCwd,
        mcpServers,
        sessionId: targetSessionId,
      }))
    ));
    this.#throwIfCancellationRequested(active);
    const loadedSessionId = response.sessionId ?? targetSessionId;
    await this.#captureProviderSession(
      loadedSessionId,
      typeof this.state.providerState.sessionDirectory === 'string'
        ? this.state.providerState.sessionDirectory
        : undefined,
    );
    this.#throwIfCancellationRequested(active);
    owner.state = { phase: 'loaded', lease: Symbol(), session: { ...settings, id: loadedSessionId } };
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    await this.#publishSessionModels(response, owner.modelContextKey);
    this.#throwIfCancellationRequested(active);
    return { locate, sessionId: loadedSessionId };
  }

  async #getMCPServers(): Promise<ACPMCPServer[]> {
    if (!this.config.sessionTools) return [];
    this.sessionToolRoute ??= this.host.sessionToolEndpoint.registerMCPRoute(call => {
      // Capture ownership before dispatch: a pending call must never adopt a later run. A call
      // Grok makes in its own turn belongs to that turn, under the latest prompt's policy.
      const turn = this.#currentTurn();
      const toolPolicy = turn?.policy?.toolPolicy;
      return invokeSessionTool(call.name, call.args, {
        port: this.config.sessionTools,
        toolPolicy,
        signal: turn && toolPolicy ? AbortSignal.any([turn.signal, call.signal]) : AbortSignal.abort(),
      });
    }).then(route => {
      if (this.disposal.started) {
        route.dispose();
        throw new GrokExecutionCancellationError();
      }
      return route;
    }).catch(error => {
      this.sessionToolRoute = null;
      throw error;
    });
    const route = await this.sessionToolRoute;
    const launch = this.nativeSlot.current!.launch;
    if (launch.target.method === 'wsl') {
      const relay = await createWSLSessionToolRelay({
        target: launch.target, hostCwd: launch.spawnCwd, env: launch.env, route, mode: 'mcp',
      });
      return [{ name: SESSION_TOOL_MCP_SERVER_NAME, command: relay.command, args: relay.args,
        env: Object.entries(relay.env).map(([name, value]) => ({ name, value })),
      }];
    }
    return [{
      type: 'http',
      name: SESSION_TOOL_MCP_SERVER_NAME,
      url: route.url,
      headers: [{ name: SESSION_TOOL_ROUTE_HEADER, value: route.routeId }],
    }];
  }

  #buildSessionConfigurationKey(request: ProviderExecutionRequest): string {
    const meta = buildSessionMeta(request);
    return JSON.stringify({
      autoMode: meta.autoMode === true,
      systemPromptOverride: meta.systemPromptOverride ?? null,
      yoloMode: meta.yoloMode === true,
    });
  }

  async #applyConfiguration(
    native: GrokExecutionNativeConnection,
    sessionId: string,
    request: ProviderExecutionRequest,
    active: ActiveExecution,
  ): Promise<void> {
    const rawModel = request.configuration.model
      ? decodeGrokModelId(request.configuration.model)
      : null;
    if (rawModel) {
      // The request can predate model discovery, so validate again after
      // ensureSession has published the live model catalog.
      const reasoningEffort = this.#resolveReasoningEffort(
        rawModel,
        request.configuration.reasoning ?? undefined,
      );
      const response = await native.setModel({
        ...(reasoningEffort
          ? { _meta: { reasoningEffort } }
          : {}),
        modelId: rawModel,
        sessionId,
      });
      this.#throwIfCancellationRequested(active);
      const model = normalizeGrokSetModelMetadata(rawModel, response._meta);
      if (model) {
        await this.#mergeModelMetadataBestEffort(
          [model],
          undefined,
          this.#getNativeOwner(native).modelContextKey,
        );
        this.#throwIfCancellationRequested(active);
      }
    }
    const permissionMode = request.configuration.permissionMode;
    if (permissionMode !== undefined) {
      this.permissions = { source: 'selection', selected: permissionMode };
      await native.setMode({
        modeId: 'default',
        sessionId,
      });
      this.#throwIfCancellationRequested(active);
    }
  }

  #resolveReasoningEffort(
    rawModelId: string,
    requestedReasoning: string | undefined,
  ): string | null {
    const settings = decodeGrokConfig(this.host.config, this.host.selection);
    const model = findGrokModel(settings.currentCatalog?.models ?? [], rawModelId);
    const advertisedValues = getGrokAvailableReasoningEfforts(model)
      .map(effort => effort.value);
    const requested = requestedReasoning?.trim() ?? '';
    if (!requested) return null;
    if (advertisedValues.includes(requested)) return requested;

    throw new Error(`Grok Build model "${rawModelId}" does not support reasoning effort "${requested}".`);
  }

  private handleNotification(
    notification: ACPSessionNotification,
    source: 'extension' | 'standard',
  ): void {
    if (
      this.disposal.started
      || notification.sessionId !== this.providerSessionId
      || !this.mirrorDeduplicator.shouldProcess(notification, source)
    ) return;
    const target = this.#routeNotification(notification);
    if (!target) return;
    if (target.kind === 'wake') {
      if (isTurnCompleted(notification.update)) {
        this.#closeWake('completed');
        return;
      }
      const reminderId = readHiddenGrokPromptId(notification.update);
      if (reminderId) target.turn.nameReplyAfterPrompt(reminderId);
      const reminder = readGrokTaskReminder(notification.update);
      if (reminder) target.turn.showTaskNotification(reminder);
      const hookNotice = getGrokHookNotice(notification.update);
      if (hookNotice) {
        target.turn.showNotice(hookNotice);
        return;
      }
      const update = this.#presentUpdate(notification, source);
      if (update) target.turn.handleUpdate(update);
      return;
    }
    const { active } = target;
    if ((notification.update as unknown as { sessionUpdate?: string }).sessionUpdate === 'auto_compact_completed') {
      if (active.turn.acceptingLiveOutput) {
        this.#acceptPrompt(active);
        active.run.emit({ type: 'context_compacted' });
      }
      return;
    }
    if (isGrokPromptRefusal(notification.update)) {
      active.promptRefused = true;
      return;
    }
    const hookNotice = getGrokHookNotice(notification.update);
    if (hookNotice) {
      if (active.turn.acceptingLiveOutput) {
        this.#acceptPrompt(active);
        active.run.emit({ type: 'notice', ...hookNotice });
      }
      return;
    }
    const stopHookFeedback = getGrokStopHookFeedback(notification.update);
    if (stopHookFeedback !== null) {
      // A blocking Stop hook continues the same prompt: the reply before it ended the turn there.
      if (active.turn.acceptingLiveOutput) {
        this.#acceptPrompt(active);
        active.run.emit({ type: 'stop_hook', content: stopHookFeedback });
      }
      return;
    }
    if (isTurnCompleted(notification.update)) {
      if (active.turn.acceptingLiveOutput) {
        active.promptUsage = parseGrokUsage((notification.update as unknown as { usage?: unknown }).usage)
          ?? active.promptUsage;
        active.turnElapsedMs = (notification.update as unknown as { elapsed_ms?: unknown }).elapsed_ms;
        active.observedTurnCompletions += 1;
        active.awaitingSteerCompletion = false;
        this.#finishCompletedIfReady(active);
      }
      return;
    }
    if (notification.update.sessionUpdate === 'tool_call') active.toolCallIds.add(notification.update.toolCallId);
    const update = this.#presentUpdate(notification, source);
    if (!update) return;
    if (!SESSION_METADATA_UPDATES.has(update.sessionUpdate)) this.#acceptPrompt(active);
    // ACP session modes do not describe Grok's Safe/YOLO permissions, so
    // current_mode metadata is ignored.
    const metadata = active.turn.handleUpdate(update);
    if (metadata?.type === 'config_options') {
      const owner = this.nativeSlot.current;
      if (owner) void this.#publishModelsFromConfig(metadata.configOptions, owner);
    }
  }

  /**
   * The prompt's run or Grok's own turn, by the prompt id Grok tags updates with. Grok omits it on
   * a call's first progress update, on late updates to an earlier turn's cards, and before 1.0.92.
   */
  #routeNotification(
    notification: ACPSessionNotification,
  ): { active: ActiveExecution; kind: 'run' } | { kind: 'wake'; turn: GrokWakeTurn } | null {
    const active = this.active && !this.#isCancellationRequested(this.active) ? this.active : null;
    const promptId = readGrokPromptId(notification);
    if (promptId === undefined) {
      const { update } = notification;
      if (update.sessionUpdate !== 'tool_call_update') {
        if (active) return { active, kind: 'run' };
        // A hook's report during Grok's own turn is that turn's.
        return this.wake && getGrokHookNotice(update) ? { kind: 'wake', turn: this.wake } : null;
      }
      if (this.wake?.ownsToolCall(update.toolCallId)) return { kind: 'wake', turn: this.wake };
      return active?.toolCallIds.has(update.toolCallId) ? { active, kind: 'run' } : null;
    }
    const owner = this.nativeSlot.current;
    if (active?.promptId === promptId) {
      if (owner) owner.echoesPromptIds = true;
      return { active, kind: 'run' };
    }
    if (this.wake?.promptId === promptId) return { kind: 'wake', turn: this.wake };
    if (owner?.claimedPromptIds.has(promptId)) return null;
    // Until this process echoes a client id, an unknown id may be an older Grok's own id for the run.
    if (!owner?.echoesPromptIds) return active ? { active, kind: 'run' } : null;
    // A new id means Grok's previous turn has ended.
    this.#closeWake('completed');
    // A turn Stop cancelled before it streamed anything: nothing to open.
    if (isTurnCompleted(notification.update)) {
      owner.claimedPromptIds.add(promptId);
      return null;
    }
    const turn = this.#openWake(promptId);
    return turn ? { kind: 'wake', turn } : null;
  }

  #openWake(promptId: string): GrokWakeTurn | null {
    if (!this.wakePolicy || this.disposal.started) return null;
    this.wake = new GrokWakeTurn(promptId, {
      notify: event => this.state.notify(event),
      providerSessionId: this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
      toolStreamAdapter: createGrokToolStreamAdapter(),
    });
    if (!this.active) {
      this.#updateSnapshot('executing');
      this.#emitCurrentSnapshot();
    }
    return this.wake;
  }

  #closeWake(reason: 'completed' | 'interrupted'): void {
    const wake = this.wake;
    if (!wake) return;
    this.wake = null;
    this.nativeSlot.current?.claimedPromptIds.add(wake.promptId);
    wake.close(reason);
    if (this.active || this.disposal.started) return;
    this.#publishSettled();
  }

  /** Grok's own turn and the work earlier turns left running end with its process. */
  #endProcessWork(owner: GrokNativeOwner): void {
    this.#closeWake('interrupted');
    if (owner.backgroundWork.clear()) this.state.emit({ type: 'background_tasks_changed' });
    const sessionId = this.providerSessionId;
    const announced = Boolean(sessionId && owner.commandsBySession.has(sessionId));
    owner.commandsBySession.clear();
    if (announced) this.state.emit({ type: 'commands_changed' });
  }

  /** The session once the run settled: executing while Grok runs its own turn, else idle. */
  #publishSettled(): void {
    this.#updateSnapshot(this.wake ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
  }

  #interactionTurnId(): string | null {
    // A prompt sent during Grok's own turn waits behind it, so that turn is the one asking.
    return this.wake?.turnId ?? this.active?.run.turnId ?? null;
  }

  /**
   * The turn Grok is running and the approvals it runs under: its own turn first (Grok runs one at
   * a time, so a prompt sent during it waits), under the latest prompt's; null policy denies.
   */
  #currentTurn(): { readonly policy: ApprovalPolicy | null; readonly run?: ActiveExecution; readonly signal: AbortSignal } | null {
    if (this.wake) return { policy: this.wakePolicy, signal: this.wake.signal };
    const run = this.active;
    return run && {
      policy: { permissionMode: run.request.configuration.permissionMode, toolPolicy: run.request.toolPolicy },
      run,
      signal: run.abortController.signal,
    };
  }

  #decidePermission(request: ACPRequestPermissionRequest, signal?: AbortSignal): Promise<ACPRequestPermissionResponse> {
    const turn = this.#currentTurn();
    const policy = turn?.policy;
    if (!turn || !policy || turn.signal.aborted || signal?.aborted || (turn.run && this.#isCancellationRequested(turn.run))) {
      return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    // Session tools enforce the turn's tool policy themselves.
    const sessionTool = normalizeGrokToolName(request.toolCall.title ?? '', request.toolCall.rawInput, request.toolCall.rawOutput);
    if (isSessionTool(sessionTool)) {
      return Promise.resolve(this.config.sessionTools ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    if (policy.toolPolicy.kind === 'passive' || policy.toolPolicy.kind === 'read-only') {
      return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    if (shouldAutoApproveGrokPermission(policy.permissionMode, request.toolCall.kind)) {
      return Promise.resolve(allowACPPermission(request.options));
    }
    return this.interactionController.requestPermission(request, signal ?? turn.signal);
  }

  /** Grok's update as Claudian normalizes it, or null for xAI extension updates it does not show. */
  #presentUpdate(
    notification: ACPSessionNotification,
    source: 'extension' | 'standard',
  ): ACPSessionNotification['update'] | null {
    // Grok's other xAI extension updates (model, response, hook and interaction progress) carry nothing Claudian shows.
    if (source === 'extension' && !isKnownACPSessionUpdate(notification.update)) return null;
    // The reminder Grok Build unified opens its own turn with is not part of the conversation.
    if (isHiddenGrokUserChunk(notification.update)) return null;
    let update = mapGrokNativePaths(notification.update, this.nativeSlot.current?.launch.pathMapper);
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'user_message_chunk') {
      const role = update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'user';
      const messageId = resolveGrokLiveMessageId(update, role, notification._meta);
      if (messageId) update = { ...update, messageId };
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      update = normalizeGrokToolUpdate(update);
    }
    return update;
  }

  #handleInterjection(notification: { sessionId: string; interjectionId?: string }): void {
    const active = this.active;
    if (!active || this.#isCancellationRequested(active) || notification.sessionId !== this.providerSessionId) return;
    const id = notification.interjectionId
      ?? (active.interjections.size === 1 ? active.interjections.keys().next().value : undefined);
    if (!id) return;
    const pending = active.interjections.get(id);
    if (!pending || pending.phase === 'applied') return;
    if (pending.phase === 'acknowledged') active.interjections.delete(id);
    else pending.phase = 'applied';
    active.awaitingSteerCompletion = true;
    // The prompt's own boundary comes first, even when the steer applies before any output.
    this.#acceptPrompt(active);
    // Unified numbers a steer as a prompt of its own, under the id Claudian sent it with; 1.x runs it under the
    // prompt it interrupts.
    const unified = this.nativeSlot.current?.build === 'unified';
    if (unified) active.latestSteerId = id;
    active.run.emit({ type: 'user_message_started', content: pending.text, ...(unified ? { nativeUserMessageId: id } : {}) });
    this.#finishCompletedIfReady(active);
  }

  /**
   * Grok's first live output, or its cancelled answer to a Stop, proves it took the prompt. The prompt keeps the
   * id Claudian sent it with, which Grok reports for it on a load and which rewinds and forks find it by.
   */
  #acceptPrompt(active: ActiveExecution): void {
    if (!active.turn.acceptingLiveOutput || active.turn.accepted) return;
    const nativeUserMessageId = this.nativeSlot.current?.build === 'unified' && !active.promptRefused ? active.promptId : undefined;
    active.turn.accept(nativeUserMessageId);
    // Grok echoes no prompt live; consumers take the first user boundary as the prompt's own, later ones as steers.
    active.run.emit({ content: getInputText(active.request), type: 'user_message_started', ...(nativeUserMessageId ? { nativeUserMessageId } : {}) });
  }

  #finishCompletedIfReady(active: ActiveExecution): void {
    if (this.#isCancellationRequested(active)
      || active.prompt.phase !== 'answered'
      || active.interjections.size > 0
      || active.awaitingSteerCompletion) return;
    const response = active.prompt.response;
    if (active.promptUsage) {
      const model = active.request.configuration.model ?? '';
      const advertisedWindow = findGrokModel(
        decodeGrokConfig(this.host.config, this.host.selection).currentCatalog?.models ?? [], model,
      )?.contextWindow;
      const size = active.turn.contextUsage?.size || advertisedWindow;
      const usage = buildACPUsageInfo({
        model: decodeGrokModelId(model) ?? undefined,
        contextWindow: size ? { size, used: active.promptUsage.totalTokens } : null,
        promptUsage: active.promptUsage,
      });
      if (usage) active.run.emit({ type: 'usage_updated', usage });
    }
    // Unified answers with the main agent's output across the turn, without its subagents'; 1.x with its last call's.
    // A steer applied mid-turn joins that turn; one applied after it ended runs as a later turn, which the answer omits.
    const turnStats = this.nativeSlot.current?.build === 'unified' && active.observedTurnCompletions === 1
      ? createTurnStats((response as { _meta?: { outputTokens?: unknown } })._meta?.outputTokens, active.turnElapsedMs) : undefined;
    this.#publishSettled();
    active.abortController.abort();
    this.#endRun(active, {
      providerPayload: response,
      reason: mapStopReason(response.stopReason),
      ...(turnStats ? { turnStats } : {}),
      // A replay numbers the steer as a prompt of its own, so the reply the run ends with is restored under its id.
      ...(active.latestSteerId ? { nativeAssistantId: nameGrokReplyAfterPrompt(active.latestSteerId) } : {}),
      type: 'turn_completed',
    });
  }

  /**
   * Grok cancels the turn in place and keeps serving the process, with the work earlier turns left
   * running. It ends the process only when Grok does not answer the cancelled prompt in time.
   */
  async #cancelRun(run: RequestedRunChannel, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.#updateSnapshot('cancelling');
    this.#emitCurrentSnapshot();
    this.quarantineGeneration += 1;
    active.abortController.abort();
    this.#closeWake('interrupted');
    this.interactionController.dismissAll('cancelled');
    this.interactionRouter.dismissAll('cancelled');
    const native = this.nativeSlot.current?.native ?? null;
    this.cancellationFlight = (async () => {
      let outcome: CancelOutcome = 'quarantined';
      await this.#joinForkCreation();
      const sessionId = this.providerSessionId;
      if (native && sessionId) {
        // Grok's cancel stops only its running turn: a prompt queued behind Grok's own turn (which
        // may not have streamed yet) would run next. Removing a running prompt does nothing.
        if (active.prompt.phase !== 'preparing') native.removeQueuedPrompt?.(sessionId, active.promptId);
        native.cancel(sessionId);
      }
      try {
        await waitForGrokCancelDelivery(
          native?.flush ? { flush: () => native.flush!() } : undefined,
        );
        // Disposal ends the process regardless.
        if (!this.disposal.started) outcome = await cancelledPromptOutcome(active.prompt);
        if (outcome === 'quarantined') await this.#shutdownNative();
      } catch {
        // Teardown failure cannot replace the already-requested cancellation terminal.
      } finally {
        if (this.disposal.started) {
          // Disposal publishes its own state.
        } else if (outcome === 'quarantined') {
          this.#updateSnapshot('invalidated', {
            message: 'The cancelled Grok Build process was quarantined and will be replaced.',
            reason: 'cancelled',
            recoverable: true,
          });
          this.#emitCurrentSnapshot();
        } else {
          // Unified keeps a started prompt Stop cancelled before any output under its id, so a rewind finds it.
          if (outcome === 'cancelled' && this.nativeSlot.current?.build === 'unified') this.#acceptPrompt(active);
          this.#publishSettled();
        }
        this.#endRun(active, {
          reason,
          type: 'cancelled',
        });
      }
    })().finally(() => {
      this.cancellationFlight = null;
    });
    return this.cancellationFlight;
  }

  /** The one way a run ends: its terminal event, its turn's disposal, and release of the session slot. */
  #endRun(active: ActiveExecution, terminal: Parameters<RequestedRunChannel['finish']>[0]): void {
    active.run.finish(terminal);
    active.turn.dispose();
    if (this.active === active) this.active = null;
  }

  #isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposal.started
      || active.run.isCancellationRequested
      || this.active !== active
      || active.run.isTerminal;
  }

  #throwIfCancellationRequested(active: ActiveExecution | undefined): void {
    if (active && this.#isCancellationRequested(active)) {
      throw new GrokExecutionCancellationError();
    }
  }

  /** Through the session's own process, or a short-lived one when Grok's has exited, as an idle side chat's has. */
  async #deleteDiscardedSessions(): Promise<void> {
    const sessionIds = [...this.#discardedSessionIds ?? []];
    this.#discardedSessionIds?.clear();
    if (sessionIds.length === 0) return;
    const ready = this.#readyNative();
    const live = ready?.isAlive?.() === false ? null : ready;
    const native = live ?? await this.#startCleanupNative().catch(() => null);
    if (!native) return;
    try {
      await Promise.all(sessionIds.map(sessionId => (native.deleteSession?.(sessionId) ?? Promise.resolve())
        .catch(() => undefined)));
    } finally {
      if (!live) await native.shutdown().catch(() => undefined);
    }
  }

  async #startCleanupNative(): Promise<GrokExecutionNativeConnection> {
    const context = await resolveGrokExecutionContext(this.host, this.config.workingDirectory);
    const launch = buildTargetLaunchSpec({ ...context, args: ['agent', '--no-leader', 'stdio'] });
    const native = this.options.nativeFactory.create({
      ...launch,
      cwd: launch.spawnCwd,
      // It runs no turn that could ask anything.
      requestExtension: async () => null,
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      version: this.host.clientVersion ?? '0.0.0',
    });
    try {
      await native.initialize();
    } catch (error) {
      await native.shutdown().catch(() => undefined);
      throw error;
    }
    return native;
  }

  async #shutdownNative(): Promise<void> {
    await this.#joinForkCreation();
    await this.nativeSlot.shutdown();
  }

  #createForkSession(
    active: ActiveExecution | undefined,
    fork: GrokFork,
    prepare: () => Promise<{ readonly release?: () => Promise<void>; readonly request: GrokForkRequest }>,
  ): Promise<string> {
    const flight = (async () => {
      const { release, request } = await prepare();
      try {
        // A stopped or closed chat (disposal stops its run) makes no fork; the seed stays for the next send.
        this.#throwIfCancellationRequested(active);
        const response = await forkExplained(fork, request);
        // A side chat's own fork, which goes with it.
        this.#discardedSessionIds?.add(response.newSessionId);
        await this.#adoptForkSession(response.newSessionId);
        if (response.parentSessionId !== request.sourceSessionId) {
          throw new Error('Grok Build returned a fork for an unexpected parent session.');
        }
        return response.newSessionId;
      } finally {
        await release?.();
      }
    })();
    this.forkCreationFlight = flight;
    flight.then(
      () => {
        if (this.forkCreationFlight === flight) this.forkCreationFlight = null;
      },
      () => {
        if (this.forkCreationFlight === flight) this.forkCreationFlight = null;
      },
    );
    return flight;
  }

  /**
   * Grok Build unified numbers prompts only in what a load replays, and the source's chat holds the source while it
   * runs a turn or keeps background work. So the source is not loaded: it is copied whole (a fork works on a held
   * session), and the copy, which this process then holds, is loaded here to find the checkpoint's prompt; the fork is
   * made from the copy, which is deleted after.
   */
  async #prepareUnifiedFork(
    native: GrokExecutionNativeConnection,
    fork: GrokFork,
    owner: GrokNativeOwner,
    source: { readonly resumeAt: string; readonly sessionId: string },
    target: Pick<GrokForkRequest, 'newCwd' | 'newModelId'>,
  ): Promise<{ readonly release: () => Promise<void>; readonly request: GrokForkRequest }> {
    if (!native.loadSessionHistory) throw new Error('Grok Build fork metadata is incomplete.');
    const sourceStore = await resolveGrokAgentHostSessionDirectory(source.sessionId, owner.historyContext);
    const sourceCwd = (sourceStore ? await readGrokAgentHostWorkspace(sourceStore) : null) ?? owner.launch.targetCwd;
    const copy = await forkExplained(fork, { newCwd: target.newCwd, sourceCwd, sourceSessionId: source.sessionId });
    const release = async (): Promise<void> => {
      await native.closeSession?.(copy.newSessionId).catch(() => undefined);
      await native.deleteSession?.(copy.newSessionId).catch(() => undefined);
    };
    try {
      const loadCopy = native.loadSessionHistory.bind(native);
      const { locate } = await loadGrokReplay(native, copy.newSessionId, () => (
        loadCopy({ cwd: copy.newCwd, mcpServers: [], sessionId: copy.newSessionId })
      ));
      const promptIndex = locate(source.resumeAt);
      if (promptIndex === null) throw new Error('The Grok Build fork checkpoint could not be located.');
      return {
        release,
        request: { ...target, sourceCwd: copy.newCwd, sourceSessionId: copy.newSessionId, targetPromptIndex: promptIndex },
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Where a 1.x fork starts: the prompt holding the checkpoint, which the fork keeps, and the source's folder. */
  async #locateLegacyForkCheckpoint(
    source: { readonly resumeAt: string; readonly sessionId: string },
    legacySourceDirectory: string | undefined,
  ): Promise<{ promptIndex: number; sourceCwd: string | null }> {
    if (!legacySourceDirectory) throw new Error('Grok Build fork metadata is incomplete.');
    const indexAfter = await this.options.resolvePromptIndex(legacySourceDirectory, source.sessionId, source.resumeAt);
    const sourceCwd = await resolveGrokSessionCwd(legacySourceDirectory);
    if (indexAfter === null) throw new Error('The Grok Build fork checkpoint could not be located.');
    // The index after the checkpoint's prompt is where a rewind cuts; a fork keeps the prompt it targets.
    return { promptIndex: indexAfter - 1, sourceCwd };
  }

  async #adoptForkSession(providerSessionId: string): Promise<void> {
    this.state.deleteProviderStateValue('forkSource');
    this.state.deleteProviderStateValue('forkSourceSessionDirectory');
    await this.#captureProviderSession(providerSessionId, null);
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
  }

  async #joinForkCreation(): Promise<void> {
    const flight = this.forkCreationFlight;
    if (!flight) return;
    try {
      await flight;
    } catch {
      // A fork without a valid child identity leaves the original seed retryable.
    }
  }

  #isCurrentNativeOwner(owner: GrokNativeOwner): boolean {
    return !this.disposal.started && this.nativeSlot.isCurrent(owner);
  }

  #readyNative(): GrokExecutionNativeConnection | null {
    const owner = this.nativeSlot.current;
    return owner?.state.phase === 'ready' || owner?.state.phase === 'loaded' ? owner.native : null;
  }

  #getNativeOwner(
    native: GrokExecutionNativeConnection,
  ): GrokNativeOwner {
    const owner = this.nativeSlot.current;
    if (!owner || owner.native !== native) {
      throw new Error('Grok Build native connection ownership changed.');
    }
    return owner;
  }

  async #performRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode,
    force: boolean,
  ): Promise<ChatRewindPreview> {
    if (!this.providerSessionId) {
      return { canRewind: false, error: 'Grok Build rewind metadata is unavailable.' };
    }
    const checkpointSessionId = this.providerSessionId;
    const connection = await this.#ensureNative();
    if (this.providerSessionId !== checkpointSessionId) {
      const error = 'The Grok Build session store changed; this checkpoint is no longer resumable.';
      this.#updateSnapshot('invalidated', { message: error, reason: 'configuration-changed', recoverable: true });
      this.#emitCurrentSnapshot();
      return { canRewind: false, error };
    }
    const { build } = this.#getNativeOwner(connection);
    const target = build === 'unified'
      ? await this.#locateUnifiedRewind(connection, checkpointSessionId, userMessageId, mode)
      : build === 'legacy'
        ? await this.#locateLegacyRewind(connection, checkpointSessionId, assistantMessageId)
        : { error: t('chat.grok.cliVersionUnreadable') };
    if ('error' in target) return { canRewind: false, error: target.error };
    if (!target.native.rewind) return { canRewind: false, error: 'Grok Build rewind is unavailable.' };
    const response = await target.native.rewind({
      force,
      mode: mode === 'code-and-conversation' ? 'all' : 'conversation_only',
      sessionId: checkpointSessionId,
      targetPromptIndex: target.promptIndex,
    });
    return {
      canRewind: response.success,
      ...(response.error ? { error: response.error } : {}),
      conflicts: mapGrokNativePaths(response.conflicts, this.nativeSlot.current?.launch.pathMapper),
      filesChanged: [...response.cleanFiles, ...response.revertedFiles].map(value => this.nativeSlot.current?.launch.target.method === 'wsl'
        ? this.nativeSlot.current.launch.pathMapper.toHostPath(value) ?? value : value),
    };
  }

  /**
   * Grok Build unified numbers prompts only in what a load replays, so the session is loaded again, with what it
   * was loaded with, and the selected prompt is found there by the id Claudian sent it with. Grok drops it and
   * every later prompt.
   */
  async #locateUnifiedRewind(
    native: GrokExecutionNativeConnection,
    sessionId: string,
    userMessageId: string,
    mode: ChatRewindMode,
  ): Promise<{ native: GrokExecutionNativeConnection; promptIndex: number } | { error: string }> {
    if (mode === 'code-and-conversation') return { error: t('chat.grok.rewindConversationOnly') };
    // A reload restarts the session, which ends the work it runs.
    if (this.blocksIdleRelease()) return { error: t('chat.grok.rewindBackgroundWork') };
    const { state } = this.#getNativeOwner(native);
    const loaded = state.phase === 'loaded' ? state.session : null;
    const reload = await this.#loadProviderSession(
      native,
      sessionId,
      loaded?.id === sessionId ? loaded : { configurationKey: null, meta: {} },
      undefined,
    );
    const promptIndex = reload.locate(userMessageId);
    return promptIndex === null ? { error: 'The Grok Build prompt could not be located.' } : { native, promptIndex };
  }

  /** Grok 1.x saves each prompt's index in its updates file; a rewind cuts after the checkpoint's prompt. */
  async #locateLegacyRewind(
    connection: GrokExecutionNativeConnection,
    sessionId: string,
    assistantMessageId: string | undefined,
  ): Promise<{ native: GrokExecutionNativeConnection; promptIndex: number } | { error: string }> {
    const state = parseGrokProviderState(this.state.providerState);
    if (!assistantMessageId || !state.sessionDirectory) return { error: 'Grok Build rewind metadata is unavailable.' };
    const promptIndex = await this.options.resolvePromptIndex(state.sessionDirectory, sessionId, assistantMessageId);
    if (promptIndex === null) return { error: 'The Grok Build prompt could not be located.' };
    const { native } = await this.#ensureSession(connection, undefined);
    return { native, promptIndex };
  }

  /** Adopts the session identity synchronously; its history directory follows once the store is searched. */
  async #captureProviderSession(
    providerSessionId: string,
    persistedSessionDirectory: string | null | undefined,
  ): Promise<void> {
    this.providerSessionId = providerSessionId;
    for (const key of ['historySessionId', 'historyResumeAt']) {
      if (key in this.state.providerState) this.state.deleteProviderStateValue(key);
    }
    const sessionDirectory = await resolveGrokSessionDirectory(
      persistedSessionDirectory,
      providerSessionId,
      this.config.workingDirectory,
      this.nativeSlot.current!.historyContext,
    );
    if (sessionDirectory && this.providerSessionId === providerSessionId) {
      this.state.setProviderStateValue('sessionDirectory', sessionDirectory);
    }
  }

  async #publishSessionModels(
    response: Pick<
      Awaited<ReturnType<GrokExecutionNativeConnection['newSession']>>,
      '_meta' | 'configOptions' | 'models'
    >,
    sourceContextKey: string,
  ): Promise<void> {
    const { currentModelId, models } = normalizeGrokSessionModelMetadata(response);
    if (models.length > 0) {
      await this.#mergeModelMetadataBestEffort(
        models,
        currentModelId ?? undefined,
        sourceContextKey,
      );
    }
  }

  async #publishModelUpdate(
    owner: GrokNativeOwner,
    state: ACPSessionModelState,
  ): Promise<void> {
    const update = normalizeGrokSessionModelMetadata({ models: state });
    await this.#mergeModelMetadataBestEffort(
      update.models,
      update.currentModelId ?? undefined,
      owner.modelContextKey,
    );
  }

  async #publishModelsFromConfig(
    options: readonly ACPSessionConfigOption[],
    owner: GrokNativeOwner,
  ): Promise<void> {
    if (!this.#isCurrentNativeOwner(owner)) return;
    const modelOption = options.find(option => option.id === 'model' && option.type === 'select');
    if (!modelOption || modelOption.type !== 'select') return;
    const flat = modelOption.options.flatMap(option => (
      'options' in option ? option.options : [option]
    ));
    const models = normalizeGrokDiscoveredModels(flat.map(option => ({
      displayName: option.name,
      rawId: option.value,
      reasoningEfforts: [],
      supportsReasoning: false,
    })));
    if (models.length > 0) {
      await this.#mergeModelMetadataBestEffort(
        models,
        modelOption.currentValue,
        owner.modelContextKey,
      );
    }
  }

  async #mergeModelMetadataBestEffort(
    models: GrokDiscoveredModel[],
    defaultModelId: string | undefined,
    sourceContextKey: string,
  ): Promise<void> {
    try {
      await this.options.modelCatalogCoordinator?.mergeLiveModels(
        models,
        defaultModelId,
        sourceContextKey,
      );
    } catch {
      // Catalog synchronization is best-effort and cannot disrupt execution.
    }
  }

  #updateSnapshot(
    status: ProviderSessionStatus,
    invalidation?: ProviderSessionInvalidation,
  ): void {
    if (status === 'invalidated') this.state.invalidate(invalidation!);
    else this.state.setStatus(status);
  }

  #emitCurrentSnapshot(): void {
    const active = this.active;
    const event = {
      snapshot: this.state.getSnapshot(),
      type: 'session_state_changed' as const,
    };
    if (active && !active.run.isTerminal) {
      active.run.emit(event);
      return;
    }
    this.state.emit(event);
  }

  /**
   * Grok reports only always-approve toggles. Turning it off restores the mode
   * selected before Grok turned it on, or Ask when always-approve was selected.
   */
  #resolveNativeAlwaysApproveChange(alwaysApprove: boolean): string | null {
    const { selected } = this.permissions;
    if (alwaysApprove) {
      if (selected !== 'yolo') this.permissions.source = 'native-override';
      return 'yolo';
    }
    if (this.permissions.source === 'native-override') {
      this.permissions.source = 'selection';
      return selected;
    }
    return selected === 'yolo' ? 'normal' : null;
  }

  #emitPermissionMode(permissionMode: string): void {
    this.state.emit({
      permissionMode,
      snapshot: this.state.getSnapshot(),
      type: 'permission_mode_changed',
    });
  }
}

class GrokExecutionCancellationError extends Error {
  constructor() {
    super('Grok Build execution was cancelled.');
    this.name = 'GrokExecutionCancellationError';
  }
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n');
}

function buildPromptBlocks(request: ProviderExecutionRequest): ACPContentBlock[] {
  const blocks: ACPContentBlock[] = [];
  const text = appendExecutionContext(getInputText(request), request.context);
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({
        data: block.image.data,
        mimeType: block.image.mediaType,
        type: 'image',
      });
    }
  }
  return blocks;
}

function buildSessionMeta(
  request: ProviderExecutionRequest | undefined,
): Record<string, unknown> {
  if (!request) return {};
  const rawModel = request.configuration.model
    ? decodeGrokModelId(request.configuration.model)
    : null;
  const systemPromptOverride = buildGrokSystemPromptOverride(request);
  return {
    ...(rawModel ? { modelId: rawModel } : {}),
    ...(systemPromptOverride ? { systemPromptOverride } : {}),
    ...resolveGrokPermissionMeta(request),
  };
}

function resolveGrokPermissionMeta(
  request: ProviderExecutionRequest,
): { autoMode: boolean; yoloMode: boolean } {
  const yoloMode = request.configuration.permissionMode === 'yolo';
  return {
    autoMode: !yoloMode && request.configuration.permissionMode === 'auto',
    yoloMode,
  };
}

const GROK_PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

function buildGrokSystemPromptOverride(request: ProviderExecutionRequest): string | undefined {
  const instructions = request.configuration.systemInstructions.instructions.trim();
  if (request.toolPolicy.kind !== 'passive') {
    return instructions || undefined;
  }
  return [instructions, GROK_PASSIVE_TOOL_INSTRUCTION]
    .filter(Boolean)
    .join('\n\n');
}

/** Grok's own turns need the main agent's tools and approvals; auxiliary and passive requests deny them. */
function allowsWakeTurns(request: ProviderExecutionRequest): boolean {
  return request.configuration.systemInstructions.kind === 'main-agent'
    && request.toolPolicy.kind !== 'passive' && request.toolPolicy.kind !== 'read-only';
}

/** Grok tags a prompt's updates with `_meta.promptId`, and its `turn_completed` with `prompt_id`. */
function readGrokPromptId(notification: ACPSessionNotification): string | undefined {
  const fromMeta = (notification._meta as { promptId?: unknown } | null | undefined)?.promptId;
  if (typeof fromMeta === 'string') return fromMeta;
  const fromUpdate = (notification.update as { prompt_id?: unknown }).prompt_id;
  return typeof fromUpdate === 'string' ? fromUpdate : undefined;
}

type CancelOutcome = 'quarantined' | 'cancelled' | 'settled';

async function cancelledPromptOutcome(prompt: GrokPrompt): Promise<CancelOutcome> {
  if (prompt.phase === 'preparing') return 'quarantined';
  const outcome = (response: ACPPromptResponse) => response.stopReason === 'cancelled' ? 'cancelled' : 'settled';
  if (prompt.phase === 'answered') return outcome(prompt.response);
  let timer: number | undefined;
  const timedOut = new Promise<CancelOutcome>(resolve => {
    timer = window.setTimeout(() => resolve('quarantined'), CANCEL_SETTLE_MS);
  });
  try {
    return await Promise.race([prompt.response.then(outcome, () => 'settled' as const), timedOut]);
  } finally {
    window.clearTimeout(timer);
  }
}

function isTurnCompleted(update: unknown): boolean {
  return Boolean(
    update
    && typeof update === 'object'
    && (
      (update as Record<string, unknown>).sessionUpdate === 'turn_completed'
      || (update as Record<string, unknown>).type === 'turn_completed'
    ),
  );
}

function mapStopReason(reason: string): 'completed' | 'max-tokens' | 'provider-ended' {
  if (reason === 'max_tokens' || reason === 'max-tokens') return 'max-tokens';
  return reason === 'end_turn' || reason === 'completed' ? 'completed' : 'provider-ended';
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (error instanceof ProviderModelUnavailableError) return 'configuration';
  // Grok Build unified reports a session it does not have as `FS_NOT_FOUND`, in its error data alone.
  if (error instanceof JSONRPCErrorResponse && (error.data as { code?: unknown } | undefined)?.code === 'FS_NOT_FOUND') {
    return 'provider-session-missing';
  }
  if (message.includes('auth')) return 'authentication';
  if (message.includes('session') && (message.includes('missing') || message.includes('not found'))) {
    return 'provider-session-missing';
  }
  if (message.includes('config') || message.includes('model')) return 'configuration';
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  return 'unknown';
}

type GrokFork = NonNullable<GrokExecutionNativeConnection['fork']>;
type GrokForkRequest = Parameters<GrokFork>[0];

/** Grok explains a refused fork, such as at a prompt it has no checkpoint for, in the error's data. */
async function forkExplained(
  fork: GrokFork,
  request: GrokForkRequest,
): Promise<Awaited<ReturnType<GrokFork>>> {
  return fork(request).catch((error: unknown) => {
    const reason = error instanceof JSONRPCErrorResponse && typeof error.data === 'string' ? error.data.trim() : '';
    throw reason ? new Error(reason, { cause: error }) : error;
  });
}

/** The index of the prompt holding a message in what a load replayed; null unless Grok replayed the whole session. */
type GrokReplayLocator = (messageId: string) => number | null;

/** Loads a session, collecting what Grok replays of it before it answers. */
async function loadGrokReplay(
  native: GrokExecutionNativeConnection,
  sessionId: string,
  load: () => Promise<ACPLoadSessionResponse>,
): Promise<{ locate: GrokReplayLocator; response: ACPLoadSessionResponse }> {
  const replay: ACPSessionNotification[] = [];
  const unsubscribe = native.onNotification(notification => {
    if (notification.sessionId === sessionId) replay.push(notification);
  });
  let response: ACPLoadSessionResponse;
  try {
    response = await load();
  } finally {
    unsubscribe();
  }
  const complete = isGrokReplayComplete(response);
  return { locate: messageId => (complete ? resolveGrokReplayPromptIndex(sessionId, replay, messageId) : null), response };
}
