import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import { parseEnvironmentVariables } from '@/core/process/env';
import { resolveExecutionTargetAsync } from '@/core/process/execution-target/ExecutionTargetResolver';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import {
  buildContextFromHistory,
  getHistoryImages,
} from '@/core/prompt/historyContext';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { buildRecoveryPrompt } from '@/core/prompt/recoveryPrompt';
import { t } from '@/i18n/i18n';

import {
  type ConversationBranchRecoveryRequest,
  type ConversationBranchRequest,
  type ConversationBranchResult,
  type ConversationBranchState,
  type ProviderBackgroundEventScope,
  type ProviderBackgroundOutputEvent,
  type ProviderBackgroundTask,
  type ProviderBackgroundTurnCompletionReason,
  type ProviderExecutionErrorCategory,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  type ProviderToolPolicy,
  RequestedRunChannel,
  type RequestedRunEvent,
  type RequestedRunTerminalEvent,
  SessionSnapshotState,
  type SteerableExecutionSession,
  type WithoutEventScope,
} from '../../../core/execution';
import { ProviderModelUnavailableError } from '../../../core/providers/models/ProviderModelUnavailableError';
import type { ProviderRuntimeHost, ProviderSelectionDefaults } from '../../../core/providers/ProviderRuntimeHost';
import type {
  ChatMessage,
  StreamChunk,
  TurnStats,
} from '../../../core/types';
import {
  decodePiConfig,
  type PiProviderSettings,
} from '../config';
import { PiConversationHistoryService } from '../history/PiConversationHistoryService';
import { PiHistoryContextResolver } from '../history/PiHistoryContextResolver';
import {
  isPiSessionPathReference,
  resolvePiSessionFileHint,
} from '../history/PiHistoryPathResolver';
import {
  correlatePiUserMessages,
  type createPiForkSessionFile,
  findPiReplyCheckpointId,
  followPiLeafAppends,
  getPiConversationBranches,
  getPiTurnStats,
  parsePiSessionContent,
  readPiSessionEntries,
  resolvePiActivePath,
  resolvePiTreeCursor,
  type rollbackCreatedPiForkSessionFile,
} from '../history/PiHistoryStore';
import {
  clampPiThinkingLevel,
  decodePiModelId,
  findPiModel,
  getPiSupportedThinkingLevels,
} from '../models';
import {
  createPiEventNormalizationState,
  getPiTerminalErrorMessage,
  isPiDisplayedCustomMessageStart,
  normalizePiRPCEvent,
  type PiEventNormalizationState,
  settlePiUnrunStreamedTools,
} from '../normalization/piEventNormalization';
import { PiPeepsSubagents } from '../normalization/PiPeepsSubagents';
import { buildPiUsageInfo } from '../runtime/buildPiUsageInfo';
import type { PiExtensionUIRenderer } from '../runtime/PiExtensionUIBridge';
import {
  buildPiLaunchSpec,
  type PiLaunchSpec,
} from '../runtime/PiLaunchSpecBuilder';
import { assertPiModelAvailable } from '../runtime/PiModelAvailability';
import { buildPiSetModelPayload } from '../runtime/PiRPCPayloads';
import { type PiRPCRecord, PiRPCResponseError } from '../runtime/PiRPCTransport';
import { piHostPath, piTargetPath, resolvePiReportedPath, samePiTargetPath } from '../runtime/piTargetPaths';
import {
  getPiState,
  type PiProviderState,
  type PiTreeCursor,
} from '../types';
import {
  type PiExecutionKernel,
  type PiExecutionKernelFactory,
} from './PiExecutionKernel';

interface PiExecutionSessionOptions {
  readonly createForkSessionFile: typeof createPiForkSessionFile;
  readonly createKernel: PiExecutionKernelFactory;
  readonly extensionUiRenderer: PiExtensionUIRenderer | null;
  readonly rollbackForkSessionFile: typeof rollbackCreatedPiForkSessionFile;
}


interface EncodedPiRequest {
  readonly input:
    | { readonly kind: 'compact'; readonly instructions: string }
    | { readonly kind: 'prompt'; readonly text: string; readonly images: PiPromptImage[] };
  readonly launchSpec: PiLaunchSpec;
  readonly model: string;
  readonly thinkingLevel: string | null;
  /** The user's explicit level, which Pi's native model must also support. */
  readonly explicitThinkingLevel: string | null;
}

interface PiPromptImage {
  readonly data: string;
  readonly mimeType: string;
  readonly type: 'image';
}

/**
 * `preflight` until the prompt or compact request is sent; `dispatched` while native work may
 * continue; `ended` once the run ended without a retry but before settlement (a later agent_start
 * reopens it); `settled` once native settlement was observed, after which a later agent_start
 * belongs to someone else.
 */
type ActiveRunPhase = 'preflight' | 'dispatched' | 'ended' | 'settled';

function hasRunEnded(active: ActiveRun): boolean {
  return active.phase === 'ended';
}

/** Native work sent for this request may still be running. */
function isUnsettledDispatch(active: ActiveRun): boolean {
  return active.phase === 'dispatched' || active.phase === 'ended';
}

interface ActiveRun {
  readonly toolPolicy: ProviderToolPolicy;
  readonly sessionToolController: AbortController;
  readonly abortController: AbortController;
  readonly inputText: string;
  readonly run: RequestedRunChannel;
  /**
   * Output Pi reports before admitting the prompt, such as preflight compaction, waits for admission.
   * Independent of `phase`: a dispatched or ended run can still await Pi's admission.
   */
  admission: { kind: 'pending'; held: StreamChunk[] } | { kind: 'accepted' };
  assistantStarted: boolean;
  phase: ActiveRunPhase;
  nativeAssistantId?: string;
  turnStats?: TurnStats;
  nativeUserMessageId?: string;
  pendingTerminalError: Error | null;
  /** A native run began for this request; a handled command may never start one. */
  runStarted: boolean;
  /** The latest assistant message ended without calling tools. */
  answered: boolean;
  /** Native timestamp of that message, which identifies its persisted entry. */
  answerTimestamp?: unknown;
  /** The turn ended at its answer while the native run continued in the background. */
  endedAtAnswer: boolean;
  /** This run launched the current process, which therefore holds no earlier work. */
  launchedKernel: boolean;
  /**
   * Pi queued the prompt behind other work and has not delivered it yet. Independent of `runStarted`:
   * a run of that other work, with no background turn open, reaches this request while the prompt waits.
   */
  promptQueued: boolean;
  nativeCheckpointId?: string;
  terminalSignal: Deferred<void>;
}

/** A native Pi run nobody requested, such as an extension's `sendMessage({ triggerTurn })`. */
interface BackgroundTurn {
  readonly turnId: string;
  readonly normalization: PiEventNormalizationState;
  /** Resolves once completion is published. */
  readonly completed: Deferred<void>;
  sequence: number;
  assistantStarted: boolean;
  /** The latest assistant message ended without calling tools. */
  answered: boolean;
  nativeAssistantId?: string;
  pendingTerminalError: string | null;
  cancelTimer: number | null;
  cancelling: boolean;
}

type TurnTarget = ActiveRun | BackgroundTurn;

/** How the current Pi process ends a native run; null until the process reveals it. */
type PiSettlementSignal = 'agent_settled' | 'agent_end';

const BACKGROUND_ABORT_GRACE_MS = 10_000;
const BACKGROUND_TASK_STOP_TIMEOUT_MS = 10_000;

interface Deferred<T> {
  readonly promise: Promise<T>;
  reject(error: Error): void;
  resolve(value: T): void;
}

const PI_NATIVE_PROVIDER_STATE_KEYS = [
  'treeCursor',
  'treeSelections',
  'sessionId',
  'sessionFile',
  'leafEntryId',
  'parentSession',
  'forkSource',
  'forkSourceSessionFile',
] as const satisfies readonly (keyof PiProviderState)[];

