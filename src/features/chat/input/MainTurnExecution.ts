import { Notice } from 'obsidian';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import type { ProviderExecutionEvent, ProviderTurnEventScope } from '@/core/execution';
import { formatPriorConversationRelay } from '@/core/prompt/priorConversationRelay';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import { decodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import type { ChatMessage, ImageAttachment } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ChatSettings } from '@/features/chat/ChatSettings';
import type { SessionComposerPort } from '@/features/chat/composer/SessionComposer';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { FirstTurnAdmission } from '@/features/chat/conversation/FirstTurnAdmission';
import {
  buildChatExecutionConfiguration,
  getChatWorkingDirectory,
  resolveChatSystemInstructions,
} from '@/features/chat/execution/chatExecutionConfiguration';
import {
  type ChatExecutionCoordinator,
  ChatExecutionPreHandoffError,
  type ChatTurnSubmission,
} from '@/features/chat/execution/ChatExecutionCoordinator';
import { resolveSessionInstructions } from '@/features/chat/execution/projectInstructions';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { hasResponseOutput } from '@/features/chat/rendering/ResponseLayout';
import type { ChatState } from '@/features/chat/state/ChatState';
import { captureSelectionSnapshots, createQueuedMessage } from '@/features/chat/state/chatTurnRequest';
import type { ChatTurnRequest, TabReviewOutcome } from '@/features/chat/state/types';
import { type MessageProvenance, ResponseStream } from '@/features/chat/turns/ResponseStream';
import type { StreamController } from '@/features/chat/turns/StreamController';
import type { TurnCancelReason, TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import type { TurnQueue } from '@/features/chat/turns/TurnQueue';
import type { TurnSteering } from '@/features/chat/turns/TurnSteering';
import { t } from '@/i18n/i18n';
import { toError } from '@/utils/error';

/** Why a session message never reached its recipient's provider. */
export type SessionMessageUnsentReason = TurnCancelReason | 'failed' | 'deferred' | 'deleted' | 'archived';

/** The recipient's mailbox defers a session message while competing work runs. */
export class SessionMessageDeferredError extends Error {}

/** A main turn admitted for execution, with everything captured when it was admitted. */
export interface MainTurn {
  origin: 'user' | 'session-message';
  onUnsent?: (reason: SessionMessageUnsentReason) => void;
  displayContent: string;
  request: ChatTurnRequest;
  images?: ImageAttachment[];
  /**
   * `consume` clears the main draft before native navigation can yield; `consumed` was cleared at
   * admission. Both commit a pending branch draft first; `none` never touches the composer.
   */
  composerDraft: 'consume' | 'consumed' | 'none';
  /** Only unqueued submissions retain the originating interaction lifetime. */
  assertBeforeHandoff?: () => void;
  onDelivery?: (accepted: boolean) => void;
}

export interface MainTurnExecutionDeps {
  plugin: ChatFeatureHost;
  state: ChatState;
  renderer: MessageRenderer | null;
  streamController: StreamController;
  conversationController: ConversationController;
  drafts: SessionComposerPort;
  turns: TurnCoordinator;
  steering: TurnSteering;
  queue: TurnQueue;
  firstTurn: FirstTurnAdmission;
  getWelcomeEl: () => HTMLElement | null;
  generateId: () => string;
  getSettings: () => Readonly<ChatSettings>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  getProviderId: () => ProviderId;
  /** Returns true if ready. */
  ensureExecutionInitialized: () => Promise<boolean>;
  /** Captures a review reporter when a terminal provider turn becomes visible. */
  captureReviewableSettlement?: (outcome: TabReviewOutcome) => () => void;
  isClosing: () => boolean;
  canStartTurn: () => boolean;
  isMultiAgentModeEnabled?: () => boolean;
  /** An invalidated turn expires every live question it asked. */
  onInvalidated: () => void;
}

/**
 * Owns one main turn from admission through settlement: the transcript projection and its
 * rollback, the response stream with its provider message boundaries, delivery, and the
 * review a continuation defers until it settles.
 */
/**
 * How a handed-off turn ended, decided from its result or error. `unsent` was rolled back and its input
 * returned; `invalidated` no longer owns its stream; only `response` finalizes its reply.
 */
type MainTurnEnd =
  | { readonly kind: 'unsent'; readonly invalidated: boolean }
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'response'; readonly outcome: 'completed' | 'cancelled' | 'failed' | 'ended' };

