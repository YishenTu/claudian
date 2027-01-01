import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import { SESSION_TOOL_ROUTE_HEADER, type SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { createWSLSessionToolRelay } from '@/core/session-tools/WSLSessionToolRelay';
import { isSessionTool } from '@/core/tools/toolNames';
import { t } from '@/i18n/i18n';
import {
  type ACPContentBlock,
  type ACPCreateElicitationRequest,
  type ACPCreateElicitationResponse,
  ACPInteractionController,
  type ACPMCPServer,
  ACPNativeOwnerSlot,
  type ACPNewSessionResponse,
  type ACPNormalizedUpdate,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPResumeSessionResponse,
  type ACPSessionConfigOption,
  type ACPSessionModelState,
  type ACPSessionNotification,
  allowACPPermission,
  buildACPUsageInfo,
  CANCELLED_ACP_PERMISSION_RESPONSE,
  normalizeACPAvailableCommands,
} from '@/providers/acp';
import { AsyncDisposal } from '@/utils/AsyncDisposal';

import {
  type ChatRewindMode,
  type ChatRewindPreview,
  type ChatRewindResult,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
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
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { SlashCommand, TurnStats } from '../../../core/types';
import { filterAntigravityCommands } from '../commands/AntigravityCommandCatalog';
import { type AntigravityNativeStore, resolveAntigravityNativeStore } from '../history/AntigravityHistoryEnvironment';
import {
  encodeAntigravityPromptId,
  parseAntigravityPromptId,
  parseAntigravityStepId,
  readAntigravityLatestStep,
  resolveAntigravityForkInheritance,
} from '../history/AntigravityHistoryStore';
import {
  antigravityTurnStats,
  hasAntigravityCheckpoint,
  isAntigravityTerminalError,
  readAntigravityToolOutput,
  readAntigravityTurnTiming,
} from '../history/AntigravitySessionSteps';
import {
  ANTIGRAVITY_MODE_CONFIG_ID,
  ANTIGRAVITY_MODEL_CONFIG_ID,
  ANTIGRAVITY_REASONING_CONFIG_ID,
  type AntigravityModel,
  decodeAntigravityModelId,
  readAntigravityConfigValue,
  readAntigravitySessionModels,
  readAntigravityThinkingLevels,
} from '../models';
import { mapAntigravityToolCallPaths } from '../normalization/antigravityNativePaths';
import {
  antigravityPermissionWarning,
  createAntigravityToolStreamAdapter,
  normalizeAntigravityToolName,
  presentAntigravityUpdate,
} from '../normalization/antigravityToolNormalization';
import {
  resolveAntigravityNativeMode,
  shouldAutoApproveAntigravityPermission,
} from '../permissionModes';
import { ANTIGRAVITY_INLINE_EDIT_TOOLS, prepareAntigravityAgentFile } from '../runtime/AntigravityAgentFiles';
import { type AntigravityExecutionContext, resolveAntigravityExecutionContext } from '../runtime/AntigravityExecutionContext';
import { deleteAntigravitySession } from '../runtime/AntigravitySessionCleanup';
import { type AntigravityForkSource, type AntigravityInheritedHistory, parseAntigravityProviderState } from '../types';
import { ANTIGRAVITY_REPLY_OUTPUT_KINDS, AntigravityBackgroundTurn } from './AntigravityBackgroundTurn';
import { ANTIGRAVITY_ACP_ARGS, AntigravityNativeConnection } from './AntigravityNativeConnection';
import { AntigravityQuestionRouter } from './AntigravityQuestionRouter';

export interface AntigravityLiveModelSink {
  mergeLiveModels(models: AntigravityModel[], defaultModelId: string | null): Promise<unknown>;
}

export interface AntigravityExecutionSessionOptions {
  /** Forks a native session after the turn containing `step`; the workspace owns the process that does it. */
  readonly forkSession?: (sourceSessionId: string, step: string) => Promise<string>;
  readonly modelSink?: AntigravityLiveModelSink;
}

/**
 * Where a fork that drops the next prompt would cut, for the native session it belongs to: the latest step agy
 * reported, or null before the session's first prompt. Unknown (no record) once a run ends without reporting one.
 */
interface PromptAnchor {
  readonly previousStep: string | null;
  readonly sessionId: string;
}

/** What agy does on its own between runs. */
type LateWork =
  | { readonly phase: 'idle' }
  /**
   * agy is replying on its own. The turn keeps the updates it receives until the reply settles, even after a new run
   * starts: agy finishes that reply before it answers the new prompt.
   */
  | { readonly phase: 'replying'; readonly turn: AntigravityBackgroundTurn }
  /**
   * After a Stop, until agy starts a new call: the cancel ended every call agy had started (background tasks and
   * subagents included), and agy reports those after the cancelled prompt settles, possibly once the next run has
   * begun. An update for a call the current run has not seen therefore belongs to the stopped turn and is dropped.
   */
  | { readonly phase: 'stopped' };

/** What decides agy's approvals: the run's tool policy and permission mode. */
interface ApprovalPolicy {
  readonly permissionMode: ProviderExecutionRequest['configuration']['permissionMode'];
  readonly toolPolicy: ProviderExecutionRequest['toolPolicy'];
}

interface PendingSteer {
  applied: boolean;
  readonly text: string;
}

/** Each steer can hand control back to the prompt it tried to replace. */
interface PromptRecord {
  readonly response: Promise<ACPPromptResponse>;
  readonly previous?: PromptRecord;
  /** Superseded prompts settle when agy hands their turn to the next one. */
  settled: boolean;
}

interface PromptChain {
  readonly phase: 'prompting';
  latest: PromptRecord;
}

interface ActiveExecution {
  readonly abortController: AbortController;
  /** Preparing touches the process. A prompt additionally gives cancellation a native response to join. */
  native: { phase: 'waiting' | 'preparing' } | PromptChain;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  readonly steers: PendingSteer[];
  /** The prompt's rewind id (see `encodeAntigravityPromptId`), bound when agy accepts the turn. */
  promptId?: string;
  /** The latest model call this run streamed (`step-<index>`): its fork point. */
  lastStep?: string;
  /** A checkpoint invalidates the last usage report until another model call reports its context. */
  checkpoint?: { readonly priorUsage: ACPRequestedTurn['contextUsage'] };
  /** Tool calls this run has streamed; see `presentAntigravityUpdate`. */
  readonly toolCallIds: Set<string>;
  readonly turn: ACPRequestedTurn;
}

/** The session ready for prompting in this process. */
interface LoadedNativeSession {
  readonly models: ACPSessionModelState | null | undefined;
  readonly sessionId: string;
  /** Main-agent prompt in effect; undefined for auxiliary sessions, whose prompt is their custom agent body. */
  readonly systemPromptAppend: string | undefined;
}

/** Only for session/new: the agent the new session is created under; undefined `agentName` is agy's default agent. */
interface NativeCreation {
  readonly agentName: string | undefined;
}

interface NativeOwner {
  /** Latest filtered `available_commands_update` per native session; it can precede session capture. */
  readonly commandsBySession: Map<string, SlashCommand[]>;
  configOptions: ACPSessionConfigOption[];
  state: { phase: 'initializing' | 'ready' } | { phase: 'loaded'; session: LoadedNativeSession };
  /** Agent selected by this process (`--agent`), checked only when creating a native session. */
  readonly creationAgentName?: string;
  readonly context: AntigravityExecutionContext;
  readonly native: AntigravityNativeConnection;
  /** The store this process writes, as a host path; null where it cannot be located. */
  readonly store: AntigravityNativeStore | null;
  /** Daemon commands (`run_command` with `IsDaemon`) still running in this process, by tool call id. */
  readonly daemons: Set<string>;
  unsubscribe: () => void;
}

const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
/** Bounds `session/close` before a shutdown, which also runs after agy failed to settle a cancel. */
const CLOSE_TIMEOUT_MS = 2_000;

/** A daemon command runs from its launch until agy reports it completed or failed, on exit or Stop. */
function trackDaemon(daemons: Set<string>, update: ACPSessionNotification['update']): void {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
  const ended = update.status === 'completed' || update.status === 'failed';
  if (ended) daemons.delete(update.toolCallId);
  else if ((update.rawInput as { IsDaemon?: unknown } | null | undefined)?.IsDaemon === true) daemons.add(update.toolCallId);
}

// The default agent retains Antigravity's built-in prompt. Scope the append to the host workflows it replaces.
const CHAT_APPEND_PREFIX = `<claudian_overrides>
You are running inside Claudian in Obsidian. For these workflows, follow the Claudian instructions below in place of Antigravity’s defaults.
- Use Claudian’s identity, interface and controls. Do not recommend Antigravity slash commands.
- Save artifacts as ordinary vault files following Claudian’s conventions. Skip Antigravity’s artifact storage and metadata. Keep scratch files outside the vault.
- Use Obsidian wikilinks for vault files and embeds for images.
- Follow Claudian’s delegation, messaging and scheduling guidance.
</claudian_overrides>`;

const PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

export class AntigravityExecutionSession implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  readonly providerId = 'antigravity' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  /** Main-agent sessions only: what agy does on its own between runs. */
  private lateWork: LateWork = { phase: 'idle' };
  /** The policy of the latest run whose prompt reached agy: agy runs under that run's configuration, so it decides approvals between runs. */
  private latestPolicy: ApprovalPolicy | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private readonly disposal = new AsyncDisposal();
  /** See `PromptAnchor`; null while unknown. */
  private promptAnchor: PromptAnchor | null = null;
  private readonly nativeSlot = new ACPNativeOwnerSlot<NativeOwner>(async (owner, wasCurrent) => {
    if (wasCurrent) {
      owner.unsubscribe();
      this.#closeBackground('interrupted');
    }
    // agy's process exit leaves its daemon commands running, orphaned; closing the session stops them.
    const sessionId = owner.state.phase === 'loaded' ? owner.state.session.sessionId : undefined;
    if (sessionId && owner.native.isAlive()) await settleWithin(owner.native.closeSession(sessionId), CLOSE_TIMEOUT_MS);
    await owner.native.shutdown();
  });
  private providerSessionId: string | undefined;
  /**
   * Native sessions this session created and must not leave behind, by id, each with the launch context whose store
   * holds it: settings can change before disposal. Null when agy keeps them.
   */
  private readonly discardedSessions: Map<string, AntigravityExecutionContext> | null;
  private sessionToolRoute: Promise<SessionToolRoute> | null = null;
  private readonly interactionController: ACPInteractionController;
  private readonly questionRouter: AntigravityQuestionRouter;
  private readonly state: SessionSnapshotState;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: AntigravityExecutionSessionOptions = {},
  ) {
    const providerState = parseAntigravityProviderState(config.resumeSeed?.providerState);
    // A fork already exists natively; it is resumed like a saved session.
    this.providerSessionId = config.resumeSeed?.providerSessionId ?? providerState.forkSessionId;
    this.discardedSessions = config.nativePersistence === 'disabled-if-supported'
      || (config.nativePersistence === 'provider-default' && config.lifecycle === 'ephemeral')
      ? new Map() : null;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: { ...providerState },
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.interactionController = new ACPInteractionController({
      describePermissionOption: antigravityPermissionWarning,
      getTurnId: () => this.#interactionTurnId(),
      interactionPort: config.interactionPort,
      presentPermission: request => {
        const name = normalizeAntigravityToolName(readNativeToolName(request) ?? request.toolCall.title ?? 'tool', request.toolCall.rawInput);
        return { description: request.toolCall.title || name, toolName: name };
      },
      sessionInstanceId: this.sessionInstanceId,
    });
    this.questionRouter = new AntigravityQuestionRouter(
      config.interactionPort,
      this.sessionInstanceId,
      () => this.#interactionTurnId(),
      () => this.providerSessionId,
    );
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposal.started) throw new Error('Antigravity execution session is disposed.');
    if (this.active) throw new Error('Antigravity execution session is already executing.');
    const run = new RequestedRunChannel({
      onCancel: source => { void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled'); },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveExecution = {
      abortController: new AbortController(),
      native: { phase: 'waiting' },
      request,
      run,
      steers: [],
      toolCallIds: new Set(),
      turn: new ACPRequestedTurn({
        // agy echoes no prompt; the run names it before sending.
        nativeUserMessageId: () => active.promptId,
        run,
        toolStreamAdapter: createAntigravityToolStreamAdapter(toolCallId => this.questionRouter.takeAnswers(toolCallId)),
      }),
    };
    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#performExecution(active);
    return run;
  }

  /** Cancels the active run, or else stops what agy is doing on its own between runs. */
  cancel(): void {
    if (this.active) {
      this.active.run.cancel();
      return;
    }
    const sessionId = this.providerSessionId;
    if (this.lateWork.phase !== 'replying' || !sessionId) return;
    // agy's cancel stops its own reply and the background tasks and subagents behind it.
    this.nativeSlot.current?.native.cancel(sessionId);
    this.#closeBackground('interrupted', 'stopped');
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const sessionId = this.providerSessionId;
    const commands = sessionId ? this.nativeSlot.current?.commandsBySession.get(sessionId) : undefined;
    return commands?.map(command => ({ ...command }));
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  /** Releasing the idle session would end agy's process, and the work it is still doing with it. */
  blocksIdleRelease(): boolean {
    const owner = this.nativeSlot.current;
    // A dead process's daemons are orphaned; release cannot end them.
    return this.lateWork.phase === 'replying' || (!!owner?.native.isAlive() && owner.daemons.size > 0);
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    return this.disposal.run(async () => {
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        await this.nativeSlot.shutdown();
      } finally {
        const route = await this.sessionToolRoute?.catch(() => null);
        route?.dispose();
        this.interactionController.dispose();
        this.questionRouter.dismissAll('session-disposed');
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
        await Promise.all([...this.discardedSessions ?? []].map(([sessionId, context]) => deleteAntigravitySession(context, sessionId)));
      }
    });
  }

  /**
   * agy steers by accepting another prompt during a running turn: the earlier prompt request
   * resolves at once and the turn continues under the new one. The steer is accepted when that
   * earlier prompt settles, or when the turn it joined completes; it was definitely not handed
   * off only if agy rejects it while the earlier prompt is still running.
   */
  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    const active = this.active;
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    if (
      !active || this.#isCancellationRequested(active) || request.signal.aborted
      || active.native.phase !== 'prompting' || owner?.state.phase !== 'loaded'
      || !sessionId || owner.state.session.sessionId !== sessionId
    ) return false;
    const chain = active.native;
    const previous = chain.latest;
    const steer: PendingSteer = { applied: false, text: getInputText(request) };
    active.steers.push(steer);
    chain.latest = this.#sendPrompt(owner.native, sessionId, buildPromptBlocks(request), previous);
    const ownPrompt = chain.latest.response;
    // agy echoes no steer; it answers the prompt it takes over once the steer joins the turn.
    const pending = new Promise<never>(() => {});
    const handedOff = previous.response.then(
      response => (response.stopReason === 'cancelled' ? pending : 'handoff' as const),
      () => pending,
    );
    try {
      const ownRejection = ownPrompt.then(() => pending);
      const outcome = await Promise.race([handedOff, ownRejection, this.#waitForLatestPrompt(chain)]);
      if (outcome === 'handoff') {
        this.#applySteer(active, steer);
        return true;
      }
      if (outcome.stopReason === 'cancelled' && !steer.applied) {
        throw new Error('The Antigravity turn was cancelled before the steer was confirmed.');
      }
      return true;
    } catch (error) {
      const rejectedBeforeHandoff = !steer.applied && !previous.settled
        && await ownPrompt.then(() => false, () => true);
      if (!rejectedBeforeHandoff) throw error;
      active.steers.splice(active.steers.indexOf(steer), 1);
      return false;
    }
  }

  async previewRewind(userMessageId: string, _assistantMessageId: string | undefined, mode: ChatRewindMode = 'conversation'): Promise<ChatRewindPreview> {
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    return parseAntigravityPromptId(userMessageId) ? { canRewind: true } : { canRewind: false, error: t('chat.rewind.targetMissing') };
  }

  /**
   * agy has no rewind, so the conversation continues in a fork that ends before the prompt (agy forks after the turn
   * containing the step before it); before the first prompt it starts over. The abandoned session stays in agy's
   * list, and closing it stops background commands still running there.
   */
  async rewind(userMessageId: string, _assistantMessageId: string | undefined, mode: ChatRewindMode = 'conversation'): Promise<ChatRewindResult> {
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    const target = parseAntigravityPromptId(userMessageId);
    if (!target) return { canRewind: false, error: t('chat.rewind.targetMissing') };
    if (this.#isBusy()) return { canRewind: false, error: t('chat.rewind.busy') };
    const sessionId = this.providerSessionId;
    if (target.previousStep === null) {
      return { canRewind: true, resumeAtMessageId: null, sessionStrategy: 'checkpoint-resume' };
    }
    const step = parseAntigravityStepId(target.previousStep)!;
    const { forkSource, inheritedHistory: inherited = [] } = this.#providerState();
    const forkSession = this.options.forkSession;
    const store = await this.#resolveNativeStore();
    const inheritedHistory = store && (sessionId || forkSource)
      ? await resolveAntigravityForkInheritance(store.root, sessionId ?? null, inherited, step)
      : null;
    if (!inheritedHistory) return { canRewind: false, error: t('chat.fork.errorHistoryUnavailable') };
    if (!sessionId && forkSource) {
      // A fork not yet created natively starts at the earlier step instead.
      if (this.#isBusy() || this.providerSessionId) return { canRewind: false, error: t('chat.rewind.busy') };
      this.state.setProviderStateValue('forkSource', { resumeAt: target.previousStep, sessionId: forkSource.sessionId });
      this.state.setProviderStateValue('inheritedHistory', inheritedHistory);
      this.#updateSnapshot('idle');
      this.#emitCurrentSnapshot();
      return { canRewind: true, sessionStrategy: 'preserve-provider-session' };
    }
    if (!sessionId || !forkSession) return { canRewind: false, error: t('chat.fork.errorHistoryUnavailable') };
    const forkSessionId = await forkSession(sessionId, target.previousStep);
    if (this.#isBusy() || this.providerSessionId !== sessionId) return { canRewind: false, error: t('chat.rewind.busy') };
    await this.nativeSlot.shutdown();
    this.providerSessionId = forkSessionId;
    this.state.setProviderStateValue('inheritedHistory', inheritedHistory);
    for (const key of ['forkSessionId', 'historySessionId'] as const) {
      if (key in this.state.providerState) this.state.deleteProviderStateValue(key);
    }
    this.promptAnchor = { previousStep: target.previousStep, sessionId: forkSessionId };
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
    return { canRewind: true, sessionStrategy: 'preserve-provider-session' };
  }

  async #performExecution(active: ActiveExecution): Promise<void> {
    let unsubscribeClose: (() => void) | undefined;
    try {
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;
      const compact = parseCompactCommand(getInputText(active.request));
      active.native = { phase: 'preparing' };
      const owner = await this.#ensureSession(active);
      if (this.#isCancellationRequested(active)) return;
      await this.#applyConfiguration(owner, active);
      if (this.#isCancellationRequested(active)) return;
      // agy finishes its own reply before it answers a prompt; holding the prompt until that reply settles keeps a
      // fast answer from joining the reply's turn. A pending approval in the reply holds it too, as it holds agy.
      const late = this.#backgroundTurn();
      if (late) {
        await whenAborted(AbortSignal.any([late.signal, active.abortController.signal]));
        if (this.#isCancellationRequested(active)) return;
      }
      const sessionId = this.providerSessionId!;
      const previousStep = await this.#readPromptAnchor(owner, sessionId);
      if (this.#isCancellationRequested(active)) return;
      active.turn.beginLiveOutput();
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = owner.native.onClose(error => reject(new Error('Antigravity transport closed', { cause: error })));
      });
      const blocks = compact
        ? [{ text: `/compact${compact.instructions ? ` ${compact.instructions}` : ''}`, type: 'text' as const }]
        : buildPromptBlocks(active.request);
      // agy's own reply to an earlier run keeps that run's policy until this prompt reaches agy.
      this.latestPolicy = approvalPolicyOf(active.request);
      if (previousStep !== undefined) active.promptId = encodeAntigravityPromptId(previousStep);
      // Until a fork receives a prompt it has no steps of its own; history needs its fork id to fork it until then.
      if ('forkSessionId' in this.state.providerState) this.state.deleteProviderStateValue('forkSessionId');
      const startedAt = Date.now();
      const original = this.#sendPrompt(owner.native, sessionId, blocks);
      const chain: PromptChain = { phase: 'prompting', latest: original };
      active.native = chain;
      // Consumers treat the first user boundary as the turn's own input; only later ones mark steers.
      active.run.emit({ content: getInputText(active.request), type: 'user_message_started' });
      const response = await Promise.race([closed, this.#waitForLatestPrompt(chain)]);
      if (this.#isCancellationRequested(active)) return;
      // Completion confirms steers whose handoff it raced, so they still need their boundary.
      if (response.stopReason !== 'cancelled') {
        for (const steer of active.steers) this.#applySteer(active, steer);
      }
      const last = parseAntigravityStepId(active.lastStep ?? '');
      // agy returns end_turn even for a terminal warning, with usage if the model already streamed output.
      if (response.stopReason === 'end_turn' && owner.store && last !== null
        && isAntigravityTerminalError(owner.store.root, sessionId, last)) {
        this.#failRecoverable(active, new Error(t('chat.antigravityTurnFailed')), 'provider');
        return;
      }
      // A steer's response confirms neither the original /compact nor usage for the whole run.
      const finishedOriginal = response.stopReason === 'end_turn' && chain.latest === original;
      let turnStats: TurnStats | undefined;
      if (finishedOriginal && compact) {
        // With instructions, agy can stream a reply after the checkpoint in the same prompt.
        if (!active.checkpoint) this.#markCompacted(active);
      } else if (finishedOriginal && response.usage) {
        const elapsed = Date.now() - startedAt;
        const timing = owner.store && last !== null ? readAntigravityTurnTiming(owner.store.root, sessionId, last) : undefined;
        turnStats = antigravityTurnStats(response.usage.outputTokens, timing, elapsed, response.usage.thoughtTokens ?? undefined);
      }
      this.#finishCompleted(active, response, turnStats);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;
      this.#failRecoverable(active, error);
    } finally {
      unsubscribeClose?.();
      // Answers whose tool result never arrived have no consumer once the run ends; a later run owns its own.
      if (!this.active || this.active === active) this.questionRouter.clearAnswers();
    }
  }

  #sendPrompt(
    native: AntigravityNativeConnection,
    sessionId: string,
    prompt: ACPContentBlock[],
    previous?: PromptRecord,
  ): PromptRecord {
    const response = native.prompt({ prompt, sessionId });
    const record: PromptRecord = { previous, response, settled: false };
    const markSettled = () => { record.settled = true; };
    response.then(markSettled, markSettled);
    return record;
  }

  /**
   * Resolves with the response of whichever prompt is latest when it settles. A steer prompt rejected while the
   * prompt it would take over is still running was never handed off, so completion follows that prompt again.
   */
  async #waitForLatestPrompt(chain: PromptChain): Promise<ACPPromptResponse> {
    for (;;) {
      const prompt = chain.latest;
      try {
        const response = await prompt.response;
        if (prompt === chain.latest) return response;
      } catch (error) {
        if (prompt !== chain.latest) continue;
        if (!prompt.previous || prompt.previous.settled) throw error;
        chain.latest = prompt.previous;
      }
    }
  }

  /** Without `creation`, any live process can resume an existing session; creation needs the matching agent. */
  async #ensureNative(active: ActiveExecution, creation?: NativeCreation): Promise<NativeOwner> {
    const started = await this.nativeSlot.ensure(
      owner => owner.state.phase !== 'initializing' && owner.native.isAlive() && (!creation || owner.creationAgentName === creation.agentName),
      () => this.#startNative(active, creation?.agentName),
    );
    this.#throwIfCancellationRequested(active);
    return started;
  }

  async #startNative(active: ActiveExecution, creationAgentName: string | undefined): Promise<NativeOwner> {
    const previous = this.nativeSlot.current;
    if (previous) await this.nativeSlot.detach(previous);
    const args = [
      ...ANTIGRAVITY_ACP_ARGS,
      ...(creationAgentName ? ['--agent', creationAgentName] : []),
    ];
    const context = await resolveAntigravityExecutionContext(this.host, this.config.workingDirectory);
    const launch = buildTargetLaunchSpec({ ...context, args });
    const store = await resolveAntigravityNativeStore({
      environment: context.env, environmentText: this.host.environmentText, hostPlatform: process.platform, vaultPath: context.hostCwd,
    }, context.target);
    // A run cancelled during CLI lookup must not spawn a process that cancellation then waits on.
    this.#throwIfCancellationRequested(active);
    if (context.target.method === 'wsl' && !store) {
      throw new Error('Could not determine the Antigravity WSL session store. Check the Linux HOME and shell startup.');
    }
    const native = new AntigravityNativeConnection({
      createElicitation: request => this.#handleElicitation(request),
      launch,
      requestPermission: request => this.#handlePermission({
        ...request, toolCall: mapAntigravityToolCallPaths(request.toolCall, store?.pathMapper),
      }),
      version: this.host.clientVersion ?? '0.0.0',
    });
    const owner: NativeOwner = {
      commandsBySession: new Map(),
      configOptions: [],
      daemons: new Set(),
      state: { phase: 'initializing' },
      context,
      creationAgentName,
      native,
      store,
      unsubscribe: () => {},
    };
    this.nativeSlot.install(owner);
    try {
      const unsubscribeNotifications = native.onNotification(notification => {
        if (this.#isCurrentOwner(owner)) this.#handleNotification(owner, notification);
      });
      // agy can exit between runs, ending its own reply with it.
      const unsubscribeClose = native.onClose(() => {
        if (!this.#isCurrentOwner(owner)) return;
        this.#closeBackground('interrupted');
      });
      owner.unsubscribe = () => {
        unsubscribeNotifications();
        unsubscribeClose();
      };
      await native.initialize();
      if (this.disposal.started || !this.#isCurrentOwner(owner)) throw new AntigravityExecutionCancellationError();
      owner.state = { phase: 'ready' };
      return owner;
    } catch (error) {
      await this.nativeSlot.detach(owner).catch(() => undefined);
      throw error;
    }
  }

  async #ensureSession(active: ActiveExecution): Promise<NativeOwner> {
    const instructions = active.request.configuration.systemInstructions;
    const prompt = active.request.toolPolicy.kind === 'passive'
      ? `${instructions.instructions}\n\n${PASSIVE_TOOL_INSTRUCTION}` : instructions.instructions;
    // Main chat runs on agy's default agent; its prompt is a resume-only append, which agy does not store and each
    // resume replaces, so every resume delivers the current text. Auxiliary sessions keep tool-restricted custom agents.
    const systemPromptAppend = instructions.kind === 'main-agent' ? `${CHAT_APPEND_PREFIX}\n\n${prompt}` : undefined;
    const forkSource = this.providerSessionId ? undefined : this.#providerState().forkSource;
    let owner: NativeOwner;
    if (this.providerSessionId) {
      // The saved session owns its agent. Restoration must not require or inspect any agent file.
      owner = await this.#ensureNative(active);
      const loaded = owner.state.phase === 'loaded' ? owner.state.session : null;
      if (loaded?.sessionId === this.providerSessionId && loaded.systemPromptAppend === systemPromptAppend) return owner;
    } else if (instructions.kind === 'main-agent' || forkSource) {
      owner = await this.#ensureNative(active, { agentName: undefined });
    } else {
      const name = `claudian-${instructions.purpose}`;
      const tools = instructions.purpose === 'inline-edit' ? ANTIGRAVITY_INLINE_EDIT_TOOLS : [];
      await prepareAntigravityAgentFile(this.config.workingDirectory, name, prompt, tools);
      this.#throwIfCancellationRequested(active);
      owner = await this.#ensureNative(active, { agentName: name });
    }
    const mcpServers = await this.#getMCPServers();
    this.#throwIfCancellationRequested(active);
    const request = { cwd: owner.native.launch.targetCwd, mcpServers };
    if (forkSource) {
      const inheritedHistory = await this.#readForkEnd(owner, forkSource);
      this.#throwIfCancellationRequested(active);
      // This process never loaded the source, so it forks the source as agy last stored it.
      const forkSessionId = await owner.native.forkAfterStep(forkSource.sessionId, forkSource.resumeAt);
      this.discardedSessions?.set(forkSessionId, owner.context);
      this.#captureSessionId(forkSessionId);
      this.state.deleteProviderStateValue('forkSource');
      if (inheritedHistory) this.state.setProviderStateValue('inheritedHistory', inheritedHistory);
      this.#emitCurrentSnapshot();
      this.#throwIfCancellationRequested(active);
    }
    let sessionId = this.providerSessionId;
    let created: ACPNewSessionResponse | undefined;
    if (!sessionId) {
      created = await owner.native.newSession(request);
      sessionId = created.sessionId;
      this.discardedSessions?.set(sessionId, owner.context);
      // Publish the recoverable locator before MCP readiness, including when cancellation won the race.
      this.#captureSessionId(sessionId);
      this.promptAnchor = { previousStep: null, sessionId };
      this.#emitCurrentSnapshot();
      this.#throwIfCancellationRequested(active);
    }
    // Creation already loads an auxiliary agent's body and tools. Only a main append or custom MCP setup needs a resume.
    let response: ACPResumeSessionResponse | undefined = created;
    if (!response || systemPromptAppend !== undefined || mcpServers.length > 0) {
      try {
        response = await owner.native.resumeSession({
          ...request,
          sessionId,
          ...(systemPromptAppend === undefined ? {} : { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } }),
        });
      } catch (error) {
        if (created) throw new AntigravitySessionPreparationError(error);
        throw error;
      }
    }
    this.#throwIfCancellationRequested(active);
    sessionId = response.sessionId ?? sessionId;
    this.#captureSessionId(sessionId);
    owner.state = {
      phase: 'loaded',
      session: { sessionId, systemPromptAppend, models: response.models },
    };
    this.#adoptConfigOptions(owner, response.configOptions, response.models);
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    return owner;
  }

  /**
   * A fork that ends with its source's latest turn ends wherever the source does when it is created, possibly after
   * steps agy added since the fork was chosen; a fork cut at a prompt cannot move.
   */
  async #readForkEnd(owner: NativeOwner, forkSource: AntigravityForkSource): Promise<AntigravityInheritedHistory[] | null> {
    const inherited = this.#providerState().inheritedHistory ?? [];
    const step = parseAntigravityStepId(forkSource.resumeAt);
    if (!owner.store || step === null || inherited.at(-1)?.sessionId !== forkSource.sessionId) return null;
    return resolveAntigravityForkInheritance(owner.store.root, forkSource.sessionId, inherited.slice(0, -1), step)
      .catch(() => null);
  }

  /** The fork point before the next prompt (see `PromptAnchor`); undefined when neither agy nor its store tells. */
  async #readPromptAnchor(owner: NativeOwner, sessionId: string): Promise<string | null | undefined> {
    const known = this.promptAnchor;
    if (known?.sessionId === sessionId) return known.previousStep;
    if (!owner.store) return undefined;
    const previousStep = await readAntigravityLatestStep(owner.store.root, sessionId, this.#providerState().inheritedHistory ?? [])
      .catch(() => null);
    if (previousStep === null) return undefined;
    // A step agy reported meanwhile is newer than the stored transcript.
    if (this.promptAnchor?.sessionId === sessionId) return this.promptAnchor.previousStep;
    this.promptAnchor = { previousStep, sessionId };
    return previousStep;
  }

  async #resolveNativeStore(): Promise<AntigravityNativeStore | null> {
    const loaded = this.nativeSlot.current?.store;
    if (loaded) return loaded;
    const context = await resolveAntigravityExecutionContext(this.host, this.config.workingDirectory);
    return resolveAntigravityNativeStore({
      environment: context.env, environmentText: this.host.environmentText, hostPlatform: process.platform, vaultPath: context.hostCwd,
    }, context.target);
  }

  /** A run or agy's own reply is still writing to the session. */
  #isBusy(): boolean {
    return this.disposal.started || !!this.active || this.lateWork.phase === 'replying';
  }

  #providerState() {
    return parseAntigravityProviderState(this.state.providerState);
  }

  #captureSessionId(sessionId: string): void {
    this.providerSessionId = sessionId;
    if ('historySessionId' in this.state.providerState) this.state.deleteProviderStateValue('historySessionId');
  }

  async #applyConfiguration(owner: NativeOwner, active: ActiveExecution): Promise<void> {
    const sessionId = this.providerSessionId!;
    const { configuration } = active.request;
    const rawModel = configuration.model ? decodeAntigravityModelId(configuration.model) : null;
    const reasoning = configuration.reasoning?.trim();
    if (rawModel && rawModel !== readAntigravityConfigValue(owner.configOptions, ANTIGRAVITY_MODEL_CONFIG_ID)) {
      const { models } = readAntigravitySessionModels(
        owner.configOptions, owner.state.phase === 'loaded' ? owner.state.session.models : undefined,
      );
      const selected = models.find(model => model.rawId === rawModel);
      if (models.length > 0 && !selected) {
        throw new Error(`Antigravity model "${rawModel}" is not available in this session.`);
      }
      const variant = reasoning && selected?.reasoningEfforts.some(effort => effort.value === reasoning);
      await this.#setConfigOption(owner, active, sessionId, ANTIGRAVITY_MODEL_CONFIG_ID, variant ? `${rawModel}-${reasoning}` : rawModel);
    }
    // agy offers no thinking level for fixed-effort models (GPT-OSS runs at medium).
    const efforts = readAntigravityThinkingLevels(owner.configOptions);
    if (reasoning && efforts.length > 0) {
      if (!efforts.some(effort => effort.value === reasoning)) {
        throw new Error(`Antigravity does not support thinking level "${reasoning}".`);
      }
      await this.#setConfigOption(owner, active, sessionId, ANTIGRAVITY_REASONING_CONFIG_ID, reasoning);
    }
    await this.#setConfigOption(
      owner, active, sessionId, ANTIGRAVITY_MODE_CONFIG_ID, resolveAntigravityNativeMode(configuration.permissionMode),
    );
  }

  async #setConfigOption(
    owner: NativeOwner,
    active: ActiveExecution,
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    if (readAntigravityConfigValue(owner.configOptions, configId) === value) return;
    const response = await owner.native.setConfigOption({ configId, sessionId, value });
    this.#throwIfCancellationRequested(active);
    this.#adoptConfigOptions(owner, response.configOptions);
  }

  /** Only session/new and resume responses carry the full model list (`sessionModels`), so only they report it. */
  #adoptConfigOptions(
    owner: NativeOwner,
    configOptions: ACPSessionConfigOption[] | null | undefined,
    sessionModels?: ACPSessionModelState | null,
  ): void {
    if (!configOptions?.length) return;
    owner.configOptions = configOptions;
    if (!sessionModels) return;
    const { currentModelId, models } = readAntigravitySessionModels(configOptions, sessionModels);
    if (models.length > 0) {
      void this.options.modelSink?.mergeLiveModels(models, currentModelId).catch(() => undefined);
    }
  }

  async #getMCPServers(): Promise<ACPMCPServer[]> {
    if (!this.config.sessionTools) return [];
    this.sessionToolRoute ??= this.host.sessionToolEndpoint.registerMCPRoute(call => {
      // Capture ownership before dispatch: a pending call must never adopt a later turn. A call agy makes in its own
      // reply belongs to the background turn, under the configuration agy last ran with.
      const background = this.#backgroundTurn();
      const active = this.active;
      const owner = background
        ? { signal: background.signal, toolPolicy: this.latestPolicy?.toolPolicy }
        : active ? { signal: active.abortController.signal, toolPolicy: active.request.toolPolicy } : null;
      const result = invokeSessionTool(call.name, call.args, {
        port: this.config.sessionTools,
        signal: owner ? AbortSignal.any([owner.signal, call.signal]) : AbortSignal.abort(),
        toolPolicy: owner?.toolPolicy,
      });
      return background ? background.holdForRequest(result) : result;
    }).then(route => {
      if (this.disposal.started) {
        route.dispose();
        throw new AntigravityExecutionCancellationError();
      }
      return route;
    }).catch(error => {
      this.sessionToolRoute = null;
      throw error;
    });
    const route = await this.sessionToolRoute;
    const launch = this.nativeSlot.current?.native.launch;
    if (launch?.target.method === 'wsl') {
      // Linux cannot reach the host loopback under WSL's default NAT; Windows interop relays MCP over stdio instead.
      const relay = await createWSLSessionToolRelay({
        env: launch.env, hostCwd: launch.spawnCwd, mode: 'mcp', route, target: launch.target,
      });
      return [{
        args: relay.args,
        command: relay.command,
        env: Object.entries(relay.env).map(([name, value]) => ({ name, value })),
        name: SESSION_TOOL_MCP_SERVER_NAME,
      }];
    }
    return [{
      headers: [{ name: SESSION_TOOL_ROUTE_HEADER, value: route.routeId }],
      name: SESSION_TOOL_MCP_SERVER_NAME,
      type: 'http',
      url: route.url,
    }];
  }

  #handlePermission(request: ACPRequestPermissionRequest): Promise<ACPRequestPermissionResponse> {
    if (request.sessionId !== this.providerSessionId) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    const background = this.#backgroundFor(request.sessionId);
    if (background) {
      // Fail closed: approvals between runs follow the configuration agy last ran under.
      if (!this.latestPolicy) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
      return background.holdForRequest(this.#decidePermission(request, this.latestPolicy, background.signal)).then(response => {
        if (!grantsPermission(request, response)) background.toolDenied(request.toolCall.toolCallId);
        return response;
      });
    }
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    return this.#decidePermission(request, approvalPolicyOf(active.request), active.abortController.signal);
  }

  #decidePermission(
    request: ACPRequestPermissionRequest,
    { permissionMode, toolPolicy }: ApprovalPolicy,
    signal: AbortSignal,
  ): Promise<ACPRequestPermissionResponse> {
    const toolName = normalizeAntigravityToolName(readNativeToolName(request) ?? request.toolCall.title ?? '', request.toolCall.rawInput);
    const policy = toolPolicy.kind;
    if (policy === 'passive') return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    if (policy === 'read-only') {
      return Promise.resolve(readNativeToolName(request) === 'run_command'
        ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    if (isSessionTool(toolName)) {
      return Promise.resolve(this.config.sessionTools ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    if (shouldAutoApproveAntigravityPermission(permissionMode)) {
      return Promise.resolve(allowACPPermission(request.options));
    }
    return this.interactionController.requestPermission(request, signal);
  }

  #handleElicitation(request: ACPCreateElicitationRequest): Promise<ACPCreateElicitationResponse> {
    const background = this.#backgroundFor(request.sessionId);
    if (background) return background.holdForRequest(this.questionRouter.handle(request, background.signal));
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve({ action: 'cancel' });
    return this.questionRouter.handle(request, active.abortController.signal);
  }

  #handleNotification(owner: NativeOwner, notification: ACPSessionNotification): void {
    if (notification.update.sessionUpdate === 'available_commands_update') {
      owner.commandsBySession.set(
        notification.sessionId,
        filterAntigravityCommands(normalizeACPAvailableCommands(notification.update.availableCommands)),
      );
      if (notification.sessionId === this.providerSessionId) this.state.emit({ type: 'commands_changed' });
      return;
    }
    if (notification.sessionId !== this.providerSessionId) return;
    const step = readStepMessageId(notification.update);
    if (step) this.promptAnchor = { previousStep: step, sessionId: notification.sessionId };
    const reported = withoutStepMessageId(notification.update);
    trackDaemon(owner.daemons, reported);
    // agy fails a subagent's call after 60 seconds without an answer but never cancels its approval request.
    if (reported.sessionUpdate === 'tool_call_update' && (reported.status === 'failed' || reported.status === 'completed')) {
      this.interactionController.dismissToolCall(reported.toolCallId);
    }
    let update = (reported.sessionUpdate === 'tool_call' || reported.sessionUpdate === 'tool_call_update'
      ? mapAntigravityToolCallPaths(reported, owner.store?.pathMapper)
      : reported) as ACPSessionNotification['update'] & { name?: unknown };
    switch (update.sessionUpdate) {
      // Claudian emits its own user boundaries and owns conversation titles.
      case 'user_message_chunk':
      case 'session_info_update':
        return;
      default:
        break;
    }
    if (this.lateWork.phase === 'stopped') {
      if (update.sessionUpdate === 'tool_call_update' && !this.active?.toolCallIds.has(update.toolCallId)) return;
      // Only a call a live run accepts is new; one announced while the Stop was under way is among those it ended.
      const active = this.active;
      if (update.sessionUpdate === 'tool_call' && active && !this.#isCancellationRequested(active)) this.lateWork = { phase: 'idle' };
    }
    if (owner.store && update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
      && !update.content?.length && update.rawOutput == null
      && (update.name === 'search_web' || update.name === 'manage_task' || update.name === 'run_workflow')) {
      const text = readAntigravityToolOutput(owner.store.root, notification.sessionId, update.toolCallId, update.name);
      if (text) update = { ...update, content: [{ type: 'content', content: { type: 'text', text } }] };
    }
    const background = this.#backgroundFor(notification.sessionId, ANTIGRAVITY_REPLY_OUTPUT_KINDS.has(update.sessionUpdate));
    let metadata: ACPNormalizedUpdate | undefined;
    if (background) {
      metadata = background.handleUpdate(update, step);
    } else {
      const active = this.active;
      if (!active || this.#isCancellationRequested(active)) return;
      if (step && step !== active.lastStep) {
        // ACP has no checkpoint event. A new reply step bounds the gap since the last streamed call.
        if (owner.store && active.turn.acceptingLiveOutput) {
          const previous = active.lastStep ?? (active.promptId ? parseAntigravityPromptId(active.promptId)?.previousStep : undefined);
          const after = previous === null ? -1 : parseAntigravityStepId(previous ?? '');
          const before = parseAntigravityStepId(step);
          if (after !== null && before !== null && hasAntigravityCheckpoint(owner.store.root, notification.sessionId, after, before)) {
            this.#markCompacted(active);
          }
        }
        active.lastStep = step;
      }
      metadata = active.turn.handleUpdate(presentAntigravityUpdate(active.toolCallIds, update));
    }
    if (metadata?.type === 'config_options') this.#adoptConfigOptions(owner, metadata.configOptions);
  }

  #applySteer(active: ActiveExecution, steer: PendingSteer): void {
    if (steer.applied) return;
    steer.applied = true;
    // agy recorded the steer after the latest step it reported, so that step no longer cuts before the next prompt.
    this.promptAnchor = null;
    active.run.emit({ content: steer.text, type: 'user_message_started' });
  }

  /**
   * The open background turn, or, when `open` is set, a new one for main-agent work agy starts while no run is active.
   * Auxiliary sessions never have one: their policies depend on Claudian denying what agy asks outside a run.
   */
  #backgroundFor(sessionId: string, open = true): AntigravityBackgroundTurn | null {
    const current = this.#backgroundTurn();
    if (current || !open || this.active || this.disposal.started || sessionId !== this.providerSessionId) return current;
    const state = this.nativeSlot.current?.state;
    if (state?.phase !== 'loaded' || state.session.systemPromptAppend === undefined) return null;
    const background = new AntigravityBackgroundTurn({
      notify: event => this.state.notify(event),
      onSettled: () => this.#closeBackground('completed'),
      providerSessionId: this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
      takeAnswers: toolCallId => this.questionRouter.takeAnswers(toolCallId),
    });
    this.lateWork = { phase: 'replying', turn: background };
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    return background;
  }

  #closeBackground(reason: 'completed' | 'interrupted', next: 'idle' | 'stopped' = 'idle'): void {
    const background = this.#backgroundTurn();
    if (!background) return;
    this.lateWork = { phase: next };
    background.close(reason);
    // A run holding its prompt for this reply keeps the session executing.
    if (this.active || this.disposal.started) return;
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
  }

  #backgroundTurn(): AntigravityBackgroundTurn | null {
    return this.lateWork.phase === 'replying' ? this.lateWork.turn : null;
  }

  #interactionTurnId(): string | null {
    return this.#backgroundTurn()?.turnId ?? this.active?.run.turnId ?? null;
  }

  #markCompacted(active: ActiveExecution): void {
    active.turn.accept();
    active.checkpoint = { priorUsage: active.turn.contextUsage };
    active.run.emit({ type: 'context_compacted' });
  }

  #finishCompleted(active: ActiveExecution, response: ACPPromptResponse, turnStats?: TurnStats): void {
    // A successful response proves acceptance even when agy streamed no output for it.
    active.turn.accept();
    if (response.usage) {
      const model = active.request.configuration.model
        ? decodeAntigravityModelId(active.request.configuration.model) ?? undefined
        : undefined;
      // The response sums all calls. Only a usage_update after the checkpoint measures the new context.
      const contextUsage = active.turn.contextUsage;
      const used = contextUsage === active.checkpoint?.priorUsage ? 0 : contextUsage?.used ?? 0;
      const usage = buildACPUsageInfo({
        contextWindow: { size: contextUsage?.size ?? 0, used },
        model,
        promptUsage: response.usage,
      });
      if (usage) active.run.emit({ type: 'usage_updated', usage });
    }
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      ...(active.lastStep ? { nativeAssistantId: active.lastStep } : {}),
      ...(turnStats ? { turnStats } : {}),
      providerPayload: response,
      reason: response.stopReason === 'max_tokens' ? 'max-tokens' : response.stopReason === 'end_turn' ? 'completed' : 'provider-ended',
      type: 'turn_completed',
    });
  }

  #failRecoverable(active: ActiveExecution, error: unknown, category: ReturnType<typeof classifyError> | 'provider' = classifyError(error)): void {
    const message = describeError(error);
    this.#updateSnapshot('invalidated', {
      message,
      reason: category === 'provider-session-missing'
        ? 'provider-session-missing'
        : category === 'transport' ? 'transport-closed' : 'provider-error',
      recoverable: true,
    });
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      category,
      message,
      recoverable: true,
      type: 'execution_error',
    });
  }

  async #cancelRun(run: RequestedRunChannel, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.#updateSnapshot('cancelling');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    // agy's cancel also stops what it was doing between prompts.
    this.#closeBackground('interrupted');
    this.interactionController.dismissAll('cancelled');
    this.questionRouter.dismissAll('cancelled');
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    this.cancellationFlight = (async () => {
      try {
        const latest = active.native.phase === 'prompting' ? active.native.latest.response : null;
        if (owner && sessionId && latest) {
          // agy reports the calls its cancel ended after the prompt settles; they belong to this turn.
          this.lateWork = { phase: 'stopped' };
          owner.native.cancel(sessionId);
          // agy settles a cancelled prompt at once; a process that does not is replaced.
          const settled = await settleWithin(latest, CANCEL_SETTLE_TIMEOUT_MS);
          if (!settled) await this.nativeSlot.shutdown();
          // An answered prompt reached agy, even one cancelled before any output (agy echoes no prompt).
          else if (await latest.then(() => true, () => false)) active.turn.accept();
        } else if (active.native.phase !== 'waiting') {
          // Startup, resume or configuration was interrupted; its native outcome is unknown.
          await this.nativeSlot.shutdown();
        }
      } catch {
        // Teardown failure cannot replace the already-requested cancellation terminal.
      } finally {
        if (!this.disposal.started) {
          this.#updateSnapshot('idle');
          this.#emitCurrentSnapshot();
        }
        this.#endRun(active, { reason, type: 'cancelled' });
      }
    })().finally(() => { this.cancellationFlight = null; });
    return this.cancellationFlight;
  }

  /** The one way a run ends: its terminal event, its turn's disposal, and release of the session slot. */
  #endRun(active: ActiveExecution, terminal: Parameters<RequestedRunChannel['finish']>[0]): void {
    // A prompt agy recorded without reporting a step moves the cut past what this session last saw.
    if (!active.lastStep && active.native.phase === 'prompting') this.promptAnchor = null;
    active.run.finish(terminal);
    active.turn.dispose();
    if (this.active === active) this.active = null;
  }

  #isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposal.started || active.run.isCancellationRequested || this.active !== active || active.run.isTerminal;
  }

  #throwIfCancellationRequested(active: ActiveExecution): void {
    if (this.#isCancellationRequested(active)) throw new AntigravityExecutionCancellationError();
  }

  #isCurrentOwner(owner: NativeOwner): boolean {
    return !this.disposal.started && this.nativeSlot.isCurrent(owner);
  }

  #updateSnapshot(status: ProviderSessionStatus, invalidation?: ProviderSessionInvalidation): void {
    if (status === 'invalidated') this.state.invalidate(invalidation!);
    else this.state.setStatus(status);
  }

  #emitCurrentSnapshot(): void {
    const active = this.active;
    const event = { snapshot: this.state.getSnapshot(), type: 'session_state_changed' as const };
    if (active && !active.run.isTerminal) {
      active.run.emit(event);
      return;
    }
    this.state.emit(event);
  }
}