export class PiExecutionSession
implements ProviderExecutionSession, SteerableExecutionSession {
  readonly providerId = 'pi' as const;
  private readonly historyContextResolver = new PiHistoryContextResolver();
  readonly sessionInstanceId = randomUUID();

  private activeRun: ActiveRun | null = null;
  #backgroundTurn: BackgroundTurn | null = null;
  #backgroundCounter = 0;
  /** Settled background turns still syncing native state before they publish completion. */
  readonly #settlingBackgroundTurns = new Set<BackgroundTurn>();
  /** Peeps child answers arrive as later custom messages, outside the turn that started the work. */
  readonly #peeps = new PiPeepsSubagents();
  /** The Peeps background-task list as last published. */
  #tasks: { readonly list: readonly ProviderBackgroundTask[]; readonly key: string } = { list: [], key: '[]' };
  /** Pi before 1.0 answers prompts without a disposition and never sends agent_settled. */
  #kernelSettlement: PiSettlementSignal | null = null;
  #kernelModel: string | null = null;
  // A recreated session can recover its cursor, but cannot attest a prior caller's move.
  private branchMutationConfirmed = false;
  private disposalPromise: Promise<void> | null = null;
  private disposed = false;
  private forkMaterializationFlight: Promise<void> | null = null;
  private kernel: PiExecutionKernel | null = null;
  private kernelGeneration = 0;
  private readonly kernelSessionTargets = new Set<string>();
  private kernelResumeValidationTarget: string | null = null;
  /** A kernel resumed by session target has not yet been aligned with the shown turn leaf. */
  #alignResumedLeaf = false;
  private lifecycleError: Error | null = null;
  private normalizationState: PiEventNormalizationState =
    createPiEventNormalizationState();
  private nativeConversationContextEstablished: boolean;
  private providerSessionId: string | null;
  private readonly state: SessionSnapshotState;
  private resumeSeedNeedsValidation: boolean;
  private readonly runFlights = new Set<Promise<void>>();
  private shutdownPromise: Promise<void> | null = null;
  /** A stopped run's native abort, until Pi settles it or the process is fenced. Separate from
   * `shutdownPromise`: an abort in place keeps the process. */
  private stopPromise: Promise<void> | null = null;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: PiExecutionSessionOptions,
  ) {
    const rawState = isRecord(config.resumeSeed?.providerState)
      ? cloneRecord(config.resumeSeed.providerState)
      : {};
    const state = getPiState(rawState);
    const providerSessionId = state.sessionId
      ?? config.resumeSeed?.providerSessionId
      ?? null;
    const nativePersistenceDisabled = config.lifecycle === 'ephemeral'
      || config.nativePersistence === 'disabled-if-supported';
    this.providerSessionId = nativePersistenceDisabled
      ? null
      : providerSessionId;
    this.nativeConversationContextEstablished = !nativePersistenceDisabled
      && Boolean(state.sessionId || state.sessionFile || providerSessionId);
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: {
        ...rawState,
        ...(!nativePersistenceDisabled && providerSessionId
          ? { sessionId: providerSessionId }
          : {}),
      },
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.resumeSeedNeedsValidation = !nativePersistenceDisabled
      && !state.forkSource
      && Boolean(state.sessionFile || providerSessionId);
    if (nativePersistenceDisabled) {
      this.#removeNativeProviderState();
    }
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) {
      throw new Error('Pi execution session is disposed');
    }
    if (this.lifecycleError) {
      throw new Error('Pi execution session cleanup failed and requires disposal.');
    }
    if (this.activeRun) {
      throw new Error('Pi execution session already has an active run');
    }

    const active = this.#createActiveRun(request);
    this.activeRun = active;
    this.normalizationState = createPiEventNormalizationState();
    this.state.setStatus('executing');
    this.#emitRequestedState(active);
    active.run.attachAbortSignal(request.signal);
    if (!active.run.isTerminal) {
      const runFlight = this.run(active, request);
      this.runFlights.add(runFlight);
      runFlight.then(
        () => this.runFlights.delete(runFlight),
        () => this.runFlights.delete(runFlight),
      );
    }
    return active.run;
  }

  async getConversationBranches(messages: readonly ChatMessage[] = []): Promise<ConversationBranchState> {
    // Cancellation closes its event stream before Pi has settled the stopped turn.
    await this.stopPromise;
    await this.shutdownPromise;
    const state = getPiState(this.state.providerState);
    if (!state.sessionFile) return { branches: {}, userMessageIds: {} };
    const parsed = await readPiSessionEntries(state.sessionFile);
    const cursor = state.treeCursor ? resolvePiTreeCursor(parsed.entries, state.treeCursor) : undefined;
    const nativeMessages = parsePiSessionContent(parsed, {
      includeBranches: false,
      ...(cursor ? { leafEntryId: cursor.leafId, requireLeafEntryId: true } : {}),
    });
    return {
      branches: getPiConversationBranches(parsed.entries),
      userMessageIds: correlatePiUserMessages(messages, nativeMessages),
    };
  }

  navigateConversationBranch(request: ConversationBranchRequest): Promise<ConversationBranchResult> {
    return this.#runBranchOperation(request);
  }

  reconcileConversationBranch(request: ConversationBranchRecoveryRequest): Promise<ConversationBranchResult> {
    return this.#runBranchOperation(request);
  }

  async #runBranchOperation(request: ConversationBranchRequest | ConversationBranchRecoveryRequest): Promise<ConversationBranchResult> {
    if (this.disposed || this.activeRun || this.#hasBackgroundWork() || this.lifecycleError || request.signal?.aborted || this.#shouldDisableNativePersistence()) {
      throw new Error('Pi conversation is unavailable for branching.');
    }
    if ('userMessageId' in request) this.branchMutationConfirmed = false;
    const executionRequest: ProviderExecutionRequest = {
      input: [], configuration: request.configuration,
      toolPolicy: { kind: 'provider-default' }, signal: request.signal ?? new AbortController().signal,
    };
    const active = this.#createActiveRun(executionRequest);
    // Control operations have no requested turn consumer.
    void active.terminalSignal.promise.catch(() => undefined);
    this.activeRun = active;
    active.run.attachAbortSignal(executionRequest.signal);
    this.state.setStatus('executing');
    const flight = this.#navigateBranch(active, executionRequest, request).catch((error: unknown): ConversationBranchResult => ({
      status: 'recovery-required', error: String(error),
    }));
    const tracked = flight.then(() => undefined);
    this.runFlights.add(tracked);
    try { return await flight; }
    finally {
      this.runFlights.delete(tracked);
      void tracked.catch(() => undefined);
      active.run.close();
      if (this.activeRun === active) this.activeRun = null;
      if (!this.disposed) this.state.settleActivity(this.#hasBackgroundWork());
    }
  }

  async #navigateBranch(
    active: ActiveRun,
    executionRequest: ProviderExecutionRequest,
    request: ConversationBranchRequest | ConversationBranchRecoveryRequest,
  ): Promise<ConversationBranchResult> {
    const encoded = await this.#encodeRequest(active, executionRequest);
    await this.#ensureKernel(encoded.launchSpec, active);
    await this.#validateKernelResume(active.abortController.signal);
    await this.#restoreTreeCursor(active.abortController.signal);
    if (!this.isActive(active) || !this.kernel) throw new Error('Pi navigation was cancelled.');
    const state = getPiState(this.state.providerState);
    if (!state.sessionFile || !state.sessionId) throw new Error('Pi session is missing.');
    if (!('userMessageId' in request)) {
      const history = await this.#readBranchHistory(encoded.model, active.abortController.signal);
      return this.branchMutationConfirmed ? history : { ...history, status: 'cancelled' };
    }
    const parsed = await readPiSessionEntries(state.sessionFile);
    const branches = getPiConversationBranches(parsed.entries);
    if (!branches[request.userMessageId]) throw new Error('Pi prompt is missing.');
    const current = await this.#treeRequest({ operation: 'inspect' }, active.abortController.signal);
    const oldLeaf = current.leafId;
    const oldPath = oldLeaf === null ? [] : resolvePiActivePath(parsed.entries, oldLeaf);
    if (!oldPath.some(entry => entry.id === request.userMessageId)) throw new Error('Pi prompt is no longer on the active branch.');
    const selections = { ...state.treeSelections };
    const oldCursor = state.treeCursor?.leafId === oldLeaf
      ? state.treeCursor : { targetId: oldLeaf!, leafId: oldLeaf, appendId: parsed.entries.at(-1)?.id };
    for (const entry of oldPath) {
      if (entry.id && entry.message?.role === 'user') selections[entry.id] = oldCursor;
    }
    let cursor: PiTreeCursor;
    if (request.branchMessageId) {
      const target = request.branchMessageId;
      if (!branches[request.userMessageId].includes(target)) throw new Error('Pi branch is not an alternative to this prompt.');
      const descendants = new Set([target]);
      for (const entry of parsed.entries) {
        if (entry.id && entry.parentId && descendants.has(entry.parentId)) descendants.add(entry.id);
      }
      const remembered = selections[target];
      const leafId = [...parsed.entries].reverse().find(entry => entry.id && descendants.has(entry.id))?.id;
      if (!leafId) throw new Error('Pi branch is missing.');
      cursor = remembered && remembered.leafId && descendants.has(remembered.leafId)
        ? remembered : { targetId: leafId, leafId };
    } else {
      const entry = parsed.entries.find(item => item.id === request.userMessageId)!;
      cursor = { targetId: request.userMessageId, leafId: entry.parentId ?? null };
    }
    cursor = { ...cursor, appendId: parsed.entries.at(-1)?.id };
    // Keep a confirmed rollback cursor until the native reply proves the requested move.
    this.#setProviderStateValue('treeCursor', oldCursor);
    const result = await this.#treeRequest({ operation: 'restore', ...cursor }, active.abortController.signal);
    if (result.cancelled) return { status: 'cancelled' };
    if (!this.isActive(active)) throw new Error('Pi navigation was cancelled.');
    if (result.leafId !== cursor.leafId) cursor = { targetId: result.leafId!, leafId: result.leafId, appendId: result.leafId! };
    this.#setProviderStateValue('treeCursor', cursor);
    this.#setProviderStateValue('treeSelections', selections);
    this.branchMutationConfirmed = true;
    this.#setOptionalProviderStateValue('leafEntryId', cursor.leafId ?? undefined);
    this.state.bumpRevision();
    return this.#readBranchHistory(encoded.model, active.abortController.signal);
  }

  async #readBranchHistory(model: string, signal: AbortSignal): Promise<Extract<ConversationBranchResult, { status: 'committed' }>> {
    const history = await new PiConversationHistoryService().hydrateConversationHistory({
      sessionId: this.providerSessionId, providerState: this.state.providerState, messages: [],
    }, this.config.workingDirectory);
    // Pi computes context usage from the selected native branch, including compaction.
    const usage = await this.#fetchUsage(model, signal).catch(() => null);
    return { status: 'committed', messages: history.messages ?? [], usage };
  }

  async #treeRequest(payload: Record<string, unknown>, signal?: AbortSignal): Promise<{ cancelled: boolean; leafId: string | null }> {
    if (!this.kernel || signal?.aborted) throw new Error('Pi navigation is unavailable.');
    const state = getPiState(this.state.providerState);
    const result = await this.kernel.request<Record<string, unknown>>('claudian_tree', {
      ...payload, sessionFile: state.sessionFile ? piTargetPath(state.sessionFile, this.kernel.launchSpec.executionTarget) : undefined, sessionId: state.sessionId,
    }, 10_000, signal).catch(async (error: unknown) => {
      // A timed-out extension may still be awaiting a native hook. Fence it before accepting more input.
      if (!(error instanceof PiRPCResponseError)) await this.#shutdownKernel();
      throw error;
    });
    if (result?.cancelled === true) {
      if (result.reloadRequired === true) await this.#shutdownKernel();
      return { cancelled: true, leafId: null };
    }
    if (result?.cancelled !== false || result.sessionId !== state.sessionId
      || typeof result.sessionFile !== 'string' || !state.sessionFile
      || !samePiTargetPath(result.sessionFile, state.sessionFile, this.kernel?.launchSpec.executionTarget) || (result.leafId !== null && typeof result.leafId !== 'string')) {
      throw new Error('Invalid Pi branch identity or cursor.');
    }
    if (payload.operation === 'restore' && result.leafId !== payload.leafId) {
      const parsed = await readPiSessionEntries(state.sessionFile);
      const anchor = parsed.entries.find(entry => entry.id === result.leafId);
      if (anchor?.type !== 'custom' || anchor.raw.customType !== 'claudian-tree-anchor' || anchor.parentId !== payload.leafId) {
        throw new Error('Pi navigation did not reach the selected branch.');
      }
    }
    return { cancelled: false, leafId: result.leafId };
  }

  async #restoreTreeCursor(signal: AbortSignal): Promise<void> {
    const state = getPiState(this.state.providerState);
    // Alignment stays pending until a restoration succeeds, so a cancelled or failed one is retried.
    let cursor = state.treeCursor ?? (this.#alignResumedLeaf ? await this.#resumedLeafCursor(state) : undefined);
    if (!cursor) {
      this.#alignResumedLeaf = false;
      return;
    }
    if (state.sessionFile) {
      const parsed = await readPiSessionEntries(state.sessionFile);
      cursor = resolvePiTreeCursor(parsed.entries, cursor);
    }
    const result = await this.#treeRequest({ operation: 'restore', ...cursor }, signal);
    if (result.cancelled) throw new Error('Pi branch restoration was cancelled.');
    if (result.leafId !== cursor.leafId) cursor = { targetId: result.leafId!, leafId: result.leafId, appendId: result.leafId! };
    this.#alignResumedLeaf = false;
    this.#setProviderStateValue('treeCursor', cursor);
    this.#setOptionalProviderStateValue('leafEntryId', cursor.leafId ?? undefined);
    this.state.bumpRevision();
  }

  /**
   * A resumed Pi process continues the session's latest entry. History shows the saved turn leaf unless
   * the latest entry continues it, so when another Pi client branched away, the process is brought back.
   */
  async #resumedLeafCursor(state: ReturnType<typeof getPiState>): Promise<PiTreeCursor | undefined> {
    const leafId = state.leafEntryId;
    if (!leafId || !state.sessionFile) return undefined;
    // Best effort: a transcript the process can resume but this cannot read leaves Pi's own choice.
    const entries = (await readPiSessionEntries(state.sessionFile).catch(() => null))?.entries;
    const latest = entries?.at(-1)?.id;
    if (!entries || !latest || !entries.some(entry => entry.id === leafId) || followPiLeafAppends(entries, leafId) === latest) return undefined;
    return { targetId: leafId, leafId, appendId: latest };
  }

  cancel(): void {
    const active = this.activeRun;
    // A turn that ended at its answer is complete; Stop targets the native run continuing it.
    if (!active || active.run.isTerminal || (active.endedAtAnswer && this.#backgroundTurn)) {
      this.#cancelBackgroundTurn();
      return;
    }
    this.state.setStatus('cancelling');
    this.#emitRequestedState(active);
    active.abortController.abort();
    active.terminalSignal.reject(new Error('Pi turn cancelled'));
    // Pi holds the prompt once it answered it or started its run; before that, its fate is unknown. A
    // prompt Pi queued behind other work survives an abort and would join the next prompt.
    const inPlace = (active.admission.kind === 'accepted' || active.runStarted) && !active.promptQueued;
    const dispatched = active.phase !== 'preflight';
    this.state.setStatus('idle');
    this.#emitRequestedState(active);
    this.#finishRequested(active, {
      reason: 'Cancelled',
      type: 'cancelled',
    });
    if (dispatched) this.#stopNativeRun(inPlace);
    // A process this run started is still unproven and holds no other work; nothing else needs stopping.
    else if (active.launchedKernel) void this.#shutdownKernel().catch(() => undefined);
  }

  /**
   * Stop ends only the turn. Pi aborts it in place, keeping the process and its extension work, such as
   * running Peeps subagents, and answers `abort` once idle, with the stopped prompt and partial reply
   * saved. Resume and reload then follow them as on completion; later starts, branch reads and disposal
   * wait on this. When the abort cannot stay in place, a Pi before 1.0 (no settlement to prove it) or an
   * abort Pi does not settle in time, the process is fenced instead. A tree cursor already follows native
   * appends on reload.
   */
  #stopNativeRun(canStayInPlace: boolean): void {
    const kernel = this.kernel;
    if (!kernel) return;
    const generation = this.kernelGeneration;
    const inPlace = canStayInPlace && this.#kernelSettlement === 'agent_settled';
    const stopped: Promise<void> = (inPlace ? this.#abortNative(kernel, generation) : this.#fenceAfterAbort(kernel))
      .then(() => getPiState(this.state.providerState).treeCursor ? undefined : this.#followStoppedTurn())
      .finally(() => {
        if (this.stopPromise === stopped) this.stopPromise = null;
      });
    this.stopPromise = stopped;
  }

  /** Aborts Pi's current work in place; a Pi that does not settle it in time is shut down. */
  async #abortNative(kernel: PiExecutionKernel, generation: number): Promise<void> {
    try {
      await kernel.request('abort', {}, BACKGROUND_ABORT_GRACE_MS);
    } catch {
      if (this.#isCurrentKernel(kernel, generation)) await this.#shutdownKernel().catch(() => undefined);
    }
  }

  async #fenceAfterAbort(kernel: PiExecutionKernel): Promise<void> {
    kernel.send({ type: 'abort' });
    await this.#shutdownKernel().catch(() => undefined);
  }

  async #followStoppedTurn(): Promise<void> {
    const previousLeafId = getPiState(this.state.providerState).leafEntryId;
    try {
      await this.#syncNativeLeaf(undefined, () => true);
    } catch {
      // Reload still shows the history before the stopped turn.
      return;
    }
    if (getPiState(this.state.providerState).leafEntryId === previousLeafId) return;
    this.state.bumpRevision();
    this.#emitSession({ snapshot: this.getSnapshot(), type: 'session_state_changed' });
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    try { assertPiModelAvailable(this.host, request.configuration.model); }
    catch (error) { if (error instanceof ProviderModelUnavailableError) return false; throw error; }
    const active = this.activeRun;
    const kernel = this.kernel;
    if (
      this.disposed
      || !active
      || !kernel
      || this.kernelResumeValidationTarget !== null
      || request.signal.aborted
    ) {
      return false;
    }
    const prompt = encodePrompt(request, false);
    const response = await kernel.request<{ disposition?: string } | undefined>('steer', {
      ...(prompt.images.length > 0 ? { images: prompt.images } : {}),
      message: prompt.text,
    }, undefined, request.signal);
    // An input handler that consumes the steer delivers nothing to the model.
    if (response?.disposition === 'handled') return true;
    if (this.activeRun === active && !this.disposed && this.kernel === kernel) {
      this.#emitRequested(active, {
        content: getInputText(request),
        type: 'user_message_started',
      });
    }
    return true;
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  /** Idle release ends Pi's process, and with it any Peeps child still working. */
  blocksIdleRelease(): boolean {
    return this.#peeps.hasWorkingRun;
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.#tasks.list;
  }

  /** Peeps's own command; it interrupts the child's current work and leaves the child open. */
  async stopBackgroundTask(taskId: string): Promise<void> {
    const kernel = this.kernel;
    if (this.disposed || !kernel || !this.#tasks.list.some(task => task.id === taskId)) return;
    if (!this.#peeps.canInterrupt(taskId)) throw new Error('Peeps run is still starting');
    const response = await kernel.request<{ disposition?: string } | undefined>('prompt', {
      message: `/peeps interrupt ${taskId}`,
    }, BACKGROUND_TASK_STOP_TIMEOUT_MS);
    // The run's interrupted entry settles its cards.
    if (response?.disposition !== 'handled') throw new Error(`Peeps did not handle the interrupt (${response?.disposition ?? 'no disposition'})`);
  }

  getStatus(): ProviderSessionStatus {
    return this.state.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise;
    this.disposed = true;
    if (this.activeRun) this.cancel();
    this.disposalPromise = (async () => {
      let lifecycleError = this.lifecycleError;
      const runResults = await Promise.allSettled([...this.runFlights]);
      lifecycleError ??= getFirstRejectedError(runResults);
      // A stopped turn is saved and announced before the session ends.
      await this.stopPromise;
      try {
        await this.#shutdownKernel();
      } catch (error) {
        lifecycleError ??= toError(error);
      }
      await Promise.allSettled([...this.#settlingBackgroundTurns].map(background => background.completed.promise));
      this.state.setStatus('disposed');
      this.#emitSession({
        snapshot: this.getSnapshot(),
        type: 'session_state_changed',
      });
      this.state.clearListeners();
      if (lifecycleError) throw lifecycleError;
    })();
    return this.disposalPromise;
  }

  #createActiveRun(request: ProviderExecutionRequest): ActiveRun {
    const active: ActiveRun = {
      abortController: new AbortController(),
      toolPolicy: request.toolPolicy,
      sessionToolController: new AbortController(),
      inputText: getInputText(request),
      run: new RequestedRunChannel({
        onCancel: () => {
          if (this.activeRun === active) this.cancel();
        },
        sessionInstanceId: this.sessionInstanceId,
      }),
      admission: { held: [], kind: 'pending' },
      assistantStarted: false,
      phase: 'preflight',
      pendingTerminalError: null,
      runStarted: false,
      answered: false,
      endedAtAnswer: false,
      launchedKernel: false,
      promptQueued: false,
      terminalSignal: createDeferred<void>(),
    };
    return active;
  }

  private async run(
    active: ActiveRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    try {
      assertPiModelAvailable(this.host, request.configuration.model);
      const encoded = await this.#encodeRequest(active, request);
      if (!this.isActive(active)) return;
      // A stopped background run may still be unwinding; input sent now could be queued behind the abort.
      await this.#awaitBackgroundCancellation(active);
      if (!this.isActive(active)) return;
      await this.#ensureKernel(encoded.launchSpec, active);
      if (!this.isActive(active) || !this.kernel) return;

      await this.#validateKernelResume(active.abortController.signal);
      if (!this.isActive(active) || !this.kernel) return;
      await this.#restoreTreeCursor(active.abortController.signal);
      if (!this.isActive(active) || !this.kernel) return;
      await this.#applyModelConfiguration(encoded, active.abortController.signal);
      if (!this.isActive(active)) return;
      assertPiModelAvailable(this.host, request.configuration.model);
      const previousLeafId = getPiState(this.state.providerState).leafEntryId ?? null;
      const input = encoded.input;
      let promptHandled = false;
      let estimatedContextTokens: number | undefined;
      if (input.kind === 'compact') {
        active.phase = 'dispatched';
        const compaction = await this.kernel.request<unknown>(
          'compact',
          { customInstructions: input.instructions },
          // Unlike prompt admission, compact responds only after model inference finishes.
          0,
          active.abortController.signal,
        );
        this.#ensureAccepted(active);
        this.#emitRequested(active, { type: 'context_compacted' });
        // Pi reports no context tokens until a fresh response; its compaction result estimates them.
        const estimate = getRecord(compaction).estimatedTokensAfter;
        if (typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0) estimatedContextTokens = estimate;
      } else {
        active.phase = 'dispatched';
        const response = await this.kernel.request<{ disposition?: string } | undefined>(
          'prompt',
          {
            ...(input.images.length > 0 ? { images: input.images } : {}),
            message: input.text,
            // An extension can start a run at any time; Pi rejects unqueued prompts while it streams.
            streamingBehavior: 'followUp',
          },
          // Pi answers only after extension commands, input handlers and pre-run compaction; Stop bounds the wait.
          0,
          active.abortController.signal,
        );
        this.#ensureAccepted(active);
        // Extension commands and input handlers can consume input without starting a run.
        promptHandled = response?.disposition === 'handled';
        active.promptQueued = response?.disposition === 'queued';
        if (typeof response?.disposition !== 'string') {
          this.#kernelSettlement = 'agent_end';
          if (hasRunEnded(active)) this.#settleRun(active);
        } else {
          this.#kernelSettlement = 'agent_settled';
        }
        if (!promptHandled) await active.terminalSignal.promise;
      }
      if (!this.isActive(active)) return;

      await this.#refreshState(active.abortController.signal);
      if (!this.isActive(active)) return;
      // A handled command may start its own run; its preflight events precede the state response.
      if (promptHandled && active.runStarted) {
        await active.terminalSignal.promise;
        if (!this.isActive(active)) return;
        await this.#refreshState(active.abortController.signal);
        if (!this.isActive(active)) return;
      }
      // Without a run, the turn has no checkpoint; the session cursor still follows the native leaf.
      const hasCheckpoint = !promptHandled || active.runStarted;
      if (hasCheckpoint) await this.#refreshNativeMessageIds(active, previousLeafId);
      const usage = await this.#fetchUsage(
        encoded.model,
        active.abortController.signal,
        estimatedContextTokens,
      ).catch(() => null);
      if (usage) {
        this.#emitRequested(active, {
          type: 'usage_updated',
          usage,
        });
      }
      this.state.settleActivity(this.#hasBackgroundWork());
      this.#emitRequestedState(active);
      this.#finishRequested(active, {
        nativeUserMessageId: active.nativeUserMessageId,
        nativeAssistantId: active.nativeAssistantId,
        ...(hasCheckpoint ? { nativeCheckpointId: active.nativeCheckpointId ?? getPiState(this.state.providerState).leafEntryId } : {}),
        ...(active.turnStats ? { turnStats: active.turnStats } : {}),
        reason: 'completed',
        type: 'turn_completed',
      });
    } catch (error) {
      if (!active.run.isTerminal) {
        // A lost response cannot prove that native work stopped. Fence that process before allowing a retry.
        const shouldShutdown = isUnsettledDispatch(active)
          && (active.runStarted || !(error instanceof PiRPCResponseError));
        this.#finishError(active, error);
        try {
          if (shouldShutdown) await this.#shutdownKernel();
        } catch (cleanupError) {
          this.lifecycleError ??= toError(cleanupError);
        }
      }
    }
  }

  async #encodeRequest(
    active: ActiveRun,
    request: ProviderExecutionRequest,
  ): Promise<EncodedPiRequest> {
    const settings = decodePiConfig(this.host.config, this.host.selection);
    if (!settings.enabled) {
      throw new PiConfigurationError('Pi is disabled.');
    }
    const model = resolveSelectedModel(request, settings, this.host.selection);
    const thinkingLevel = resolveThinkingLevel(
      request,
      settings,
      model,
      this.host.selection,
    );
    const executionTarget = await resolveExecutionTargetAsync({ settings, hostVaultPath: this.config.workingDirectory });
    await this.#materializePendingFork(active, executionTarget);
    const envText = this.host.environmentText;
    const env = {
      ...process.env,
      ...parseEnvironmentVariables(envText),
    };
    await this.#validateResumeSeed(env, executionTarget);
    const toolProfile = resolveToolProfile(request.toolPolicy);
    const launchSpec = buildPiLaunchSpec({
      executionTarget,
      enableTreeBridge: !this.#shouldDisableNativePersistence(),
      enableSessionTools: this.config.sessionTools !== undefined,
      command: await this.host.resolveCliPath({ executionTarget }) ?? 'pi',
      cwd: this.config.workingDirectory,
      env,
      envText,
      noSession: this.#shouldDisableNativePersistence(),
      noTools: toolProfile.noTools,
      providerState: getPiState(this.state.providerState),
      readOnlyTools: toolProfile.readOnlyTools,
      settings,
      systemPrompt: request.configuration.systemInstructions.instructions,
    });
    const state = getPiState(this.state.providerState);
    const hasNativeSession = Boolean(state.sessionId || state.sessionFile);
    const hasAcceptedCompatibleLiveContext = Boolean(
      this.nativeConversationContextEstablished
      && !hasNativeSession
      && this.#canReuseKernel(launchSpec),
    );
    if (this.#shouldDisableNativePersistence() && this.nativeConversationContextEstablished && !hasAcceptedCompatibleLiveContext) {
      throw new PiConfigurationError('This non-persistent Pi session cannot be restored after its configuration or process changes. Start a new side chat.');
    }
    const replayConversationHistory = !hasNativeSession && !hasAcceptedCompatibleLiveContext;
    const compact = parseCompactCommand(getInputText(request));
    if (compact && replayConversationHistory && request.conversationHistory?.length) {
      throw new PiConfigurationError('Send a normal message to restore the native conversation before using /compact.');
    }
    return {
      input: compact
        ? { kind: 'compact', instructions: compact.instructions }
        : { kind: 'prompt', ...encodePrompt(request, replayConversationHistory, this.#shouldDisableNativePersistence()) },
      launchSpec,
      model,
      thinkingLevel,
      explicitThinkingLevel: request.configuration.reasoning ?? null,
    };
  }

  async #validateResumeSeed(environment: NodeJS.ProcessEnv, executionTarget: ExecutionTarget): Promise<void> {
    if (!this.resumeSeedNeedsValidation) return;
    const state = getPiState(this.state.providerState);
    const currentTarget = state.sessionFile ?? state.sessionId;
    if (!currentTarget) {
      this.resumeSeedNeedsValidation = false;
      return;
    }

    const pathContext = await this.historyContextResolver.resolve(this.config.workingDirectory, {
      environment, executionTarget, config: this.host.config, environmentText: this.host.environmentText,
    });
    const resolvedSessionFile = await resolvePiSessionFileHint(
      state.sessionFile,
      state.sessionId,
      this.config.workingDirectory,
      pathContext,
    );
    if (resolvedSessionFile) {
      let changed = false;
      if (resolvedSessionFile !== state.sessionFile) {
        this.#setProviderStateValue('sessionFile', resolvedSessionFile);
        changed = true;
      }
      if (isPiSessionPathReference(state.sessionId)) {
        this.#deleteProviderStateValue('sessionId');
        if (this.providerSessionId === state.sessionId) {
          this.providerSessionId = null;
        }
        changed = true;
      }
      if (changed) this.state.bumpRevision();
      this.resumeSeedNeedsValidation = false;
      return;
    }

    const pathTarget = state.sessionFile
      ?? (isPiSessionPathReference(state.sessionId) ? state.sessionId : null);
    if (pathTarget) {
      const fallbackSessionId = executionTarget.method !== 'wsl'
        && state.sessionId
        && !isPiSessionPathReference(state.sessionId)
        ? state.sessionId
        : null;
      if (fallbackSessionId) {
        if (state.sessionFile === pathTarget) {
          this.#deleteProviderStateValue('sessionFile');
        }
        if (this.providerSessionId === pathTarget) {
          this.providerSessionId = fallbackSessionId;
        }
        this.state.bumpRevision();
        this.resumeSeedNeedsValidation = false;
        return;
      }
      this.nativeConversationContextEstablished = false;
      throw new PiProviderSessionMissingError(pathTarget);
    }
    this.resumeSeedNeedsValidation = false;
  }

  async #ensureKernel(
    launchSpec: PiLaunchSpec,
    active: ActiveRun,
  ): Promise<void> {
    await this.stopPromise;
    await this.shutdownPromise;
    if (!this.isActive(active) || active.abortController.signal.aborted) {
      return;
    }
    if (
      this.#canReuseKernel(launchSpec)
    ) {
      return;
    }
    await this.#shutdownKernel();
    if (!this.isActive(active) || active.abortController.signal.aborted) {
      return;
    }
    const generation = ++this.kernelGeneration;
    const kernel = this.options.createKernel(
      launchSpec,
      {
        getSessionToolInvocation: () => {
          const owner = this.#requestedOutputTarget();
          if (!this.#isCurrentKernel(kernel, generation) || this.kernelResumeValidationTarget !== null
            || !owner) return undefined;
          return {
            port: this.config.sessionTools,
            toolPolicy: owner.toolPolicy,
            signal: AbortSignal.any([owner.abortController.signal, owner.sessionToolController.signal]),
          };
        },
        onClose: error => this.#handleKernelClose(kernel, generation, error),
        onEvent: event => this.#handleRpcEvent(kernel, generation, event),
        onExtensionChunk: chunk =>
          this.handleStreamChunk(kernel, generation, chunk),
        onExtensionRequest: () => {
          const currentActive = this.activeRun;
          if (
            !this.#isCurrentKernel(kernel, generation)
            || !currentActive
            || this.kernelResumeValidationTarget !== null
          ) return false;
          // A dialog opens on its own; a preflight one must not acknowledge a prompt Pi can still reject.
          return true;
        },
      },
      this.config.lifecycle === 'persistent'
        ? this.options.extensionUiRenderer
        : null,
    );
    this.kernel = kernel;
    active.launchedKernel = true;
    this.#kernelSettlement = null;
    this.#kernelModel = null;
    this.kernelResumeValidationTarget = launchSpec.sessionTarget;
    this.#alignResumedLeaf = !!launchSpec.sessionTarget;
    this.#replaceKernelSessionTargets(launchSpec.sessionTarget);
    try {
      kernel.start();
    } catch (error) {
      await this.#shutdownKernel().catch(() => undefined);
      throw error;
    }
  }

  async #validateKernelResume(signal: AbortSignal): Promise<void> {
    const expectedTarget = this.kernelResumeValidationTarget;
    const kernel = this.kernel;
    if (!expectedTarget || !kernel) return;

    // The first request a new process answers, so its deadline covers startup (a cold WSL launch can take
    // over 10s), as the first request of a fresh session does.
    const response = await kernel.request<unknown>('get_state', {}, undefined, signal);
    if (
      this.kernel !== kernel
      || this.kernelResumeValidationTarget !== expectedTarget
    ) return;
    const reportedIdentity = extractReportedPiSessionIdentity(response, kernel.launchSpec);
    if (matchesExpectedPiSession(
      expectedTarget,
      getPiState(this.state.providerState),
      reportedIdentity,
      kernel.launchSpec.executionTarget,
    )) {
      this.kernelResumeValidationTarget = null;
      if (reportedIdentity.sessionFile) this.#setProviderStateValue('sessionFile', piHostPath(reportedIdentity.sessionFile, kernel.launchSpec.executionTarget));
      if (reportedIdentity.sessionId) {
        this.providerSessionId = reportedIdentity.sessionId;
        this.#setProviderStateValue('sessionId', reportedIdentity.sessionId);
      }
      this.state.bumpRevision();
      return;
    }

    const error = new PiProviderSessionMismatchError(
      expectedTarget,
      reportedIdentity.sessionFile ?? reportedIdentity.sessionId,
    );
    await this.#shutdownKernel().catch(() => undefined);
    throw error;
  }

  async #applyModelConfiguration(
    encoded: EncodedPiRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const settings = decodePiConfig(this.host.config, this.host.selection);
    const modelPayload = buildPiSetModelPayload(encoded.model, findPiModel(settings, encoded.model));
    if (!modelPayload || !this.kernel) {
      throw new PiConfigurationError('The selected Pi model is invalid.');
    }
    let nativeModel: unknown;
    try {
      nativeModel = await this.kernel.request('set_model', modelPayload, undefined, signal);
    } catch (error) {
      // Pi only offers models whose provider is authenticated in its current environment.
      if (!(error instanceof PiRPCResponseError)) throw error;
      throw new PiConfigurationError(
        `Pi cannot use ${modelPayload.provider}/${modelPayload.modelId} in its current environment (${error.message}). `
        + 'Open Claudian settings → Pi, click Discover, and choose an available model.',
      );
    }
    this.#kernelModel = encoded.model;
    // Pi 1.x answers with the model it selected; set_thinking_level would clamp an unsupported level silently.
    if (encoded.explicitThinkingLevel && isRecord(nativeModel) && typeof nativeModel.reasoning === 'boolean') {
      // Each send repeats a level the cached catalog still offers, so name the recovery.
      assertPiThinkingLevelSupported(
        encoded.model, encoded.explicitThinkingLevel, getPiSupportedThinkingLevels(nativeModel),
        t('settings.modelPicker.stale', { provider: 'Pi' }),
      );
    }
    if (encoded.thinkingLevel) {
      await this.kernel.request(
        'set_thinking_level',
        { level: encoded.thinkingLevel },
        undefined,
        signal,
      );
    }
  }

  #handleRpcEvent(
    kernel: PiExecutionKernel,
    generation: number,
    event: PiRPCRecord,
  ): void {
    if (!this.#isCurrentKernel(kernel, generation)) return;
    if (event.type === 'agent_settled') this.#kernelSettlement = 'agent_settled';
    const target = this.#requestedOutputTarget() ?? this.#backgroundTurn;
    if (target) this.#trackAnswer(target, event);
    if (target?.answered && isPiDisplayedCustomMessageStart(event)) {
      // Pi drains steered messages after a final answer within the same native run. Session
      // history ends the response at that answer, so the message starts an automatic response.
      this.#continueAfterAnswer(target);
    }
    const active = this.#requestedOutputTarget();
    if (active) {
      this.#handleRequestedRpcEvent(active, event);
    } else {
      this.#handleBackgroundRpcEvent(event);
    }
    for (const subagent of this.#peeps.rpcEvent(event)) {
      this.#emitSession({ type: 'subagent_updated', subagent });
    }
    this.#publishTasks();
  }

  #publishTasks(): void {
    const list = this.#peeps.backgroundTasks();
    const key = JSON.stringify(list.map(({ since: _since, ...task }) => task));
    if (key === this.#tasks.key) return;
    this.#tasks = { list, key };
    this.#emitSession({ type: 'background_tasks_changed' });
  }

  #trackAnswer(target: TurnTarget, event: PiRPCRecord): void {
    if (event.type !== 'message_start' && event.type !== 'message_end') return;
    const message = getRecord(event.message);
    if (message.role === 'user' || (message.role === 'assistant' && event.type === 'message_start')) {
      target.answered = false;
    } else if (message.role === 'assistant') {
      target.answered = typeof message.stopReason === 'string' && message.stopReason !== 'toolUse';
      if ('run' in target) target.answerTimestamp = message.timestamp;
    }
  }

  #continueAfterAnswer(target: TurnTarget): void {
    if ('run' in target) {
      target.endedAtAnswer = true;
      this.#settleRun(target);
    } else {
      this.#settleBackgroundTurn(target);
    }
    this.#openBackgroundTurn();
  }

  #handleRequestedRpcEvent(active: ActiveRun, event: PiRPCRecord): void {
    if (event.type === 'agent_start') {
      // Overflow recovery can start a new run even when agent_end.willRetry was false.
      active.pendingTerminalError = null;
      active.phase = 'dispatched';
      active.runStarted = true;
      this.#ensureAccepted(active);
      return;
    }
    if (event.type === 'agent_end') {
      if (event.willRetry === true) {
        active.pendingTerminalError = null;
        return;
      }
      active.phase = 'ended';
      if (this.#kernelSettlement === 'agent_end') this.#settleRun(active);
      return;
    }
    if (event.type === 'agent_settled') {
      this.#settleRun(active);
      return;
    }
    if (event.type === 'error') {
      active.terminalSignal.reject(new Error(
        getString(event.error) ?? 'Pi runtime error.',
      ));
      return;
    }
    // With no background turn open, Pi delivers the queued prompt here, at its user boundary.
    if (active.promptQueued && event.type === 'message_start' && getRecord(event.message).role === 'user') {
      active.promptQueued = false;
    }

    for (const chunk of settlePiUnrunStreamedTools(event, this.normalizationState)) {
      this.#handleRequestedChunk(active, chunk);
    }
    const terminalError = getPiTerminalErrorMessage(event);
    if (terminalError) {
      this.#ensureAccepted(active);
      active.pendingTerminalError = new Error(terminalError);
      return;
    }

    const chunks = normalizePiRPCEvent(event, this.normalizationState);
    for (const chunk of chunks) {
      this.#handleRequestedChunk(active, chunk);
    }
  }

  #handleBackgroundRpcEvent(event: PiRPCRecord): void {
    const background = this.#backgroundTurn;
    if (event.type === 'agent_start') {
      if (background) {
        background.pendingTerminalError = null;
      } else if (this.kernelResumeValidationTarget === null) {
        // Output of an unproven native session cannot be attributed to this conversation.
        this.#openBackgroundTurn();
      }
      return;
    }
    if (!background) return;
    if (event.type === 'agent_end') {
      if (event.willRetry === true) {
        background.pendingTerminalError = null;
      } else if (this.#kernelSettlement !== 'agent_settled') {
        // Without proof that agent_settled follows, the final agent_end is the only end signal.
        this.#settleBackgroundTurn(background);
      }
      return;
    }
    if (event.type === 'agent_settled') {
      // Pi 1.1+ marks a run that was aborted, including by an extension rather than Stop.
      this.#settleBackgroundTurn(background, event.aborted === true);
      return;
    }
    if (event.type === 'error') {
      background.pendingTerminalError = getString(event.error) ?? 'Pi runtime error.';
      this.#settleBackgroundTurn(background);
      return;
    }
    for (const chunk of settlePiUnrunStreamedTools(event, background.normalization)) {
      this.#handleBackgroundChunk(background, chunk);
    }
    const terminalError = getPiTerminalErrorMessage(event);
    if (terminalError) {
      background.pendingTerminalError = terminalError;
      return;
    }
    const active = this.activeRun;
    if (
      event.type === 'message_start'
      && getRecord(event.message).role === 'user'
      && active
      && this.isActive(active)
      && isUnsettledDispatch(active)
    ) {
      // Pi delivers queued input at a message boundary; the requested turn owns what follows.
      this.#settleBackgroundTurn(background);
      active.runStarted = true;
      active.promptQueued = false;
      this.#ensureAccepted(active);
      return;
    }
    for (const chunk of normalizePiRPCEvent(event, background.normalization)) {
      this.#handleBackgroundChunk(background, chunk);
    }
  }

  private handleStreamChunk(
    kernel: PiExecutionKernel,
    generation: number,
    chunk: StreamChunk,
  ): void {
    if (!this.#isCurrentKernel(kernel, generation)) return;
    const active = this.#requestedOutputTarget();
    if (active) {
      this.#handleRequestedChunk(active, chunk);
    } else if (this.#backgroundTurn) {
      this.#handleBackgroundChunk(this.#backgroundTurn, chunk);
    }
  }

  /**
   * The requested run owns native output from dispatch until it settles, unless a background run is
   * still streaming ahead of it. Output before dispatch belongs to a run some extension started.
   */
  #requestedOutputTarget(): ActiveRun | null {
    const active = this.activeRun;
    if (
      !active
      || active.phase === 'preflight'
      || active.phase === 'settled'
      || active.run.isTerminal
      || this.#backgroundTurn
    ) return null;
    return active;
  }

  #handleRequestedChunk(active: ActiveRun, chunk: StreamChunk): void {
    if (chunk.type === 'done') return;
    // The compact RPC owns manual completion, including on Pi versions without this event.
    if (chunk.type === 'context_compacted' && parseCompactCommand(active.inputText)) return;
    if (chunk.type === 'error') {
      active.terminalSignal.reject(new Error(chunk.content));
      return;
    }
    // Pi can still reject a prompt it has not admitted; its preflight output must not acknowledge delivery.
    if (active.admission.kind === 'pending') {
      active.admission.held.push(chunk);
      return;
    }
    this.#emitChunk(active, chunk);
  }

  #handleBackgroundChunk(background: BackgroundTurn, chunk: StreamChunk): void {
    if (chunk.type === 'done') return;
    if (chunk.type === 'error') {
      background.pendingTerminalError = chunk.content;
      return;
    }
    this.#emitChunk(background, chunk);
  }

  #emitChunk(target: TurnTarget, chunk: StreamChunk): void {
    if (isAssistantChunk(chunk) && !target.assistantStarted) {
      target.assistantStarted = true;
      this.#emitTurn(target, { type: 'assistant_message_started' });
    }
    switch (chunk.type) {
      case 'user_message_start':
        this.#emitTurn(target, {
          content: chunk.content,
          nativeUserMessageId: chunk.itemId,
          type: 'user_message_started',
        });
        break;
      case 'assistant_message_start':
        target.assistantStarted = true;
        target.nativeAssistantId = chunk.itemId;
        this.#emitTurn(target, {
          nativeAssistantId: chunk.itemId,
          type: 'assistant_message_started',
        });
        break;
      case 'text':
        this.#emitTurn(target, { text: chunk.content, type: 'text_delta' });
        break;
      case 'thinking':
        this.#emitTurn(target, {
          text: chunk.content,
          type: 'thinking_delta',
        });
        break;
      case 'citations':
        this.#emitTurn(target, {
          citations: chunk.citations,
          type: 'citations',
        });
        break;
      case 'tool_use':
      case 'subagent_tool_use':
        this.#emitTurn(target, {
          input: chunk.input,
          name: chunk.name,
          toolCallId: chunk.id,
          toolScope: { kind: 'main' },
          type: 'tool_started',
        });
        break;
      case 'tool_output':
        this.#emitTurn(target, {
          content: chunk.content,
          toolCallId: chunk.id,
          toolScope: { kind: 'main' },
          ...(chunk.resultDetails ? { resultDetails: chunk.resultDetails } : {}),
          type: 'tool_output',
        });
        break;
      case 'tool_result':
      case 'subagent_tool_result':
        this.#emitTurn(target, {
          content: chunk.content,
          isError: chunk.isError,
          isBlocked: chunk.isBlocked,
          toolCallId: chunk.id,
          toolScope: { kind: 'main' },
          ...(chunk.resultDetails ? { resultDetails: chunk.resultDetails } : {}),
          type: 'tool_completed',
        });
        break;
      case 'usage':
        this.#emitTurn(target, {
          type: 'usage_updated',
          usage: chunk.usage,
        });
        break;
      case 'context_compacted':
        this.#emitTurn(target, { type: 'context_compacted' });
        break;
      case 'task_notification':
        this.#emitTurn(target, { content: chunk.content, type: 'task_notification' });
        break;
      case 'notice':
        this.#emitTurn(target, {
          level: chunk.level,
          message: chunk.content,
          type: 'notice',
        });
        break;
    }
  }

  #emitTurn(target: TurnTarget, event: WithoutEventScope<ProviderBackgroundOutputEvent>): void {
    if ('run' in target) {
      this.#emitRequested(target, event);
    } else {
      this.#emitBackground(target, event);
    }
  }

  #openBackgroundTurn(): void {
    const background: BackgroundTurn = {
      answered: false,
      assistantStarted: false,
      cancelTimer: null,
      cancelling: false,
      completed: createDeferred<void>(),
      normalization: createPiEventNormalizationState(),
      pendingTerminalError: null,
      sequence: 0,
      turnId: `pi-background-${++this.#backgroundCounter}`,
    };
    this.#backgroundTurn = background;
    this.state.setStatus('executing');
    this.#emitBackground(background, {
      providerSessionId: this.providerSessionId ?? undefined,
      snapshotRevision: this.state.revision,
      type: 'background_turn_started',
    });
    this.#emitBackgroundState(background);
  }

  /** The native run ended; publish completion once the persisted leaf it appended is known. */
  #settleBackgroundTurn(background: BackgroundTurn, aborted = false): void {
    if (this.#backgroundTurn !== background) return;
    this.#backgroundTurn = null;
    this.#settlingBackgroundTurns.add(background);
    const kernel = this.kernel;
    const generation = this.kernelGeneration;
    void this.#syncSettledBackgroundTurn(background, kernel, generation, aborted);
  }

  async #syncSettledBackgroundTurn(
    background: BackgroundTurn,
    kernel: PiExecutionKernel | null,
    generation: number,
    aborted: boolean,
  ): Promise<void> {
    const isCurrent = () => kernel !== null && this.#isCurrentKernel(kernel, generation);
    try {
      if (isCurrent() && !this.#shouldDisableNativePersistence()) {
        const path = await this.#syncNativeLeaf(undefined, isCurrent);
        background.nativeAssistantId = (path && findPiReplyCheckpointId(path)) ?? background.nativeAssistantId;
      }
    } catch {
      // History reload still reads the native file; completion must not wait on a failed sync.
    }
    const model = this.#kernelModel;
    const usage = isCurrent() && model
      ? await this.#fetchUsage(model).catch(() => null)
      : null;
    if (usage && this.#settlingBackgroundTurns.has(background)) {
      this.#emitBackground(background, { type: 'usage_updated', usage });
    }
    // Pi settles a Stop as an `aborted` reply, which history replays as interrupted.
    this.#completeBackgroundTurn(background, background.cancelling || aborted ? 'interrupted' : 'completed');
  }

  #completeBackgroundTurn(
    background: BackgroundTurn,
    reason: ProviderBackgroundTurnCompletionReason,
  ): void {
    if (this.#backgroundTurn === background) {
      this.#backgroundTurn = null;
    } else if (!this.#settlingBackgroundTurns.delete(background)) {
      return;
    }
    if (background.cancelTimer) window.clearTimeout(background.cancelTimer);
    background.cancelTimer = null;
    if (background.pendingTerminalError) {
      this.#emitBackground(background, {
        level: 'warning',
        message: background.pendingTerminalError,
        type: 'notice',
      });
    }
    if (!this.disposed && this.state.status !== 'invalidated') {
      const requested = this.activeRun !== null && !this.activeRun.run.isTerminal;
      this.state.settleActivity(requested || this.#hasBackgroundWork());
    }
    this.#emitBackgroundState(background);
    this.#emitBackground(background, {
      nativeAssistantId: background.nativeAssistantId,
      providerSessionId: this.providerSessionId ?? undefined,
      reason,
      snapshotRevision: this.state.revision,
      type: 'background_turn_completed',
    });
    background.completed.resolve();
  }

  /** The process that ran the background turn is gone; nothing more will arrive for it. */
  #abandonBackgroundTurn(): void {
    const background = this.#backgroundTurn;
    if (background) this.#completeBackgroundTurn(background, 'provider-ended');
  }

  #cancelBackgroundTurn(): void {
    const background = this.#backgroundTurn;
    const kernel = this.kernel;
    if (!background || background.cancelling) return;
    if (!kernel) {
      this.#abandonBackgroundTurn();
      return;
    }
    background.cancelling = true;
    this.state.setStatus('cancelling');
    this.#emitBackgroundState(background);
    // Pi keeps the process (and extension state such as running subagents) across an abort.
    kernel.send({ type: 'abort' });
    const generation = this.kernelGeneration;
    background.cancelTimer = window.setTimeout(() => {
      background.cancelTimer = null;
      if (this.#backgroundTurn === background && this.#isCurrentKernel(kernel, generation)) {
        void this.#shutdownKernel().catch(() => undefined);
      }
    }, BACKGROUND_ABORT_GRACE_MS);
  }

  async #awaitBackgroundCancellation(active: ActiveRun): Promise<void> {
    const background = this.#backgroundTurn;
    if (!background?.cancelling) return;
    const signal = active.abortController.signal;
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener('abort', () => resolve(), { once: true });
      void background.completed.promise.then(() => resolve());
    });
  }

  /** Pi's children end with its process. */
  #abandonPeeps(): void {
    for (const subagent of this.#peeps.abandonRunning(t('chat.pi.peepsEnded'))) {
      this.#emitSession({ type: 'subagent_updated', subagent });
    }
    this.#publishTasks();
  }

  #hasBackgroundWork(): boolean {
    return this.#backgroundTurn !== null || this.#settlingBackgroundTurns.size > 0;
  }

  #handleKernelClose(
    kernel: PiExecutionKernel,
    generation: number,
    error?: Error,
  ): void {
    if (!this.#isCurrentKernel(kernel, generation) || this.disposed) return;
    this.#abandonBackgroundTurn();
    this.#abandonPeeps();
    const nativeSessionMissing = getPiMissingSessionTarget(
      kernel.launchSpec,
      kernel.getStderrSnapshot(),
    ) !== null;
    this.kernel = null;
    this.kernelResumeValidationTarget = null;
    this.kernelSessionTargets.clear();
    if (!this.#hasNativeSessionState() && !this.#shouldDisableNativePersistence()) {
      this.nativeConversationContextEstablished = false;
    }
    const active = this.activeRun;
    if (active && !active.run.isTerminal) {
      const runError = active.pendingTerminalError
        ?? error
        ?? new Error('Pi subprocess exited.');
      active.pendingTerminalError = null;
      active.terminalSignal.reject(runError);
      this.#finishError(
        active,
        runError,
        nativeSessionMissing ? 'provider-session-missing' : 'process-exited',
      );
    } else {
      this.state.invalidate({
        message: error?.message ?? 'Pi subprocess exited.',
        reason: 'process-exited',
        recoverable: true,
      });
      this.#emitSession({
        snapshot: this.getSnapshot(),
        type: 'session_state_changed',
      });
      this.#emitSession({
        category: 'process-exited',
        message: error?.message ?? 'Pi subprocess exited.',
        recoverable: true,
        type: 'session_error',
      });
    }
    const shutdown = kernel.shutdown()
      .catch(() => undefined)
      .finally(() => {
        if (this.shutdownPromise === shutdown) {
          this.shutdownPromise = null;
        }
      });
    this.shutdownPromise = shutdown;
  }

  #ensureAccepted(active: ActiveRun): void {
    if (!this.isActive(active) || active.phase === 'preflight') return;
    this.nativeConversationContextEstablished = true;
    if (active.admission.kind === 'accepted') return;
    const { held } = active.admission;
    active.admission = { kind: 'accepted' };
    this.#emitRequested(active, {
      accepted: true,
      nativeUserMessageId: active.nativeUserMessageId,
      type: 'turn_started',
    });
    this.#emitRequested(active, {
      content: active.inputText,
      nativeUserMessageId: active.nativeUserMessageId,
      type: 'user_message_started',
    });
    for (const chunk of held) this.#emitChunk(active, chunk);
  }

  async #refreshState(signal: AbortSignal): Promise<void> {
    if (!this.kernel) throw new Error('Pi execution kernel is unavailable.');
    const response = await this.kernel.request<unknown>(
      'get_state',
      {},
      10_000,
      signal,
    );
    if (this.#shouldDisableNativePersistence()) {
      this.providerSessionId = null;
      this.#removeNativeProviderState();
      this.kernelSessionTargets.clear();
      this.state.bumpRevision();
      return;
    }
    const state = extractStateRecord(response);
    const reported = extractReportedPiSessionIdentity(response, this.kernel.launchSpec);
    const sessionId = reported.sessionId ?? getPiState(this.state.providerState).sessionId;
    const sessionFile = reported.sessionFile ?? getPiState(this.state.providerState).sessionFile;
    const leafEntryId = getString(state.leafEntryId)
      ?? getString(state.leaf_entry_id)
      ?? getPiState(this.state.providerState).leafEntryId;
    const reportedParent = getString(state.parentSession) ?? getString(state.parent_session);
    const parentSession = (reportedParent && isPiSessionPathReference(reportedParent)
      ? resolvePiReportedPath(reportedParent, this.kernel.launchSpec)
      : reportedParent) ?? getPiState(this.state.providerState).parentSession;
    this.providerSessionId = sessionId ?? null;
    this.#setOptionalProviderStateValue('sessionId', sessionId);
    this.#setOptionalProviderStateValue('sessionFile', sessionFile ? piHostPath(sessionFile, this.kernel?.launchSpec.executionTarget) : undefined);
    this.#setOptionalProviderStateValue('leafEntryId', leafEntryId);
    this.#setOptionalProviderStateValue('parentSession', isPiSessionPathReference(parentSession) ? piHostPath(parentSession, this.kernel?.launchSpec.executionTarget) : parentSession);
    this.#replaceKernelSessionTargets(sessionFile, sessionId);
    this.#deleteProviderStateValue('forkSource');
    this.#deleteProviderStateValue('forkSourceSessionFile');
    this.state.bumpRevision();
  }

  async #refreshNativeMessageIds(
    active: ActiveRun,
    previousLeafId: string | null,
  ): Promise<void> {
    try {
      const path = await this.#syncNativeLeaf(active.abortController.signal, () => this.isActive(active));
      if (!path) return;
      const previousIndex = previousLeafId
        ? path.findIndex(entry => entry.id === previousLeafId)
        : -1;
      let entries = previousIndex >= 0 ? path.slice(previousIndex + 1) : path;
      if (active.endedAtAnswer) {
        // Entries after the answer belong to the background turn that continued the native run.
        const answerIndex = entries.findIndex(entry => entry.message?.role === 'assistant'
          && entry.message.timestamp === active.answerTimestamp);
        if (answerIndex >= 0) {
          entries = entries.slice(0, answerIndex + 1);
          active.nativeCheckpointId = entries[answerIndex].id;
        }
      }
      active.nativeUserMessageId = findLastRoleId(entries, 'user') ?? undefined;
      active.nativeAssistantId =
        findPiReplyCheckpointId(entries)
        ?? getPiState(this.state.providerState).leafEntryId;
      active.turnStats = getPiTurnStats(entries, active.nativeAssistantId);
    } catch {
      active.nativeAssistantId = getPiState(this.state.providerState).leafEntryId;
    }
  }

  /**
   * Follows the native branch a run appended to, so resume and reload include it.
   * Returns that branch, or null when there is no native file or the caller became stale.
   */
  async #syncNativeLeaf(
    signal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ): Promise<ReturnType<typeof resolvePiActivePath> | null> {
    const sessionFile = getPiState(this.state.providerState).sessionFile;
    if (!sessionFile) return null;
    // Live completion follows the appended native branch, not the saved resume leaf.
    const treeState = getPiState(this.state.providerState);
    const treeResult = treeState.treeCursor
      ? await this.#treeRequest({ operation: 'inspect' }, signal) : null;
    if (!isCurrent()) return null;
    if (treeResult?.cancelled) throw new Error('Pi branch inspection was cancelled.');
    if (treeResult && treeResult.leafId !== null) {
      this.#setProviderStateValue('treeCursor', { targetId: treeResult.leafId, leafId: treeResult.leafId, appendId: treeResult.leafId });
      this.#setOptionalProviderStateValue('leafEntryId', treeResult.leafId);
    }
    const parsed = await readPiSessionEntries(sessionFile);
    if (!isCurrent()) return null;
    const path = treeResult?.leafId === null ? [] : resolvePiActivePath(parsed.entries, treeResult?.leafId);
    const leafEntryId = [...path].reverse().find(entry => entry.id)?.id;
    if (leafEntryId) this.#setOptionalProviderStateValue('leafEntryId', leafEntryId);
    return path;
  }

  async #fetchUsage(model: string, signal?: AbortSignal, estimatedContextTokens?: number) {
    if (!this.kernel) return null;
    const settings = decodePiConfig(this.host.config, this.host.selection);
    const contextWindow = findPiModel(settings, model)?.contextWindow;
    const response = await this.kernel.request(
      'get_session_stats',
      {},
      10_000,
      signal,
    );
    return buildPiUsageInfo(response, model, contextWindow, estimatedContextTokens);
  }

  async #materializePendingFork(active: ActiveRun, executionTarget: ExecutionTarget): Promise<void> {
    while (this.forkMaterializationFlight) {
      const priorFlight = this.forkMaterializationFlight;
      await priorFlight.catch(() => undefined);
      if (this.forkMaterializationFlight === priorFlight) {
        this.forkMaterializationFlight = null;
      }
      if (!this.isActive(active) || active.abortController.signal.aborted) {
        throw new PiExecutionCancelledError();
      }
    }
    const flight = this.#materializePendingForkForRun(active, executionTarget);
    this.forkMaterializationFlight = flight;
    try {
      await flight;
    } finally {
      if (this.forkMaterializationFlight === flight) {
        this.forkMaterializationFlight = null;
      }
    }
    if (!this.isActive(active) || active.abortController.signal.aborted) {
      throw new PiExecutionCancelledError();
    }
  }

  async #materializePendingForkForRun(active: ActiveRun, executionTarget: ExecutionTarget): Promise<void> {
    if (this.#shouldDisableNativePersistence()) return;
    const state = getPiState(this.state.providerState);
    const forkSource = state.forkSource;
    if (!forkSource) return;
    const envText = this.host.environmentText;
    const env = { ...process.env, ...parseEnvironmentVariables(envText) };
    const pathContext = await this.historyContextResolver.resolve(this.config.workingDirectory, {
      environment: env, config: this.host.config, executionTarget, environmentText: envText,
    });
    // An ID-only source is found where history shows it, including the stores Pi's settings select.
    const sourceFile = executionTarget.method === 'wsl'
      ? await resolvePiSessionFileHint(state.forkSourceSessionFile, forkSource.sessionId, this.config.workingDirectory, pathContext)
      : state.forkSourceSessionFile
      ?? await resolvePiSessionFileHint(undefined, forkSource.sessionId, this.config.workingDirectory, pathContext);
    if (!sourceFile) {
      throw new Error(`Pi fork source session not found: ${forkSource.sessionId}`);
    }
    // Stop may land during the source lookup; do not start copying the source afterwards.
    if (!this.isActive(active) || active.abortController.signal.aborted) return;
    const fork = await this.options.createForkSessionFile(
      sourceFile,
      forkSource.resumeAt,
      { targetCwd: piTargetPath(this.config.workingDirectory, executionTarget),
        ...(executionTarget.method === 'wsl' ? { parentSession: piTargetPath(sourceFile, executionTarget) } : {}), },
    );
    if (!this.isActive(active) || active.abortController.signal.aborted) {
      // Best effort: a failed cleanup only leaves an unreferenced fork file behind.
      await this.options.rollbackForkSessionFile(fork).catch(() => undefined);
      return;
    }
    this.#setProviderStateValue('leafEntryId', fork.leafEntryId);
    this.#setProviderStateValue('parentSession', fork.parentSession);
    this.#setProviderStateValue('sessionFile', fork.sessionFile);
    this.#setProviderStateValue('sessionId', fork.sessionId);
    this.#deleteProviderStateValue('forkSource');
    this.#deleteProviderStateValue('forkSourceSessionFile');
    this.providerSessionId = fork.sessionId;
    this.state.bumpRevision();
  }

  #shouldDisableNativePersistence(): boolean {
    return this.config.lifecycle === 'ephemeral'
      || this.config.nativePersistence === 'disabled-if-supported';
  }

  #finishError(
    active: ActiveRun,
    error: unknown,
    category?: ProviderExecutionErrorCategory,
  ): void {
    if (active.run.isTerminal) return;
    active.terminalSignal.reject(
      error instanceof Error ? error : new Error('Pi execution failed.'),
    );
    const details = classifyError(
      error,
      category ?? (error instanceof PiProviderSessionMissingError
        ? 'provider-session-missing'
        : undefined),
      this.kernel?.getStderrSnapshot(),
    );
    if (details.category === 'configuration') {
      this.state.settleActivity(this.#hasBackgroundWork());
    } else {
      this.state.invalidate({
        message: details.message,
        reason: details.category === 'process-exited'
          ? 'process-exited'
          : details.category === 'provider-session-missing'
            ? 'provider-session-missing'
          : details.category === 'transport'
            ? 'transport-closed'
            : 'provider-error',
        recoverable: details.recoverable,
      });
    }
    this.#emitRequestedState(active);
    this.#finishRequested(active, {
      ...details,
      type: 'execution_error',
    });
  }

  #finishRequested(
    active: ActiveRun,
    event: RequestedRunTerminalEvent,
  ): void {
    active.sessionToolController.abort();
    if (!active.run.finish(event)) return;
    if (this.activeRun === active) {
      this.activeRun = null;
      // No further events reach normalization; release run-scoped tool state such as nested call arguments.
      this.normalizationState = createPiEventNormalizationState();
    }
  }

  #emitRequested(
    active: ActiveRun,
    event: RequestedRunEvent,
  ): void {
    active.run.emit(event);
  }

  #emitRequestedState(active: ActiveRun): void {
    this.#emitRequested(active, {
      snapshot: this.getSnapshot(),
      type: 'session_state_changed',
    });
  }

  #emitBackground(
    background: BackgroundTurn,
    event: WithoutEventScope<ProviderSessionEvent>,
  ): void {
    const scope: ProviderBackgroundEventScope = {
      kind: 'background',
      sequence: ++background.sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: background.turnId,
    };
    this.state.notify({ ...event, scope } as ProviderSessionEvent);
  }

  #emitBackgroundState(background: BackgroundTurn): void {
    this.#emitBackground(background, {
      snapshot: this.getSnapshot(),
      type: 'session_state_changed',
    });
  }

  #emitSession(event: WithoutEventScope<ProviderSessionEvent>): void {
    this.state.emit(event);
  }

  private isActive(active: ActiveRun): boolean {
    return !this.disposed
      && this.activeRun === active
      && !active.run.isTerminal;
  }

  #isCurrentKernel(
    kernel: PiExecutionKernel,
    generation: number,
  ): boolean {
    return this.kernel === kernel
      && this.kernelGeneration === generation
      && !this.disposed;
  }

  #settleRun(active: ActiveRun): void {
    active.phase = 'settled';
    active.sessionToolController.abort();
    this.#ensureAccepted(active);
    const pendingTerminalError = active.pendingTerminalError;
    active.pendingTerminalError = null;
    if (pendingTerminalError) {
      active.terminalSignal.reject(pendingTerminalError);
      return;
    }
    active.terminalSignal.resolve();
  }

  #canReuseKernel(launchSpec: PiLaunchSpec): boolean {
    if (!this.kernel || this.kernel.launchSpec.processKey !== launchSpec.processKey) return false;
    return launchSpec.sessionTarget
      ? this.kernelSessionTargets.has(launchSpec.sessionTarget)
      : this.kernelSessionTargets.size === 0;
  }

  #replaceKernelSessionTargets(
    ...targets: Array<string | null | undefined>
  ): void {
    this.kernelSessionTargets.clear();
    for (const target of targets) {
      if (target) this.kernelSessionTargets.add(isPiSessionPathReference(target) ? piTargetPath(target, this.kernel?.launchSpec.executionTarget) : target);
    }
  }

  #shutdownKernel(): Promise<void> {
    this.#abandonBackgroundTurn();
    this.#abandonPeeps();
    if (this.shutdownPromise) return this.shutdownPromise;
    const kernel = this.kernel;
    this.kernel = null;
    this.kernelResumeValidationTarget = null;
    this.kernelSessionTargets.clear();
    this.kernelGeneration += 1;
    if (!this.#hasNativeSessionState() && !this.#shouldDisableNativePersistence()) {
      this.nativeConversationContextEstablished = false;
    }
    if (!kernel) return Promise.resolve();
    const shutdown = kernel.shutdown().finally(() => {
      if (this.shutdownPromise === shutdown) {
        this.shutdownPromise = null;
      }
    });
    this.shutdownPromise = shutdown;
    return shutdown;
  }

  #hasNativeSessionState(): boolean {
    const state = getPiState(this.state.providerState);
    return Boolean(state.sessionId || state.sessionFile);
  }

  #setProviderStateValue(
    key: keyof PiProviderState,
    value: unknown,
  ): void {
    this.state.setProviderStateValue(key, value);
  }

  #setOptionalProviderStateValue(
    key: keyof PiProviderState,
    value: string | undefined,
  ): void {
    if (value) this.#setProviderStateValue(key, value);
  }

  /** Records a persisted deletion only for keys this session actually held. */
  #deleteProviderStateValue(key: keyof PiProviderState): void {
    if (this.state.hasProviderStateValue(key)) this.state.deleteProviderStateValue(key);
  }

  #removeNativeProviderState(): void {
    for (const key of PI_NATIVE_PROVIDER_STATE_KEYS) {
      this.#deleteProviderStateValue(key);
    }
  }

}

