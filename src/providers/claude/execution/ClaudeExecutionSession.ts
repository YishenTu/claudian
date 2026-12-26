import type {
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'crypto';

import type { ProviderBackgroundTask, ProviderToolPolicy } from '@/core/execution';
import { parseEnvironmentVariables } from '@/core/process/env';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import type { SessionToolCallHandler } from '@/core/session-tools/sessionToolSpecs';
import { t } from '@/i18n/i18n';
import { AsyncDisposal } from '@/utils/AsyncDisposal';

import {
  type ChatRewindMode,
  type ChatRewindPreview,
  type ChatRewindResult,
  type ProviderBackgroundEventScope,
  type ProviderBackgroundTurnCompletionReason,
  type ProviderExecutionEvent,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderRequestedEventScope,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
  RequestedRunChannel,
  type RequestedRunEvent,
  type RequestedRunTerminalEvent,
  type RewindableExecutionSession,
  SessionSnapshotState,
  type SteerableExecutionSession,
  type WithoutEventScope,
} from '../../../core/execution';
import { ProviderModelUnavailableError } from '../../../core/providers/models/ProviderModelUnavailableError';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SlashCommand, TurnStats } from '../../../core/types';
import { mapSDKCommands } from '../commands/probeRuntimeCommands';
import { decodeClaudeConfig } from '../config';
import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { resolveClaudeHistoryContext } from '../history/ClaudeHistoryContext';
import { findClaudePromptParent } from '../history/ClaudeRewindAnchor';
import { loadClaudeTurnStats } from '../history/ClaudeTurnStats';
import { type ClaudePermissionMode, fromClaudeSDKPermissionMode } from '../permissionModes';
import { assertClaudeModelAvailable } from '../runtime/ClaudeModelAvailability';
import { executeClaudeRewind } from '../runtime/ClaudeRewindService';
import { buildClaudeSDKUserMessage } from '../runtime/ClaudeUserMessageFactory';
import { type ClaudeRuntimeCatalog, toClaudeRuntimeCatalog } from '../runtime/probeClaudeModels';
import type { ClaudeAsyncSubagentCompletionEvent } from '../sdk/types';
import { transformTaskNotification } from '../stream/transformClaudeMessage';
import { getClaudeState } from '../types/providerState';
import { classifyClaudeError, getClaudeInvalidationReason } from './classifyClaudeError';
import { ClaudeExecutionEventNormalizer } from './ClaudeExecutionEventNormalizer';
import {
  ClaudeExecutionInteractionRouter,
  type ClaudeInteractionScope,
} from './ClaudeExecutionInteractionRouter';
import {
  type ClaudeEncodedExecutionRequest,
  ClaudeExecutionRequestEncoder,
  getRequestInputText,
} from './ClaudeExecutionRequestEncoder';
import {
  type ClaudeCommandUpdate,
  ClaudeEphemeralExecutionStrategy,
  type ClaudeExecutionStrategy,
  type ClaudeExecutionStrategySink,
  ClaudePersistentExecutionStrategy,
} from './ClaudeExecutionStrategies';
import type { ClaudeLiveSessionIndex } from './ClaudeLiveSessionIndex';
import { ClaudeResponseOwnership } from './ClaudeResponseOwnership';
import { ClaudeResumeState } from './ClaudeResumeState';
import { ClaudeTaskNotificationQueue } from './ClaudeTaskNotificationQueue';
import { type ClaudeSteerDelivery, type ClaudeTurnInputs, getReplayedUserMessageId } from './ClaudeTurnInputs';

export interface ClaudeExecutionSessionOptions {
  /** Receives the catalog each native query reports at init; persistence stays with the catalog owner. */
  readonly publishSessionCatalog?: (catalog: ClaudeRuntimeCatalog) => Promise<void> | void;
  /** The plugin's open Claude sessions; a fork asks it whether its source still runs background work. */
  readonly liveSessions?: ClaudeLiveSessionIndex;
}

type NativeRun =
  | { phase: 'preparing'; inputs?: never }
  | { phase: 'bound' | 'sent' | 'completing'; inputs: ClaudeTurnInputs }
  // A result can arrive while a queued steer still holds the run open.
  | { phase: 'accepted'; inputs: ClaudeTurnInputs; lastResult?: ClaudeNativeRunResult };

interface ActiveRequestedRun {
  readonly run: RequestedRunChannel;
  readonly abortController: AbortController;
  readonly toolPolicy: ProviderToolPolicy;
  readonly queryToken: number;
  native: NativeRun;
  // A fork is selected before encoding, and can report its session id before input handoff.
  nativeFork: boolean;
  nativeAssistantId?: string;
}

function handedOff(active: ActiveRequestedRun | null): boolean {
  return active !== null && active.native.phase !== 'preparing' && active.native.phase !== 'bound';
}

interface ClaudeNativeRunResult {
  readonly turnStats: TurnStats | undefined;
  readonly succeeded: boolean;
}

interface BackgroundTurn {
  readonly abortController: AbortController;
  readonly toolPolicy: ProviderToolPolicy | undefined;
  nativeAssistantId?: string;
  readonly queryToken: number;
  readonly turnId: string;
  sequence: number;
}