class AntigravitySessionPreparationError extends Error {
  constructor(cause: unknown) {
    super(`Could not prepare the new Antigravity session: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

class AntigravityExecutionCancellationError extends Error {
  constructor() {
    super('Antigravity execution was cancelled.');
    this.name = 'AntigravityExecutionCancellationError';
  }
}

/**
 * agy keys each model call's chunks by its transcript step (`step-<index>`), while a turn, and agy's own reply after
 * it, is one reply however many model calls it makes; the shared normalizer would start a message per id.
 */
function withoutStepMessageId(update: ACPSessionNotification['update']): ACPSessionNotification['update'] {
  if (!readStepMessageId(update)) return update;
  const { messageId: _step, ...rest } = update as Extract<ACPSessionNotification['update'], { messageId?: unknown }>;
  return rest;
}

/** A forkable step: agy forks after the turn that contains it. */
function readStepMessageId(update: ACPSessionNotification['update']): string | undefined {
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') return undefined;
  return update.messageId?.trim() || undefined;
}

function readNativeToolName(request: ACPRequestPermissionRequest): string | undefined {
  const name = (request.toolCall as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
}

function approvalPolicyOf(request: ProviderExecutionRequest): ApprovalPolicy {
  return { permissionMode: request.configuration.permissionMode, toolPolicy: request.toolPolicy };
}

function grantsPermission(request: ACPRequestPermissionRequest, response: ACPRequestPermissionResponse): boolean {
  const { outcome } = response;
  return outcome.outcome === 'selected'
    && request.options.some(option => option.optionId === outcome.optionId && option.kind.startsWith('allow'));
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function buildPromptBlocks(request: ProviderExecutionRequest): ACPContentBlock[] {
  const blocks: ACPContentBlock[] = [];
  const text = appendExecutionContext(getInputText(request), request.context);
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ data: block.image.data, mimeType: block.image.mediaType, type: 'image' });
    }
  }
  return blocks;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: number | undefined;
  const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /auth|sign[ -]?in|log[ -]?in|credential/i.test(message)
    ? `${message}\nSign in by running \`agy acp --login\` in a terminal.`
    : message;
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  if (error instanceof AntigravitySessionPreparationError) return 'unknown';
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (/auth|sign[ -]?in|log[ -]?in|credential/.test(message)) return 'authentication';
  if (message.includes('failed to read session')
    || (message.includes('session') && (message.includes('not found') || message.includes('missing')))) {
    return 'provider-session-missing';
  }
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  if (message.includes('model') || message.includes('thinking level') || message.includes('config')) return 'configuration';
  return 'unknown';
}