class PiConfigurationError extends Error {}

class PiExecutionCancelledError extends Error {}

class PiProviderSessionMissingError extends Error {
  constructor(readonly providerSessionId: string) {
    super(`Pi session is unavailable: ${providerSessionId}`);
    this.name = 'PiProviderSessionMissingError';
  }
}

class PiProviderSessionMismatchError extends Error {
  constructor(expected: string, reported: string | null) {
    super(
      `Pi resumed an unexpected native session. Expected ${expected}, received ${reported ?? 'no session identity'}. The original conversation session was preserved.`,
    );
    this.name = 'PiProviderSessionMismatchError';
  }
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, reject, resolve };
}

function resolveSelectedModel(
  request: ProviderExecutionRequest,
  settings: PiProviderSettings,
  selection: ProviderSelectionDefaults,
): string {
  const model = request.configuration.model
    ?? getString(selection.model);
  if (
    !model
    || !decodePiModelId(model)
    || !settings.visibleModels.includes(model)
  ) {
    throw new PiConfigurationError(
      'No Pi model is selected. Enable a discovered model in Claudian settings.',
    );
  }
  return model;
}

function resolveThinkingLevel(
  request: ProviderExecutionRequest,
  settings: PiProviderSettings,
  model: string,
  selection: ProviderSelectionDefaults,
): string | null {
  if (request.configuration.reasoning === null) return null;
  const requested = request.configuration.reasoning
    ?? getString(selection.effortLevel)
    ?? settings.preferredThinkingByModel[model];
  const discovered = findPiModel(settings, model);
  if (request.configuration.reasoning !== undefined && discovered) {
    assertPiThinkingLevelSupported(model, request.configuration.reasoning, discovered.thinkingLevels);
  }
  return discovered
    ? clampPiThinkingLevel(requested, discovered.thinkingLevels)
    : requested ?? null;
}