export class MainTurnExecution {
  private readonly responseStream: ResponseStream;
  private sawInitialProviderUserMessage = false;
  private awaitingProviderAssistantStart = false;
  private activeDelivery: MainTurn['onDelivery'];
  #running = false;
  #activeTurnStart: ChatMessage | null = null;
  private deferredReviewableSettlement: {
    conversationId: string | null;
    report: () => void;
  } | null = null;

  constructor(private readonly deps: MainTurnExecutionDeps) {
    this.responseStream = new ResponseStream({
      state: deps.state, get renderer() { return deps.renderer; }, stream: deps.streamController, turns: deps.turns,
      createMessageId: () => deps.generateId(),
    });
  }

  async handleEvent(event: ProviderExecutionEvent): Promise<void> {
    if (event.type === 'turn_started' && event.accepted) this.activeDelivery?.(true);
    const assistant = this.responseStream.active;
    if (!assistant) return;
    if (event.type === 'user_message_started' || event.type === 'assistant_message_started') this.responseStream.observe(event);
    if (event.type === 'user_message_started') {
      await this.#handleProviderUserMessageStart(event.content ?? '', event.nativeUserMessageId, event.inputId, event.scope);
      return;
    }
    if (event.type === 'assistant_message_started') {
      await this.#handleProviderAssistantMessageStart(event.scope);
      return;
    }
    await this.responseStream.handleEvent(event);
  }