export class ClaudeExecutionSession
implements
ProviderExecutionSession,
RewindableExecutionSession,
SteerableExecutionSession,
ClaudeExecutionStrategySink {
  readonly providerId = 'claude' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly encoder: ClaudeExecutionRequestEncoder;
  private readonly strategy: ClaudeExecutionStrategy;
  private readonly usesPersistentQuery: boolean;
  private readonly interactionHandler: ClaudeExecutionInteractionRouter;
  private readonly state: SessionSnapshotState;
  private readonly resume: ClaudeResumeState;
  private activeRun: ActiveRequestedRun | null = null;
  /** Native predictions trail result and have no turn ID; only the latest successful requested turn can own one. */
  private suggestionTurnId: string | null = null;
  // Native settlement can precede consumption of the requested event queue.
  private lastRequestedEventScope: ProviderRequestedEventScope | undefined;
  private lastBackgroundEventScope: ProviderBackgroundEventScope | undefined;
  private backgroundTurn: BackgroundTurn | null = null;
  private readonly backgroundInteractionScopes = new Map<string, { readonly turnId: string; sequence: number }>();
  // Message attribution follows the most recent turn, including background events from a reused query.
  private nativeQueryToken = 0;
  /** A cancelled background turn until native reports its interruption; the next turn is sent only after it. */
  private backgroundCancellation: {
    readonly queryToken: number;
    readonly settled: Promise<void>;
    readonly resolve: () => void;
  } | null = null;
  private backgroundCounter = 0;
  private queryToken = 0;
  readonly #disposal = new AsyncDisposal();
  /**
   * Native turns of cancelled requested runs whose output is dropped until their result. A persistent
   * query's failure or end under such a token still fails the run that replaced it.
   */
  private readonly cancelledQueryTokens = new Set<number>();
  private lastEncodedRequest: ClaudeEncodedExecutionRequest | null = null;
  private readonly eventNormalizer = new ClaudeExecutionEventNormalizer();
  private readonly responseOwnership = new ClaudeResponseOwnership();
  private readonly taskNotifications = new ClaudeTaskNotificationQueue();
  private readonly leaveLiveSessions: () => void;
  private nativeQuery: {
    query: Query;
    commandPublication: number;
    commandSnapshot?: SlashCommand[];
    skillNames: readonly string[];
    knownContextWindow?: { readonly model: string; readonly contextWindow: number };
  } | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: ClaudeExecutionSessionOptions = {},
  ) {
    const state = { ...(config.resumeSeed?.providerState ?? {}) };
    // Subagent history belongs to the conversation projection, not native resume state.
    // Snapshots merge their keys into that projection without deleting omitted history.
    delete state.subagentData;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: state,
      readProviderSessionId: () => this.resume.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.resume = new ClaudeResumeState(
      config.resumeSeed,
      {
        get: key => this.state.providerState[key],
        has: key => this.state.hasProviderStateValue(key),
        set: (key, value) => this.state.setProviderStateValue(key, value),
        delete: key => this.state.deleteProviderStateValue(key),
      },
      config.nativePersistence === 'disabled-if-supported',
    );
    this.encoder = new ClaudeExecutionRequestEncoder({
      host,
    });
    const resume = this.resume;
    const taskNotifications = this.taskNotifications;
    this.leaveLiveSessions = options.liveSessions?.add({
      get providerSessionId() { return resume.providerSessionId; },
      hasLiveBackgroundTaskWithin: checkpoint => taskNotifications.hasLiveBackgroundTaskWithin(checkpoint),
    }) ?? (() => undefined);
    this.interactionHandler = new ClaudeExecutionInteractionRouter({
      interactionPort: config.interactionPort,
      sessionInstanceId: this.sessionInstanceId,
      acquireInteractionScope: options => this.#acquireInteractionScope(options),
      isToolAllowed: (toolName) => {
        const allowedTools = this.lastEncodedRequest?.allowedTools ?? null;
        return allowedTools === null || allowedTools.has(toolName);
      },
      onToolBlocked: (toolUseId) => {
        this.eventNormalizer.markToolBlocked(
          toolUseId,
          this.responseOwnership.toolChannel(toolUseId) ?? this.#currentOutputChannel(),
        );
      },
    });
    this.usesPersistentQuery = config.lifecycle === 'persistent'
      || config.nativePersistence === 'disabled-if-supported';
    this.strategy = this.usesPersistentQuery
      ? new ClaudePersistentExecutionStrategy(this)
      : new ClaudeEphemeralExecutionStrategy(this);
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.#disposal.started) {
      throw new Error('Claude Code execution session is disposed');
    }
    if (this.activeRun) {
      throw new Error('Claude Code execution session already has an active run');
    }
    this.suggestionTurnId = null;

    const run = new RequestedRunChannel({
      onCancel: () => {
        if (this.activeRun === active) this.cancel();
      },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveRequestedRun = {
      run,
      abortController: new AbortController(),
      toolPolicy: request.toolPolicy,
      queryToken: ++this.queryToken,
      native: { phase: 'preparing' },
      nativeFork: false,
    };
    this.activeRun = active;
    this.state.setStatus('executing');
    this.#emitRequestedState(active);
    run.attachAbortSignal(request.signal);
    if (!run.isTerminal) void this.#startExecution(active, request);
    return run;
  }

  cancel(): void {
    this.suggestionTurnId = null;
    const active = this.activeRun;
    if (active?.native.phase === 'completing') return;
    if (!active || active.run.isTerminal) {
      if (this.backgroundTurn && !this.backgroundCancellation) {
        this.backgroundTurn.abortController.abort();
        let resolve!: () => void;
        const settled = new Promise<void>((settle) => { resolve = settle; });
        this.backgroundCancellation = { queryToken: this.backgroundTurn.queryToken, settled, resolve };
        this.state.setStatus('cancelling');
        this.#emitBackground(this.backgroundTurn, {
          type: 'session_state_changed',
          snapshot: this.getSnapshot(),
        });
        this.interactionHandler.dismissAll('cancelled');
        this.strategy.cancel(null, true);
        return;
      }
      if (this.backgroundInteractionScopes.size > 0) {
        this.interactionHandler.dismissAll('cancelled');
        this.#closeAllBackgroundInteractionScopes('provider-ended');
      }
      return;
    }
    this.state.setStatus('cancelling');
    this.#emitRequestedState(active);
    active.abortController.abort();
    const sent = handedOff(active);
    if (sent) {
      this.interactionHandler.dismissAll('cancelled');
      this.#closeAllBackgroundInteractionScopes('provider-ended');
      this.cancelledQueryTokens.add(active.queryToken);
    }
    this.strategy.cancel(active.queryToken, sent);
    if (sent) this.#finishBackgroundTurn('provider-ended');
    this.state.settleActivity(this.backgroundTurn !== null || this.backgroundInteractionScopes.size > 0);
    this.#emitRequestedState(active);
    this.#endActiveRun(active, {
      type: 'cancelled',
      reason: 'Cancelled',
    });
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    try {
      assertClaudeModelAvailable(this.host, request.configuration.model);
    } catch (error) {
      if (error instanceof ProviderModelUnavailableError) return false;
      throw error;
    }
    const active = this.activeRun;
    if (
      this.#disposal.started
      || !active
      || active.run.isTerminal
      || (active.native.phase !== 'sent' && active.native.phase !== 'accepted')
      || active.abortController.signal.aborted
      || request.signal.aborted
    ) {
      return false;
    }
    const encoded = this.encoder.encodeSteer(request);
    const message = buildClaudeSDKUserMessage(
      encoded.prompt,
      this.resume.providerSessionId ?? '',
      encoded.images,
    );
    let delivery!: ClaudeSteerDelivery;
    const acceptance = new Promise<boolean>((resolve, reject) => {
      delivery = { content: getRequestInputText(request), resolve, reject };
    });
    return this.strategy.steerTurn(message, active.queryToken, delivery) ? acceptance : false;
  }

  beginNativeHistoryCheck() { return this.taskNotifications.beginNativeHistoryCheck(); }

  blocksIdleRelease(): boolean { return this.taskNotifications.hasLiveBackgroundTask(); }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.taskNotifications.getLiveBackgroundTasks();
  }

  async stopBackgroundTask(taskId: string): Promise<void> {
    const query = this.nativeQuery?.query;
    if (this.#disposal.started || !query) throw new Error('Claude Code is not running.');
    await query.stopTask(taskId);
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    if (this.#disposal.started) {
      return () => undefined;
    }
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    return this.#disposal.run(() => this.#dispose());
  }

  async #dispose(): Promise<void> {
    if (this.activeRun?.native.phase === 'completing') {
      this.#finishCompleted(this.activeRun, 'completed');
    } else if (this.activeRun) {
      this.cancel();
    }
    this.#finishBackgroundTurn('provider-ended');
    this.#releaseBackgroundCancellation();
    this.interactionHandler.dismissAll('session-disposed');
    this.#closeAllBackgroundInteractionScopes('provider-ended');
    this.leaveLiveSessions();
    await this.strategy.dispose();
    this.state.setStatus('disposed');
    this.#emitSession({
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    });
    this.state.clearListeners();
    this.taskNotifications.reset();
    this.backgroundTurn = null;
    this.cancelledQueryTokens.clear();
  }

  async previewRewind(
    userMessageId: string,
    _assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'code-and-conversation',
  ): Promise<ChatRewindPreview> {
    if (!this.#hasRewindSeed()) {
      return {
        canRewind: false,
        error: 'No Claude Code session is available to rewind.',
      };
    }
    if (await this.#findRewindAnchor(userMessageId) === undefined) {
      return { canRewind: false, error: t('chat.rewind.targetMissing') };
    }
    if (mode === 'conversation') {
      return {
        canRewind: true,
        filesChanged: [],
      };
    }
    const query = await this.#getOrPrepareRewindQuery();
    if (!query) {
      return {
        canRewind: false,
        error: 'Claude Code rewind requires a persistent resumed session.',
      };
    }
    const result = await query.rewindFiles(userMessageId, { dryRun: true });
    return {
      canRewind: result.canRewind,
      error: result.error,
      filesChanged: result.filesChanged,
    };
  }

  async rewind(
    userMessageId: string,
    _assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'code-and-conversation',
  ): Promise<ChatRewindResult> {
    if (!this.#hasRewindSeed()) {
      return {
        canRewind: false,
        error: 'No Claude Code session is available to rewind.',
      };
    }
    const resumeAt = await this.#findRewindAnchor(userMessageId);
    if (resumeAt === undefined) return { canRewind: false, error: t('chat.rewind.targetMissing') };
    const query = mode === 'conversation'
      ? this.strategy.getRewindQuery()
      : await this.#getOrPrepareRewindQuery();
    if (mode !== 'conversation' && !query) {
      return {
        canRewind: false,
        error: 'Claude Code rewind requires a persistent resumed session.',
      };
    }
    const result = await executeClaudeRewind(userMessageId, {
      resumeAt,
      mode,
      rewindFiles: async (id, dryRun) => {
        if (!query) {
          return {
            canRewind: false,
            error: 'Claude Code rewind query is unavailable.',
          };
        }
        return await query.rewindFiles(id, { dryRun });
      },
      closePersistentQuery: () => this.strategy.cancel(null, true),
      vaultPath: this.config.workingDirectory,
      executionTarget: this.lastEncodedRequest?.executionTarget,
    });
    return result.canRewind
      ? {
        ...result,
        sessionStrategy: 'checkpoint-resume',
        resumeAtMessageId: resumeAt,
      }
      : result;
  }

  /**
   * The session entry before the prompt, null at the session's start, undefined when the session lacks
   * it. A conversation continued from earlier sessions keeps its history only through their ids, which
   * a fresh start would clear, so the start of a later session is not a rewind target.
   */
  async #findRewindAnchor(userMessageId: string): Promise<string | null | undefined> {
    const anchor = await findClaudePromptParent(
      this.config.workingDirectory, this.resume.providerSessionId!, userMessageId, this.#historyContext(),
    );
    return anchor === null && getClaudeState(this.state.providerState).previousProviderSessionIds?.length
      ? undefined
      : anchor;
  }

  /** Where Claude Code saves this session: the launched environment, else the configured one before any launch. */
  #historyContext(): ClaudeConfigDirContext {
    const environmentText = this.host.environmentText;
    return {
      config: this.host.config, environmentText,
      environment: this.lastEncodedRequest?.options.env ?? { ...process.env, ...parseEnvironmentVariables(environmentText) },
    };
  }

  assertModelAvailable(model: string): void {
    assertClaudeModelAvailable(this.host, model);
  }

  getProviderSessionId(): string | null {
    return this.resume.getNativeResumeSessionId();
  }

  bindNativeTurnInputs(inputs: ClaudeTurnInputs, queryToken: number): void {
    if (this.activeRun?.queryToken === queryToken) {
      this.activeRun.native = { phase: 'bound', inputs };
    }
  }

  markNativeTurnHandedOff(queryToken: number): void {
    const active = this.activeRun;
    if (
      active
      && active.queryToken === queryToken
      && !active.run.isTerminal
      && active.native.phase === 'bound'
    ) {
      active.native = { phase: 'sent', inputs: active.native.inputs };
    }
  }

  async handleNativeMessage(
    message: SDKMessage,
    queryToken: number,
  ): Promise<void> {
    if (this.#disposal.started) return;
    // Every main-thread reply is in the transcript, including a cancelled turn's fenced output.
    if (message.type === 'assistant' && message.parent_tool_use_id == null) this.taskNotifications.observeCheckpoint(message.uuid);
    if (message.type === 'prompt_suggestion') {
      const originatingTurnId = this.suggestionTurnId;
      this.suggestionTurnId = null;
      if (originatingTurnId && !this.activeRun
        && message.session_id === this.resume.providerSessionId
        && this.lastEncodedRequest?.options.promptSuggestions
        && decodeClaudeConfig(this.host.config).promptSuggestions
        && message.suggestion.trim()) {
        this.#emitSession({ type: 'prompt_suggestion', originatingTurnId, suggestion: message.suggestion });
      }
      return;
    }
    if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
      // Task membership belongs to the process, which outlives a cancelled turn's suppressed output.
      if (this.taskNotifications.observe(message)) this.#emitSession({ type: 'background_tasks_changed' });
      return;
    }
    if (message.type === 'system' && message.subtype === 'task_notification'
      && (this.backgroundCancellation?.queryToken === queryToken || this.cancelledQueryTokens.has(queryToken))) {
      // An interrupt kills the process's background tasks and reports them before its result. A task's end
      // belongs to the process, so it settles even though the cancelled turn's own output stays fenced.
      this.#completeTask(message, transformTaskNotification(message));
      return;
    }
    if (this.backgroundCancellation?.queryToken === queryToken) {
      if (message.type === 'result') this.#finishCancelledBackground(queryToken);
      return;
    }
    if (this.cancelledQueryTokens.has(queryToken)) {
      if (message.type === 'result') this.cancelledQueryTokens.delete(queryToken);
      return;
    }

    this.nativeQueryToken = queryToken;
    if (this.taskNotifications.observe(message)) this.#emitSession({ type: 'background_tasks_changed' });
    const active = this.activeRun;
    if (message.type === 'system' && message.subtype === 'session_state_changed') {
      // Going idle settles a run whose queued steer Claude never ran.
      if (message.state === 'idle' && active) await this.#completeIfSettled(active);
      return;
    }
    const intendedModel = this.lastEncodedRequest?.model;
    const knownWindow = this.nativeQuery?.knownContextWindow;
    const reportedContextWindow = intendedModel && knownWindow?.model === intendedModel
      ? knownWindow.contextWindow
      : undefined;
    // Completion settles the card; the native user echo marks where the model
    // actually consumed the notification (including folded queued commands).
    if (message.type === 'user' && message.parent_tool_use_id == null
      && (!message.uuid || !active?.native.inputs?.ids.includes(message.uuid))) {
      const notification = this.taskNotifications.consume(message.message.content);
      if (notification !== null) {
        this.#emitTaskNotification(notification);
        return;
      }
    }
    const replayedInputId = getReplayedUserMessageId(message);
    if (replayedInputId !== undefined) {
      // Replays acknowledge input only; they carry no output of their own.
      if (active && handedOff(active) && active.native.inputs?.ids.includes(replayedInputId)) {
        this.#ensureRequestedAccepted(active);
        this.#acceptDeliveredSteer(active, replayedInputId);
      }
      return;
    }
    const inputMatch = active?.native.inputs?.matches(message);
    const channel = this.responseOwnership.resolve(message, handedOff(active), active?.native.inputs?.ids);
    if (channel === 'requested' && isRequestedTurnEvidence(message)
      && !this.responseOwnership.hasPending('background')) {
      this.#finishBackgroundTurn('provider-ended');
    }
    // SDK 0.3.283 echoes folded notifications, but omits the synthetic user
    // message that starts an automatic turn. Publish the completions selected
    // at native init before reserving that response's transcript position.
    if (channel === 'background'
      && ((message.type === 'stream_event' && message.event.type === 'message_start')
        || message.type === 'assistant') && message.parent_tool_use_id == null) {
      this.#publishTurnNotifications();
    }
    const normalizedEvents = this.eventNormalizer.normalize(
      message,
      channel,
      {
        executionTarget: this.lastEncodedRequest?.executionTarget,
        intendedModel: this.lastEncodedRequest?.model,
        reportedContextWindow,
      },
    );
    this.responseOwnership.observe(message, channel, normalizedEvents, () => {
      const target = this.#getOutputTarget(channel);
      return target ? {
        turnId: 'run' in target ? target.run.turnId : target.turnId,
        signal: target.abortController.signal,
        toolPolicy: target.toolPolicy,
      } : undefined;
    });
    if (message.type === 'stream_event' && message.event.type === 'message_start'
      && message.parent_tool_use_id == null) {
      this.#getOutputTarget(channel);
    }
    if (
      active && handedOff(active)
      && inputMatch !== false
      && (channel === 'requested' || inputMatch === true || message.type === 'result')
      && isRequestedTurnEvidence(message)
    ) {
      this.#ensureRequestedAccepted(active);
    }
    for (const normalized of normalizedEvents) {
      if (normalized.type === 'session_init') {
        const event = normalized.event;
        this.state.bumpRevision();
        this.resume.capture(event.sessionId, this.activeRun?.nativeFork);
        this.#emitStateForCurrentTurn();
        // Init reports the mode Claudian launched with; only a different mode is a native change.
        // Echoing the launched mode could otherwise overwrite a newer selection made while Claude started.
        const permissionMode = fromClaudeSDKPermissionMode(event.permissionMode);
        if (permissionMode && event.permissionMode !== this.lastEncodedRequest?.sdkPermissionMode) {
          this.#emitPermissionModeForCurrentTurn(permissionMode);
        }
        // Native records a notification turn when it selects the notification, and its first token can follow
        // seconds later. Opening the turn at its init keeps a send in that gap from counting those writes as
        // a change made outside Claudian. Only a selected notification proves the init starts an automatic turn;
        // the notification itself is still published where the turn consumes it.
        if (channel === 'background' && !active && this.taskNotifications.hasTurnNotifications()) {
          this.#getOutputTarget(channel);
        }
        continue;
      }
      if (normalized.type === 'async_subagent_completion') {
        this.#completeTask(message, normalized.event);
        continue;
      }
      if (normalized.type === 'subagent_progress') {
        this.#emitSession({ type: 'subagent_progress', progress: normalized.event.progress });
        continue;
      }
      if (normalized.type === 'output') {
        const target = this.#getOutputTarget(channel);
        if (target) {
          this.#emitTurnOutput(target, normalized.event);
        }
        continue;
      }
      if (normalized.type === 'assistant_checkpoint') {
        const target = channel === 'requested' ? this.activeRun : this.backgroundTurn;
        if (target) target.nativeAssistantId = normalized.nativeAssistantId;
        continue;
      }
      if (normalized.type === 'native_error') {
        this.#finishBackgroundTurn('provider-ended');
        if (this.activeRun && inputMatch !== false) {
          this.#finishError(
            this.activeRun,
            new Error(normalized.message),
            normalized.code === 'provider_session_missing'
              ? normalized.providerSessionId
              : undefined,
          );
        } else {
          this.#emitSession({
            type: 'session_error',
            category: normalized.code === 'provider_session_missing'
              ? 'provider-session-missing'
              : 'provider',
            message: normalized.message,
            recoverable: true,
          });
          this.#finishBackgroundTurn('provider-ended');
        }
        return;
      }
      if (normalized.type === 'context_window') {
        if (this.nativeQuery) this.nativeQuery.knownContextWindow = {
          model: normalized.model,
          contextWindow: normalized.contextWindow,
        };
        continue;
      }
      if (normalized.type === 'result') {
        // Native API failures can use the success variant with is_error set. Report
        // only an owned turn: its synthetic assistant error may already have ended it.
        if (message.type === 'result' && message.subtype === 'success' && message.is_error) {
          const diagnostic = message.result.trim() || 'Claude Code reported an error result.';
          if (this.activeRun && handedOff(this.activeRun) && inputMatch !== false) {
            this.#finishError(this.activeRun, new Error(diagnostic));
          } else if (this.backgroundTurn) {
            this.#emitSession({ type: 'session_error', category: 'provider', message: diagnostic, recoverable: true });
            this.#finishBackgroundTurn('provider-ended');
          }
          return;
        }
        // A notification turn ends with its result even when it wrote nothing: it consumed what its init selected.
        if (message.type === 'result' && message.origin?.kind === 'task-notification') this.#publishTurnNotifications();
        this.#finishBackgroundTurn('completed');
        const active = this.activeRun;
        if (active?.native.phase === 'accepted' && inputMatch !== false && message.type === 'result') {
          active.native.lastResult = {
            turnStats: normalized.turnStats,
            succeeded: message.subtype === 'success' && !message.is_error,
          };
          // A steer Claude queued behind this result keeps the run open.
          await this.#completeIfSettled(active);
        }
      }
    }
  }

  /** Completes the run once its inputs settled after a result it owns. */
  async #completeIfSettled(active: ActiveRequestedRun): Promise<void> {
    const native = active.native;
    if (native.phase !== 'accepted' || !native.lastResult || !native.inputs.settled) return;
    const result = native.lastResult;
    active.native = { phase: 'completing', inputs: native.inputs };
    let turnStats = result.turnStats;
    if (turnStats && this.lastEncodedRequest?.options.persistSession !== false) {
      // Persisted timestamps define the rate both now and on replay. SDK result
      // duration ends later and cannot be reconstructed from every JSONL version.
      turnStats = undefined;
      const sessionId = this.resume.providerSessionId;
      if (sessionId && active.nativeAssistantId) {
        try {
          const context = await resolveClaudeHistoryContext(this.#historyContext(), this.config.workingDirectory);
          turnStats = await loadClaudeTurnStats(this.config.workingDirectory, sessionId, active.nativeAssistantId, context);
        } catch {
          // Optional history-derived statistics cannot fail a completed native turn.
        }
      }
    }
    if (this.activeRun === active && !active.run.isTerminal) {
      this.suggestionTurnId = result.succeeded && this.lastEncodedRequest?.options.promptSuggestions
        ? active.run.turnId : null;
      this.#finishCompleted(active, 'completed', turnStats);
    }
  }

  handleNativeFailure(error: unknown, queryToken: number): void {
    this.suggestionTurnId = null;
    if (this.#disposal.started) return;
    if (this.#finishCancelledBackground(queryToken)) return;
    if (this.cancelledQueryTokens.delete(queryToken)) {
      const replacement = this.activeRun;
      if (this.usesPersistentQuery && replacement && replacement.queryToken !== queryToken) {
        this.#finishError(replacement, error);
      }
      return;
    }
    if (this.backgroundInteractionScopes.size > 0) this.interactionHandler.dismissAll('native-rejected');
    this.#finishBackgroundTurn('provider-ended');
    this.#closeAllBackgroundInteractionScopes('provider-ended');
    const active = this.activeRun;
    if (active) {
      this.#finishError(active, error);
      return;
    }
    const details = classifyClaudeError(error, this.resume.providerSessionId);
    this.state.invalidate({
      reason: getClaudeInvalidationReason(details.category),
      recoverable: details.recoverable,
      message: details.message,
    });
    this.#emitSession({
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    });
    this.#emitSession({
      type: 'session_error',
      ...details,
    });
  }

  handleNativeEnd(queryToken: number): void {
    if (this.#disposal.started) return;
    if (this.#finishCancelledBackground(queryToken)) return;
    if (this.cancelledQueryTokens.delete(queryToken)) {
      const replacement = this.activeRun;
      if (this.usesPersistentQuery && replacement && replacement.queryToken !== queryToken) {
        this.#finishError(
          replacement,
          new Error('Claude Code persistent query ended unexpectedly.'),
        );
      }
      return;
    }
    const hadBackground = this.backgroundTurn !== null;
    if (this.backgroundInteractionScopes.size > 0) this.interactionHandler.dismissAll('native-rejected');
    this.#finishBackgroundTurn('provider-ended');
    this.#closeAllBackgroundInteractionScopes('provider-ended');
    const active = this.activeRun;
    if (active) {
      if (active.native.phase === 'accepted' || active.native.phase === 'completing') {
        this.#finishCompleted(active, 'provider-ended');
      } else {
        this.#finishError(
          active,
          new Error('Claude Code ended before accepting the request.'),
        );
      }
    } else if (!hadBackground) {
      this.state.invalidate({
        reason: 'transport-closed',
        recoverable: true,
        message: 'Claude Code query ended unexpectedly.',
      });
      this.#emitSession({
        type: 'session_state_changed',
        snapshot: this.getSnapshot(),
      });
      this.#emitSession({
        type: 'session_error',
        category: 'transport',
        message: 'Claude Code query ended unexpectedly.',
        recoverable: true,
      });
    }
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    return this.nativeQuery?.commandSnapshot?.map(command => ({ ...command }));
  }

  publishCommands(query: Query, { commands, skills }: ClaudeCommandUpdate): void {
    const live = this.nativeQuery;
    if (this.#disposal.started || live?.query !== query) return;
    if (skills !== undefined) live.skillNames = skills;
    const publication = ++live.commandPublication;
    const publish = (snapshot: Awaited<ReturnType<Query['supportedCommands']>>) => {
      if (this.#disposal.started || this.nativeQuery !== live || live.commandPublication !== publication) return;
      live.commandSnapshot = mapSDKCommands(snapshot, live.skillNames);
      this.#emitSession({ type: 'commands_changed' });
    };
    if (commands !== undefined) {
      publish(commands);
    } else {
      void query.supportedCommands().then(publish).catch(() => undefined);
    }
  }

  publishCatalog(query: Query): void {
    const publish = this.options.publishSessionCatalog;
    if (!publish || this.#disposal.started || this.nativeQuery?.query !== query) return;
    void query.initializationResult()
      .then((initialization) => {
        if (this.#disposal.started || this.nativeQuery?.query !== query) return;
        return publish(toClaudeRuntimeCatalog(initialization));
      })
      // Catalog write-back is best-effort and cannot disrupt execution.
      .catch(() => undefined);
  }

  releaseNativeTurnFence(queryToken: number): void {
    this.cancelledQueryTokens.delete(queryToken);
  }

  getSessionToolHandler(querySignal: AbortSignal): SessionToolCallHandler | undefined {
    if (!this.config.sessionTools) return undefined;
    return async ({ name, args, signal, meta }) => {
      const toolUseId = meta?.['claudecode/toolUseId'];
      const nativeToolUseId = typeof toolUseId === 'string' ? toolUseId : undefined;
      // Bridge manually: Obsidian and the SDK can supply different signal realms.
      const controller = new AbortController();
      const abort = () => controller.abort();
      const signals = [querySignal, signal];
      for (const source of signals) {
        if (source.aborted) abort();
        else source.addEventListener('abort', abort, { once: true });
      }
      try {
        const owner = nativeToolUseId
          ? await this.responseOwnership.waitForToolOwner(nativeToolUseId, controller.signal)
          : undefined;
        // A live background agent outlives its launching turn while keeping that turn's tool policy.
        if (owner && (!nativeToolUseId || !this.#isLiveBackgroundTool(nativeToolUseId))) {
          signals.push(owner.signal);
          if (owner.signal.aborted) abort();
          else owner.signal.addEventListener('abort', abort, { once: true });
        }
        return await invokeSessionTool(name, args, {
          port: this.config.sessionTools,
          toolPolicy: owner?.toolPolicy,
          signal: controller.signal,
        });
      } finally {
        for (const source of signals) source.removeEventListener('abort', abort);
      }
    };
  }

  handleNativeQueryOpened(query: Query): void {
    if (this.nativeQuery?.query === query) return;
    this.suggestionTurnId = null;
    this.nativeQuery = { query, commandPublication: 0, skillNames: [] };
    this.responseOwnership.clear();
    if (this.taskNotifications.reset()) this.#emitSession({ type: 'background_tasks_changed' });
  }

  handleNativeQueryClosed(query: Query, { endFollows }: { endFollows: boolean }): void {
    if (this.nativeQuery?.query !== query) return;
    this.suggestionTurnId = null;
    this.nativeQuery = null;
    // The open turn consumed what its init selected, whichever handler ends it.
    if (this.backgroundTurn) this.#publishTurnNotifications();
    // Background agents run inside the process and end with it, and native reports nothing more about them,
    // so their cards end here. Claudian closes the process deliberately unless an end or failure follows.
    // A disposing session has no consumer left to settle them; restored history ends them instead.
    if (!this.#disposal.started) {
      for (const agent of this.taskNotifications.getRunningBackgroundAgents()) {
        this.#emitTaskCompletion({
          type: 'async_subagent_completion', providerSessionId: agent.sessionId, taskId: agent.taskId,
          ...(agent.toolCallId ? { toolUseId: agent.toolCallId } : {}),
          status: endFollows ? 'error' : 'cancelled',
        });
      }
    }
    if (this.taskNotifications.reset()) this.#emitSession({ type: 'background_tasks_changed' });
    this.#emitSession({ type: 'commands_changed' });
    if (endFollows) return;
    // No result or end will arrive, so the automatic turn and any Stop of it end here.
    if (this.backgroundInteractionScopes.size > 0) this.interactionHandler.dismissAll('native-rejected');
    this.#finishBackgroundTurn('provider-ended');
    this.#closeAllBackgroundInteractionScopes('provider-ended');
    this.#releaseBackgroundCancellation();
  }

  async #startExecution(
    active: ActiveRequestedRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    try {
      const resume = this.resume.getNativeResume();
      const nativeResume = resume.fork && resume.sessionId && resume.resumeAt
        && this.options.liveSessions?.runsBackgroundWorkWithin(resume.sessionId, resume.resumeAt)
        ? { ...resume, sourceAlive: true }
        : resume;
      active.nativeFork = nativeResume.fork === true;
      const encoded = await this.encoder.encode(
        request,
        this.config,
        active.abortController,
        this.interactionHandler.canUseTool,
        nativeResume,
      );
      if (this.activeRun !== active || active.run.isTerminal) return;
      this.lastEncodedRequest = encoded;
      assertClaudeModelAvailable(this.host, request.configuration.model);
      const cancellation = this.backgroundCancellation;
      if (cancellation) {
        // Input sent before native reports the interruption would be attributed to the interrupted turn.
        await cancellation.settled;
        if (this.activeRun !== active || active.run.isTerminal) return;
      }
      await this.strategy.startTurn(encoded, active.queryToken);
    } catch (error) {
      if (this.activeRun === active && !active.run.isTerminal) {
        if (active.abortController.signal.aborted) {
          this.cancel();
        } else {
          this.#finishError(active, error);
        }
      }
    }
  }

  #currentOutputChannel(): 'requested' | 'background' {
    return this.responseOwnership.current(handedOff(this.activeRun));
  }

  /** Publishes the notifications native selected for the automatic turn at its consumption boundary. */
  #publishTurnNotifications(): void {
    for (const content of this.taskNotifications.takeTurnNotifications()) this.#emitTaskNotification(content);
  }

  #emitTaskNotification(content: string): void {
    this.#emitSession({
      type: 'task_notification', content,
      afterRequestedEvent: this.lastRequestedEventScope,
      afterBackgroundEvent: this.lastBackgroundEventScope,
    });
  }

  #getOutputTarget(channel = this.#currentOutputChannel()): ActiveRequestedRun | BackgroundTurn | null {
    if (channel === 'requested') return this.activeRun;
    if (!this.backgroundTurn) {
      this.suggestionTurnId = null;
      const background: BackgroundTurn = {
        abortController: new AbortController(),
        toolPolicy: this.lastEncodedRequest?.toolPolicy,
        queryToken: this.nativeQueryToken,
        turnId: `claude-background-${++this.backgroundCounter}`,
        sequence: 0,
      };
      this.backgroundTurn = background;
      this.state.setStatus('executing');
      this.#emitBackground(background, {
        type: 'background_turn_started',
        providerSessionId: this.resume.providerSessionId ?? undefined,
        snapshotRevision: this.state.revision,
      });
      this.#emitBackground(background, {
        type: 'session_state_changed',
        snapshot: this.getSnapshot(),
      });
    }
    return this.backgroundTurn;
  }

  #isLiveBackgroundTool(toolId: string, agentId?: string): boolean {
    if (agentId) {
      const status = this.taskNotifications.getBackgroundAgentStatus(agentId);
      if (status !== 'unknown') return status === 'live';
    }
    const seen = new Set<string>();
    for (let current: string | undefined = toolId; current && !seen.has(current); current = this.responseOwnership.toolParent(current)) {
      seen.add(current);
      const status = this.taskNotifications.getBackgroundAgentStatusForTool(current);
      if (status !== 'unknown') return status === 'live';
    }
    return false;
  }

  #openBackgroundInteractionScope(): ClaudeInteractionScope {
    const turnId = `claude-background-${++this.backgroundCounter}`;
    const scope = { turnId, sequence: 0 };
    this.backgroundInteractionScopes.set(turnId, scope);
    this.state.setStatus('executing');
    this.#emitBackground(scope, {
      type: 'background_turn_started',
      providerSessionId: this.resume.providerSessionId ?? undefined,
      snapshotRevision: this.state.revision,
      interactionOnly: true,
    }, false);
    this.#emitBackground(scope, {
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    }, false);
    return {
      owned: true,
      turnId,
      release: () => this.#closeBackgroundInteractionScope(turnId, 'completed'),
    };
  }

  #closeBackgroundInteractionScope(
    turnId: string,
    reason: ProviderBackgroundTurnCompletionReason,
  ): void {
    const scope = this.backgroundInteractionScopes.get(turnId);
    if (!scope) return;
    this.backgroundInteractionScopes.delete(turnId);
    this.state.settleActivity(
      this.activeRun !== null || this.backgroundTurn !== null || this.backgroundInteractionScopes.size > 0,
    );
    this.#emitBackground(scope, {
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    }, false);
    this.#emitBackground(scope, {
      type: 'background_turn_completed',
      providerSessionId: this.resume.providerSessionId ?? undefined,
      snapshotRevision: this.state.revision,
      reason,
    }, false);
  }

  #closeAllBackgroundInteractionScopes(reason: ProviderBackgroundTurnCompletionReason): void {
    for (const turnId of [...this.backgroundInteractionScopes.keys()]) {
      this.#closeBackgroundInteractionScope(turnId, reason);
    }
  }

  #acquireInteractionScope({
    toolUseId,
    agentId,
  }: {
    readonly toolUseId: string;
    readonly agentId?: string;
  }): ClaudeInteractionScope {
    const unowned = (): ClaudeInteractionScope => ({
      owned: false,
      interrupt: !agentId && !this.responseOwnership.toolParent(toolUseId),
    });
    if (this.#disposal.started) return unowned();
    if (this.#isLiveBackgroundTool(toolUseId, agentId)) {
      return this.#openBackgroundInteractionScope();
    }
    const owner = this.responseOwnership.toolOwner(toolUseId);
    if (owner) return owner.signal.aborted ? unowned() : { owned: true, turnId: owner.turnId };
    const channel = this.responseOwnership.toolChannel(toolUseId) ?? this.#currentOutputChannel();
    if (channel === 'requested' && this.activeRun) {
      this.#ensureRequestedAccepted(this.activeRun);
    } else if (this.activeRun && !handedOff(this.activeRun) && !this.backgroundTurn) {
      return unowned();
    }
    const target = this.#getOutputTarget(channel);
    if (!target) return unowned();
    return { owned: true, turnId: 'run' in target ? target.run.turnId : target.turnId };
  }

  #ensureRequestedAccepted(active: ActiveRequestedRun): void {
    if (active.native.phase !== 'sent' || active.run.isTerminal) return;
    active.native = { phase: 'accepted', inputs: active.native.inputs };
    const nativeUserMessageId = active.native.inputs.primaryId;
    this.#emitRequested(active, {
      type: 'turn_started',
      accepted: true,
      nativeUserMessageId,
    });
    this.#emitRequested(active, {
      type: 'user_message_started',
      nativeUserMessageId,
    });
  }

  #acceptDeliveredSteer(active: ActiveRequestedRun, nativeUserMessageId: string): void {
    if (active.run.isTerminal) return;
    const content = active.native.inputs?.deliver(nativeUserMessageId);
    if (content === undefined) return;
    this.eventNormalizer.beginUserBoundary('requested');
    this.#emitRequested(active, {
      type: 'user_message_started',
      content,
      nativeUserMessageId,
    });
  }

  #emitTurnOutput(
    target: ActiveRequestedRun | BackgroundTurn,
    event: WithoutEventScope<
      ProviderExecutionEvent | ProviderSessionEvent
    >,
  ): void {
    if ('run' in target) {
      this.#emitRequested(
        target,
        event as WithoutEventScope<ProviderExecutionEvent>,
      );
    } else {
      this.#emitBackground(
        target,
        event as WithoutEventScope<ProviderSessionEvent>,
      );
    }
  }

  #emitRequested(
    active: ActiveRequestedRun,
    event: RequestedRunEvent,
  ): void {
    const scope = active.run.emit(event);
    if (scope) this.lastRequestedEventScope = scope;
  }

  #emitBackground(
    background: { readonly turnId: string; sequence: number },
    event: WithoutEventScope<ProviderSessionEvent>,
    recordLast = true,
  ): void {
    const scope: ProviderBackgroundEventScope = {
      kind: 'background', sessionInstanceId: this.sessionInstanceId,
      turnId: background.turnId, sequence: ++background.sequence,
    };
    if (recordLast) this.lastBackgroundEventScope = scope;
    this.state.notify({
      ...event,
      scope,
    } as ProviderSessionEvent);
  }

  #emitSession(
    event: WithoutEventScope<ProviderSessionEvent>,
  ): void {
    this.state.emit(event);
  }

  #emitRequestedState(active: ActiveRequestedRun): void {
    this.#emitRequested(active, {
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    });
  }

  #emitStateForCurrentTurn(): void {
    if (this.activeRun) {
      this.#emitRequestedState(this.activeRun);
    } else if (this.backgroundTurn) {
      this.#emitBackground(this.backgroundTurn, {
        type: 'session_state_changed',
        snapshot: this.getSnapshot(),
      });
    } else {
      this.#emitSession({
        type: 'session_state_changed',
        snapshot: this.getSnapshot(),
      });
    }
  }

  #emitPermissionModeForCurrentTurn(permissionMode: ClaudePermissionMode): void {
    this.state.bumpRevision();
    const event = {
      type: 'permission_mode_changed' as const,
      permissionMode,
      snapshot: this.getSnapshot(),
    };
    if (this.activeRun) {
      this.#emitRequested(this.activeRun, event);
    } else if (this.backgroundTurn) {
      this.#emitBackground(this.backgroundTurn, event);
    } else {
      this.#emitSession(event);
    }
  }

  #finishCompleted(
    active: ActiveRequestedRun,
    reason: 'completed' | 'provider-ended',
    turnStats?: TurnStats,
  ): void {
    if (active.run.isTerminal) return;
    this.state.settleActivity(this.backgroundTurn !== null || this.backgroundInteractionScopes.size > 0);
    this.#emitRequestedState(active);
    this.#endActiveRun(active, {
      type: 'turn_completed',
      nativeAssistantId: active.nativeAssistantId,
      ...(turnStats ? { turnStats } : {}),
      reason,
    });
  }

  #finishError(
    active: ActiveRequestedRun,
    error: unknown,
    explicitMissingSessionId?: string,
  ): void {
    if (active.run.isTerminal) return;
    const details = classifyClaudeError(
      error,
      this.resume.providerSessionId,
      explicitMissingSessionId,
    );
    if (
      details.category === 'configuration'
      || details.category === 'authentication'
    ) {
      this.state.settleActivity(this.backgroundTurn !== null || this.backgroundInteractionScopes.size > 0);
    } else {
      this.state.invalidate({
        reason: getClaudeInvalidationReason(details.category),
        recoverable: details.recoverable,
        message: details.message,
      });
    }
    this.#emitRequestedState(active);
    this.#endActiveRun(active, {
      type: 'execution_error',
      ...details,
    });
  }

  #completeTask(message: SDKMessage, event: ClaudeAsyncSubagentCompletionEvent): void {
    if (!this.taskNotifications.complete(message, event.result)) return;
    this.#emitTaskCompletion(event);
  }

  #emitTaskCompletion(event: ClaudeAsyncSubagentCompletionEvent): void {
    this.#emitSession({
      type: 'async_subagent_completed',
      originatingTurnId: event.toolUseId
        ?? this.activeRun?.run.turnId
        ?? this.backgroundTurn?.turnId
        ?? event.taskId,
      subagentId: event.taskId,
      // The spawning call names the card before chat has bound the task id from its launch result.
      ...(event.toolUseId ? { toolCallId: event.toolUseId } : {}),
      status: event.status,
      result: event.result,
      providerSessionId: event.providerSessionId,
      snapshotRevision: this.state.revision,
      providerPayload: event,
    });
  }

  #finishCancelledBackground(queryToken: number): boolean {
    const cancellation = this.backgroundCancellation;
    if (cancellation?.queryToken !== queryToken) {
      // A query that ended under another token will not report the interruption.
      this.#releaseBackgroundCancellation();
      return false;
    }
    this.#releaseBackgroundCancellation();
    // A turn stopped before its first token still consumed the notifications selected at its init.
    this.#publishTurnNotifications();
    // Native interrupt records `[Request interrupted by user]` after the reply, which history replays.
    this.#finishBackgroundTurn('interrupted');
    this.#closeAllBackgroundInteractionScopes('provider-ended');
    return true;
  }

  #releaseBackgroundCancellation(): void {
    const cancellation = this.backgroundCancellation;
    this.backgroundCancellation = null;
    cancellation?.resolve();
  }

  #finishBackgroundTurn(
    reason: ProviderBackgroundTurnCompletionReason,
  ): void {
    const background = this.backgroundTurn;
    if (!background) return;
    background.abortController.abort();
    this.state.settleActivity(this.activeRun !== null || this.backgroundInteractionScopes.size > 0);
    this.#emitBackground(background, {
      type: 'session_state_changed',
      snapshot: this.getSnapshot(),
    });
    this.#emitBackground(background, {
      type: 'background_turn_completed',
      nativeAssistantId: background.nativeAssistantId,
      providerSessionId: this.resume.providerSessionId ?? undefined,
      snapshotRevision: this.state.revision,
      reason,
    });
    this.backgroundTurn = null;
    this.eventNormalizer.reset('background');
    this.responseOwnership.reset('background');
  }

  #endActiveRun(
    active: ActiveRequestedRun,
    event: RequestedRunTerminalEvent,
  ): void {
    active.abortController.abort();
    const scope = active.run.finish(event);
    if (!scope) return;
    this.lastRequestedEventScope = scope;
    active.native.inputs?.abandon();
    if (this.activeRun === active) {
      this.activeRun = null;
    }
    this.eventNormalizer.reset('requested');
    this.responseOwnership.reset('requested');
  }

  #hasRewindSeed(): boolean {
    return this.config.lifecycle === 'persistent'
      && Boolean(this.resume.providerSessionId);
  }

  async #getOrPrepareRewindQuery(): Promise<Query | null> {
    const ready = this.strategy.getRewindQuery();
    if (ready) return ready;
    if (!this.resume.providerSessionId || this.activeRun || this.#disposal.started) {
      return null;
    }
    const request = createRewindPreparationRequest();
    const abortController = new AbortController();
    const queryToken = ++this.queryToken;
    const encoded = await this.encoder.encode(
      request,
      this.config,
      abortController,
      this.interactionHandler.canUseTool,
      this.resume.getNativeResume(),
    );
    this.lastEncodedRequest = encoded;
    return await this.strategy.ensureReadyForRewind(encoded, queryToken);
  }
}

function isRequestedTurnEvidence(message: SDKMessage): boolean {
  return message.type === 'user'
    || message.type === 'assistant'
    || message.type === 'stream_event'
    || message.type === 'result';
}


/** Rewind preparation never sends a turn; the next turn restarts the query with its own instructions if they differ. */
function createRewindPreparationRequest(): ProviderExecutionRequest {
  return {
    input: [],
    configuration: {
      systemInstructions: { kind: 'main-agent', instructions: '' },
    },
    toolPolicy: { kind: 'provider-default' },
    signal: new AbortController().signal,
  };
}