/** An explicit level is authoritative: one the model does not support fails instead of being substituted. */
function assertPiThinkingLevelSupported(model: string, level: string, supported: readonly string[], hint?: string): void {
  if (!supported.includes(level)) {
    throw new PiConfigurationError(`Pi model "${model}" does not support thinking level "${level}".${hint ? ` ${hint}` : ''}`);
  }
}

function resolveToolProfile(policy: ProviderToolPolicy): {
  noTools: boolean;
  readOnlyTools?: boolean;
} {
  if (policy.kind === 'passive') {
    return { noTools: true };
  }
  if (policy.kind === 'read-only') {
    return { noTools: false, readOnlyTools: true };
  }
  return { noTools: false };
}

function encodePrompt(
  request: ProviderExecutionRequest,
  replayConversationHistory: boolean,
  preserveCapturedContext = false,
): {
  images: PiPromptImage[];
  text: string;
} {
  const inputText = getInputText(request);
  let text = appendExecutionContext(inputText, request.context);
  // Pi splits skill and extension command names at a literal space, not the context separator.
  if (text !== inputText && /^\/\S+$/.test(inputText)) {
    text = `${inputText} ${text.slice(inputText.length)}`;
  }
  if (replayConversationHistory && request.conversationHistory?.length) {
    const history = [...request.conversationHistory] as ChatMessage[];
    const historyContext = buildContextFromHistory(history, { preserveCapturedContext });
    text = buildRecoveryPrompt(historyContext, text, history);
  }
  const historyImages: PiPromptImage[] = replayConversationHistory && preserveCapturedContext
    ? getHistoryImages(request.conversationHistory ?? []).map(image => ({
        data: image.data, mimeType: image.mediaType, type: 'image',
      })) : [];
  return {
    images: [...historyImages, ...request.input.flatMap((block): PiPromptImage[] => {
      if (block.type !== 'image' || !block.image.data) return [];
      return [{
        data: block.image.data,
        mimeType: block.image.mediaType,
        type: 'image',
      }];
    })],
    text,
  };
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input
    .filter((block): block is { readonly type: 'text'; readonly text: string } =>
      block.type === 'text')
    .map(block => block.text)
    .join('\n\n');
}

function isAssistantChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'text'
    || chunk.type === 'thinking'
    || chunk.type === 'citations'
    || chunk.type === 'tool_use'
    || chunk.type === 'subagent_tool_use';
}

function getFirstRejectedError(
  results: readonly PromiseSettledResult<void>[],
): Error | null {
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  return rejected ? toError(rejected.reason) : null;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function classifyError(
  error: unknown,
  category?: ProviderExecutionErrorCategory,
  stderr?: string,
): {
  category: ProviderExecutionErrorCategory;
  message: string;
  recoverable: boolean;
} {
  const baseMessage = error instanceof Error
    ? error.message
    : 'Pi execution failed.';
  const message = stderr?.trim()
    ? `${baseMessage}\n\n${stderr.trim()}`
    : baseMessage;
  const resolvedCategory = category
    ?? ((error instanceof PiConfigurationError || error instanceof ProviderModelUnavailableError)
      ? 'configuration'
      : /closed|transport/i.test(baseMessage)
        ? 'transport'
        : 'provider');
  return {
    category: resolvedCategory,
    message,
    recoverable: resolvedCategory !== 'configuration',
  };
}

function getPiMissingSessionTarget(
  launchSpec: PiLaunchSpec,
  stderr: string,
): string | null {
  const sessionFlagIndex = launchSpec.args.indexOf('--session');
  const target = launchSpec.args[sessionFlagIndex + 1]?.trim();
  if (
    sessionFlagIndex < 0
    || !target
    || !stderr.includes(`No session found matching '${target}'`)
  ) {
    return null;
  }
  return target;
}

function extractStateRecord(response: unknown): Record<string, unknown> {
  const record = getRecord(response);
  return getRecord(record.state ?? record.session ?? response);
}

interface ReportedPiSessionIdentity {
  readonly sessionFile: string | null;
  readonly sessionId: string | null;
}

function extractReportedPiSessionIdentity(response: unknown, launch: PiLaunchSpec): ReportedPiSessionIdentity {
  const state = extractStateRecord(response);
  const sessionFile = getString(state.sessionFile)
    ?? getString(state.session_file)
    ?? getString(state.sessionPath)
    ?? getString(state.session_path)
    ?? getString(state.path);
  return {
    sessionFile: sessionFile ? resolvePiReportedPath(sessionFile, launch) : null,
    sessionId: getString(state.sessionId)
      ?? getString(state.session_id)
      ?? getString(getRecord(state.session).id),
  };
}

function matchesExpectedPiSession(
  expectedTarget: string,
  expectedState: PiProviderState,
  reported: ReportedPiSessionIdentity,
  target?: ExecutionTarget,
): boolean {
  const expectedFile = expectedState.sessionFile
    ?? (isPiSessionPathReference(expectedState.sessionId)
      ? expectedState.sessionId
      : isPiSessionPathReference(expectedTarget)
        ? expectedTarget
        : null);
  const expectedId = expectedState.sessionId
    && !isPiSessionPathReference(expectedState.sessionId)
    ? expectedState.sessionId
    : !isPiSessionPathReference(expectedTarget)
      ? expectedTarget
      : null;
  let compared = false;

  if (expectedFile && reported.sessionFile) {
    compared = true;
    if (!samePiTargetPath(expectedFile, reported.sessionFile, target)) return false;
  }
  if (expectedId && reported.sessionId) {
    compared = true;
    if (expectedId !== reported.sessionId) return false;
  }
  return compared;
}

function findLastRoleId(
  entries: ReturnType<typeof resolvePiActivePath>,
  role: string,
): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (getString(entries[index].message?.role) === role) {
      return entries[index].id ?? null;
    }
  }
  return null;
}

function getRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function cloneRecord(
  value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