  /**
   * Where settled history ends in `messages`: before this turn's submission, or everything when no turn
   * runs here yet. Null while a running turn may still rewrite the transcript before placing its submission.
   */
  settledTranscriptEnd(messages: readonly ChatMessage[]): number | null {
    if (!this.#running) return messages.length;
    const start = this.#activeTurnStart ? messages.indexOf(this.#activeTurnStart) : -1;
    return start < 0 ? null : start;
  }

  async run(turn: MainTurn, signal: AbortSignal): Promise<void> {
    this.#running = true;
    try {
      await this.#run(turn, signal);
    } finally {
      this.#running = false;
      this.#activeTurnStart = null;
    }
  }

  async #run(turn: MainTurn, signal: AbortSignal): Promise<void> {
    const { state, streamController, conversationController } = this.deps;
    const { displayContent, request: turnRequest, images: imagesForMessage } = turn;
    const isCompact = parseCompactCommand(turnRequest.text) !== null;
    const restoreUnsentInput = (request: ChatTurnRequest, merge = true, unsentReason: SessionMessageUnsentReason = 'failed'): void => {
      if (turn.origin === 'session-message') {
        const reason: unknown = signal.aborted ? signal.reason : unsentReason;
        turn.onUnsent?.(reason === 'user' || reason === 'shutdown' || reason === 'new-conversation' || reason === 'deferred' ? reason : 'failed');
        return;
      }
      // Unadmitted interaction replies stay with their prompt; queued replies use normal draft recovery.
      if (turn.assertBeforeHandoff) return;
      // Restore later submissions first so this turn precedes them and any newer unsent draft.
      this.deps.queue.restoreToComposer();
      this.deps.queue.returnMessageToComposer(createQueuedMessage(displayContent, request), { merge });
    };
    // Capture and consume the main submission before native navigation can yield
    // and the shared composer can switch to another destination.
    if (turn.composerDraft !== 'none') {
      if (turn.composerDraft === 'consume') this.deps.drafts.consume('main');
      if (conversationController.hasBranchDraft) {
        const committed = await conversationController.commitBranchDraft(signal);
        if (committed.status !== 'committed' || signal.aborted || !this.deps.canStartTurn()) {
          restoreUnsentInput(turnRequest);
          return;
        }
      }
    }

    if (turn.origin === 'user') state.acknowledgeReview();

    let turnConversationId = state.currentConversationId;
    this.deps.steering.finishTurn(turnConversationId);

    const streamGeneration = this.deps.turns.beginResponse();
    streamController.beginResponse();

    // Hide welcome message when sending first message
    const welcomeEl = this.deps.getWelcomeEl();
    if (welcomeEl) {
      welcomeEl.addClass('claudian-hidden');
    }

    const messagesBeforeTurn = state.messages;
    const admission = this.deps.firstTurn.begin(messagesBeforeTurn, isCompact);
    const hadPendingConversationSave = state.hasPendingConversationSave;

    const sender = turn.origin === 'session-message' ? decodeSessionMessage(turnRequest.text) : null;
    const initialProvenance = this.#resolveActiveProvenance();
    const userMsg: ChatMessage = {
      id: this.deps.generateId(),
      role: 'user',
      ...(sender ? { sessionMessage: { from: sender.from, sessionId: sender.sessionId } } : {}),
      ...initialProvenance,
      content: displayContent,
      displayContent,                // Original user input (for UI display)
      timestamp: Date.now(),
      images: imagesForMessage,
    };
    state.addMessage(userMsg);
    this.#activeTurnStart = userMsg;
    state.markConversationDirty();
    this.deps.renderer?.addMessage(userMsg);
    // The user's own turn lands at the bottom and re-arms following; another session's keeps the reader's place.
    if (turn.origin === 'user') this.deps.renderer?.follow.reveal();

    const rollbackFailedTurn = (assistantMsg?: ChatMessage): void => {
      // Admission can overlap independent background output. Only this unaccepted submission is rolled back.
      const owned = new Set([userMsg.id, assistantMsg?.id]);
      const retained = state.messages.filter(message => {
        if (!owned.has(message.id)) return true;
        this.deps.renderer?.removeMessage(message.id);
        return false;
      });
      state.messages = retained;
      if (!hadPendingConversationSave && !retained.some(message => !messagesBeforeTurn.includes(message))) {
        state.discardPendingConversationSave();
      }
      this.#resetTurnStreamingState();
      if (retained.length === 0) this.deps.getWelcomeEl()?.removeClass('claudian-hidden');
    };

    const restoreCancelledInput = (assistantMsg?: ChatMessage): boolean => {
      if (!signal.aborted) return false;
      restoreUnsentInput(turnRequest);
      rollbackFailedTurn(assistantMsg);
      this.responseStream.clear();
      this.#resetProviderMessageBoundaryState();
      this.reportDeferredReview();
      return true;
    };

    try {
      await admission.ensureConversation(() => ({
        providerId: this.deps.getProviderId(),
        model: this.deps.getSettings().model || undefined,
      }));
      if ((turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal)) || restoreCancelledInput()) return;
      await admission.titleFirstTurn();
      if ((turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal)) || restoreCancelledInput()) return;
    } catch (error) {
      admission.rollbackIfUncreated();
      restoreUnsentInput(turnRequest);
      rollbackFailedTurn();
      throw error;
    }
    turnConversationId = state.currentConversationId;
    const admittedTurnRequest = admission.bind(turnRequest);
    const activeProvenance = this.#resolveActiveProvenance();
    Object.assign(userMsg, activeProvenance);

    const assistantMsg = this.responseStream.start(undefined, activeProvenance);
    this.sawInitialProviderUserMessage = false;
    this.awaitingProviderAssistantStart = true;

    streamController.thinkingIndicator.show(
      isCompact ? 'Compacting...' : undefined,
      isCompact ? 'claudian-thinking--compact' : undefined,
    );
    state.responseStartTime = performance.now();

    let end: MainTurnEnd = { kind: 'response', outcome: 'ended' };
    let accepted = false;
    /** Reports this turn's reviewable settlement; null when it has none. */
    let reviewReporter: (() => void) | null = null;
    let scheduledContinuation = false;

    const rollbackUnstartedTurn = (): void => {
      restoreUnsentInput(admittedTurnRequest);
      rollbackFailedTurn(assistantMsg);
      this.responseStream.clear();
      this.#resetProviderMessageBoundaryState();
      this.reportDeferredReview();
    };

    // Lazy initialization: bind and prepare execution on the first provider action.
    const ready = await this.deps.ensureExecutionInitialized();
    if ((turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal, assistantMsg.id)) || restoreCancelledInput(assistantMsg)) return;
    if (!ready) {
      if ((turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal, assistantMsg.id))) return;
      new Notice(t('chat.executionNotices.initializeFailed'));
      rollbackUnstartedTurn();
      return;
    }

    const coordinator = this.deps.getExecutionCoordinator();
    if (!coordinator) {
      new Notice(t('chat.executionNotices.unavailable'));
      rollbackUnstartedTurn();
      return;
    }

    try {
      userMsg.content = admittedTurnRequest.text;
      userMsg.linkedContentPath = admittedTurnRequest.linkedContentPath;
      this.activeDelivery = turn.onDelivery;
      const submission = await this.createSubmission(
        displayContent,
        admittedTurnRequest,
        userMsg,
        assistantMsg,
      );
      if (turn.assertBeforeHandoff) submission.assertBeforeHandoff = turn.assertBeforeHandoff;
      const result = await coordinator.execute(submission, signal);
      if (result.status === 'completed') {
        end = { kind: 'response', outcome: 'completed' };
        const checkpoint = result.nativeAssistantMessageId ?? result.nativeCheckpointId;
        const finalAssistant = this.responseStream.active ?? assistantMsg;
        finalAssistant.completedAt = Date.now();
        if (checkpoint) {
          // The execution binding points to the original projection, before native message splits.
          if (finalAssistant !== assistantMsg && assistantMsg.assistantMessageId === checkpoint) {
            delete assistantMsg.assistantMessageId;
          }
          finalAssistant.assistantMessageId = checkpoint;
        }
      }
      const rolledBack = !result.accepted && turn.origin === 'session-message';
      if (rolledBack) {
        restoreUnsentInput(admittedTurnRequest);
        rollbackFailedTurn(assistantMsg);
      }
      accepted = result.accepted;
      if (result.accepted) turn.onDelivery?.(true);
      if (result.status === 'completed' || (result.status === 'error' && result.accepted)) {
        reviewReporter = this.deps.captureReviewableSettlement?.(
          result.status === 'error' ? 'error' : 'completed',
        ) ?? null;
      }
      if (result.status === 'invalidated') this.deps.onInvalidated();
      if (rolledBack) {
        end = { kind: 'unsent', invalidated: result.status === 'invalidated' };
      } else if (result.status === 'cancelled') {
        end = { kind: 'response', outcome: 'cancelled' };
      } else if (result.status === 'invalidated') {
        end = { kind: 'invalidated' };
      } else if (result.status === 'error' && result.error) {
        // A rolled-back unsent turn has no reply left to carry the error; its input returns for retry.
        end = { kind: 'response', outcome: 'failed' };
        await streamController.appendError(result.error.message, undefined, this.responseStream.active ?? assistantMsg);
      }
    } catch (error) {
      if (error instanceof ChatExecutionPreHandoffError) {
        if (!turn.assertBeforeHandoff && (turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal, assistantMsg.id))) return;
        const deferred = error.cause instanceof SessionMessageDeferredError;
        restoreUnsentInput(admittedTurnRequest, true, deferred ? 'deferred' : 'failed');
        rollbackFailedTurn(assistantMsg);
        end = { kind: 'unsent', invalidated: end.kind === 'invalidated' };
        if (deferred) scheduledContinuation = this.deps.queue.scheduleContinuation();
        if (!signal.aborted && !deferred) new Notice(error.userMessage ?? t('chat.executionNotices.unsentFallback'));
        this.reportDeferredReview();
      } else {
        if (end.kind === 'response') end = { kind: 'response', outcome: 'failed' };
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        await streamController.appendError(errorMsg, undefined, this.responseStream.active ?? assistantMsg);
        reviewReporter = this.deps.captureReviewableSettlement?.('error') ?? null;
      }
    } finally {
      this.activeDelivery = undefined;
      const finalAssistantMsg = this.responseStream.active ?? assistantMsg;

      // ALWAYS clear the timer interval, even on stream invalidation (prevents memory leaks).
      // An invalidated turn that still owns the stream also withdraws its pending indicator.
      if (state.streamGeneration === streamGeneration) streamController.thinkingIndicator.hide();
      else streamController.thinkingIndicator.stopElapsedTimer();

      let interrupted = false;
      try {
        // Only the response generation that still owns the stream may finalize it.
        if (end.kind === 'response' && state.streamGeneration === streamGeneration) {
          // Native completion wins over a cancel that reached the provider too late.
          interrupted = end.outcome === 'cancelled' || (state.cancelRequested && end.outcome !== 'completed');
          await this.responseStream.finish(finalAssistantMsg, { interrupted, failed: end.outcome === 'failed' });

          const saveExtras = accepted ? { resumeAtMessageId: undefined } : undefined;
          await conversationController.save(true, saveExtras).catch(error => {
            // No continuation was admitted: leave its unsent input available for an explicit retry.
            this.deps.queue.restoreToComposer();
            throw error;
          });
          const userMsgIndex = state.messages.indexOf(userMsg);
          this.deps.renderer?.refreshActionButtons(userMsg, state.messages, userMsgIndex >= 0 ? userMsgIndex : undefined);
          if (interrupted && this.#isUnansweredUserStop(turn, isCompact, userMsg, signal, turnConversationId)) {
            // Stop restored queued input already; the withdrawn prompt goes back ahead of it, as unsent input does.
            const draft = createQueuedMessage(displayContent, admittedTurnRequest);
            await conversationController.withdrawStoppedPrompt(userMsg.id, () => {
              this.deps.queue.returnMessageToComposer(draft, { merge: true });
            });
          }
          if (interrupted || end.outcome !== 'completed') {
            this.deps.queue.haltPipelineOnIncompleteTurn();
          }
          scheduledContinuation = this.deps.queue.scheduleContinuation();
        }

        if (end.kind === 'invalidated' || (end.kind === 'unsent' && end.invalidated)) {
          this.deps.steering.clearCurrentUi();
          this.deps.queue.updateIndicator();
        }
      } finally {
        const currentReporter = !interrupted && state.streamGeneration === streamGeneration
          ? reviewReporter : null;
        if (scheduledContinuation) {
          this.#deferReviewableSettlement(currentReporter);
        } else {
          this.#reportCurrentOrDeferredReviewableSettlement(currentReporter);
        }

        this.deps.steering.finishTurn(turnConversationId);
        this.responseStream.clear();
        this.#resetProviderMessageBoundaryState();
      }
    }
  }

  async createSubmission(
    displayContent: string,
    request: ChatTurnRequest,
    user?: ChatMessage,
    assistant?: ChatMessage,
  ): Promise<ChatTurnSubmission> {
    const { plugin, state } = this.deps;
    const settings = { ...this.deps.getSettings() };
    const { systemPrompt, mediaFolder, userName } = plugin.settings;
    const providerId = this.deps.getProviderId();
    const workingDirectory = this.deps.getExecutionCoordinator()?.workingDirectory ?? getChatWorkingDirectory(plugin);
    // Membership and project edits apply from the next submission; a steer joins with the same prompt.
    const conversationId = state.currentConversationId;
    const multiAgentActive = this.deps.isMultiAgentModeEnabled?.() ?? true;
    const sessionInstructions = resolveSessionInstructions(
      plugin.projects,
      conversationId ? plugin.getConversationSummary(conversationId) : null,
      multiAgentActive ? plugin.roles : undefined,
    );

    const submission = this.#captureSubmission(displayContent, request, user, assistant);
    const executionWorkingDirectory = await ProviderRegistry.resolveExecutionWorkingDirectory(plugin.providerHost, providerId, workingDirectory);
    return {
      ...submission,
      configuration: {
        ...buildChatExecutionConfiguration(settings, resolveChatSystemInstructions(
          { systemPrompt, mediaFolder, userName }, executionWorkingDirectory, sessionInstructions,
        )),
        promptSuggestions: true,
      },
    };
  }

  createSteerSubmission(displayContent: string, request: ChatTurnRequest): ChatTurnSubmission {
    const systemInstructions = this.deps.getExecutionCoordinator()?.systemInstructions;
    if (!systemInstructions) throw new Error('There is no active turn to steer.');
    return {
      ...this.#captureSubmission(displayContent, request),
      configuration: buildChatExecutionConfiguration(this.deps.getSettings(), systemInstructions),
    };
  }

  #resolveActiveProvenance(): MessageProvenance {
    const { plugin, state, conversationController } = this.deps;
    const summary = state.currentConversationId ? plugin.getConversationSummary(state.currentConversationId) : null;
    const multiAgentActive = this.deps.isMultiAgentModeEnabled?.() ?? true;
    const providerId = this.deps.getProviderId();
    const model = summary?.selectedModel || this.deps.getSettings().model || undefined;
    const roleId = multiAgentActive
      ? (summary ? summary.roleId : (conversationController.role.roleId ?? undefined))
      : undefined;
    const segmentIndex = summary?.segmentCount
      ?? (summary as { readonly segments?: readonly unknown[] } | null)?.segments?.length
      ?? 0;
    return {
      segmentIndex,
      responderProviderId: providerId,
      ...(model ? { responderModel: model } : {}),
      ...(roleId ? { responderRoleId: roleId } : {}),
    };
  }

  #captureSubmission(
    displayContent: string,
    request: ChatTurnRequest,
    user?: ChatMessage,
    assistant?: ChatMessage,
  ): Omit<ChatTurnSubmission, 'configuration'> {
    const images = [...(request.images ?? [])];
    const selections = captureSelectionSnapshots(request);
    const allPrior = user && assistant
      ? this.deps.state.messages.slice(0, -2)
      : [...this.deps.state.messages];
    const activeSegIdx = this.#resolveActiveProvenance().segmentIndex ?? 0;
    const currentSegmentMessages = activeSegIdx > 0
      ? allPrior.filter(message => (message.segmentIndex ?? 0) >= activeSegIdx)
      : allPrior;
    const priorSegmentMessages = activeSegIdx > 0
      ? allPrior.filter(message => (message.segmentIndex ?? 0) < activeSegIdx)
      : [];
    const priorConversationContext = activeSegIdx > 0
      && currentSegmentMessages.length === 0
      && priorSegmentMessages.length > 0
      ? formatPriorConversationRelay(priorSegmentMessages, {
        resolveRoleName: id => (id ? this.deps.plugin.roles.get(id)?.name : undefined),
        resolveProviderName: pid => (
          pid && ProviderRegistry.getRegisteredProviderIds().includes(pid)
            ? ProviderRegistry.getProviderDisplayName(pid)
            : pid
        ),
      })
      : undefined;

    return {
      canonicalText: request.text,
      context: {
        ...(selections.length ? { selections } : {}),
        ...(request.sessionReferences?.length ? { sessionReferences: request.sessionReferences } : {}),
        ...(request.linkedContentPath
          ? { linkedContent: { path: request.linkedContentPath } }
          : {}),
        ...(priorConversationContext ? { priorConversationContext } : {}),
      },
      conversationHistory: currentSegmentMessages,
      images,
      submissionId: this.deps.generateId(),
      ...(user && assistant ? { messages: { assistant, user } } : {}),
      rawDisplayText: displayContent,
      timestamp: user?.timestamp ?? Date.now(),
      toolPolicy: { kind: 'provider-default' },
    };
  }

  // ============================================
  // Deferred review
  // ============================================

  reportDeferredReview(): void {
    if (!this.#hasDeferredReviewableSettlement()) return;
    const deferred = this.deferredReviewableSettlement;
    this.clearDeferredReview();
    deferred?.report();
  }

  clearDeferredReview(): void {
    this.deferredReviewableSettlement = null;
  }

  /** A review deferred for another conversation can no longer be reported here. */
  discardStaleDeferredReview(): void {
    if (
      this.deferredReviewableSettlement !== null
      && this.deferredReviewableSettlement.conversationId
        !== this.deps.state.currentConversationId
    ) {
      this.clearDeferredReview();
    }
  }

  #deferReviewableSettlement(report: (() => void) | null): void {
    if (!report) return;
    this.deferredReviewableSettlement = {
      conversationId: this.deps.state.currentConversationId,
      report,
    };
  }

  #hasDeferredReviewableSettlement(): boolean {
    this.discardStaleDeferredReview();
    return this.deferredReviewableSettlement !== null;
  }

  #reportCurrentOrDeferredReviewableSettlement(
    currentReporter: (() => void) | null,
  ): void {
    const reporter = currentReporter
      ?? (this.#hasDeferredReviewableSettlement()
        ? this.deferredReviewableSettlement?.report ?? null
        : null);
    this.clearDeferredReview();
    reporter?.();
  }

  // ============================================
  // Provider message boundaries
  // ============================================

  #resetProviderMessageBoundaryState(): void {
    this.sawInitialProviderUserMessage = false;
    this.awaitingProviderAssistantStart = false;
  }

  async #handleProviderUserMessageStart(
    content: string,
    nativeUserMessageId: string | undefined,
    inputId: string | undefined,
    scope: ProviderTurnEventScope,
  ): Promise<void> {
    // The turn's own input echo is already projected.
    if (!this.sawInitialProviderUserMessage) {
      this.sawInitialProviderUserMessage = true;
      return;
    }

    const echo = this.deps.steering.claimProviderEcho(nativeUserMessageId, inputId);
    const acceptanceError = await echo.acceptance;
    const expected = echo.expected;

    const previousAssistant = this.responseStream.active;
    const shouldDiscardPlaceholder = this.#shouldDiscardPendingAssistantPlaceholder(previousAssistant);
    if (previousAssistant) {
      if (shouldDiscardPlaceholder) {
        this.#discardStreamingAssistantMessage(previousAssistant.id);
      } else {
        await this.responseStream.flush(previousAssistant);
      }
    }
    this.deps.streamController.thinkingIndicator.hide();

    const displayContent = expected?.displayContent ?? content;
    const persistedContent = expected?.persistedContent ?? displayContent;
    const images = expected?.images;
    if (displayContent || expected?.persistedContent || (images?.length ?? 0) > 0) {
      // A steered session message keeps its sender, as history replay decodes it.
      const sender = decodeSessionMessage(persistedContent);
      const userMessage: ChatMessage = {
        id: this.deps.generateId(),
        role: 'user',
        ...(sender ? { sessionMessage: { from: sender.from, sessionId: sender.sessionId } } : {}),
        content: persistedContent,
        displayContent,
        timestamp: Date.now(),
        linkedContentPath: expected?.linkedContentPath,
        images,
        ...(nativeUserMessageId ? { userMessageId: nativeUserMessageId } : {}),
      };
      this.deps.state.addMessage(userMessage);
      this.deps.renderer?.addMessage(userMessage);
    }
    echo.settle();

    this.responseStream.start(scope);
    this.deps.streamController.thinkingIndicator.show();
    this.deps.state.responseStartTime = performance.now();
    this.awaitingProviderAssistantStart = true;
    if (acceptanceError) throw toError(acceptanceError, 'Provider user message failed');
  }

  async #handleProviderAssistantMessageStart(scope: ProviderTurnEventScope): Promise<void> {
    if (this.awaitingProviderAssistantStart) {
      this.awaitingProviderAssistantStart = false;
      return;
    }

    const previousAssistant = this.responseStream.active;
    if (previousAssistant) {
      await this.responseStream.flush(previousAssistant);
    }

    this.responseStream.start(scope);
    this.deps.streamController.thinkingIndicator.show();
  }

  #shouldDiscardPendingAssistantPlaceholder(message: ChatMessage | null): boolean {
    return this.awaitingProviderAssistantStart
      && !!message
      && !message.content.trim()
      && (message.toolCalls?.length ?? 0) === 0
      && (message.contentBlocks?.length ?? 0) === 0;
  }

  /**
   * The user's own prompt was stopped before anything came back: every message after it is an
   * output-free reply (no text, thinking, tool, notification or steer) and no steer is pending, so
   * withdrawing it loses nothing.
   */
  #isUnansweredUserStop(
    turn: MainTurn,
    isCompact: boolean,
    userMsg: ChatMessage,
    signal: AbortSignal,
    conversationId: string | null,
  ): boolean {
    const { state } = this.deps;
    if (turn.origin !== 'user' || turn.assertBeforeHandoff || isCompact || signal.reason !== 'user') return false;
    if (this.deps.isClosing() || state.currentConversationId !== conversationId) return false;
    // A steer the provider may have taken lands after the prompt, so a withdraw would drop it unseen.
    const steer = this.deps.steering.current;
    if (steer && steer.providerDisposition !== 'definitely-unsent') return false;
    if (!ProviderRegistry.getCapabilities(this.deps.getProviderId()).rewindModes?.includes('conversation')) return false;
    const replies = state.messages.slice(state.messages.indexOf(userMsg) + 1);
    return state.messages.includes(userMsg) && replies.length > 0
      && replies.every(message => message.role === 'assistant' && !hasResponseOutput(message));
  }

  // ============================================
  // Rollback
  // ============================================

  #retainUnsentTurnOnClose(signal: AbortSignal, assistantMessageId?: string): boolean {
    if (!this.deps.isClosing() && signal.reason !== 'shutdown') return false;
    // Teardown retains submitted input in the in-memory conversation projection.
    // The closing composer cannot receive a retry; native history remains provider-owned.
    if (assistantMessageId) this.#discardStreamingAssistantMessage(assistantMessageId);
    this.responseStream.clear();
    this.#resetProviderMessageBoundaryState();
    this.#resetTurnStreamingState();
    return true;
  }

  #discardStreamingAssistantMessage(messageId: string): void {
    const { state, renderer } = this.deps;
    state.messages = state.messages.filter((message) => message.id !== messageId);
    renderer?.removeMessage(messageId);
    state.resetStreamingPresentation();
  }

  #resetTurnStreamingState(): void {
    const { state, streamController } = this.deps;
    streamController.thinkingIndicator.hide();
    this.deps.turns.settle();
    state.resetStreamingPresentation();
    streamController.subagents.releaseManaged();
  }

}
