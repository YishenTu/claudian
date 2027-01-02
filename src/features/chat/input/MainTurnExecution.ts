import { Notice } from 'obsidian';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import { type ProviderExecutionEvent, ProviderExecutionTransitionError, type ProviderTurnEventScope } from '@/core/execution';
import { sessionMessageSender } from '@/core/messaging/sessionMessageEnvelope';
import { type ChatSettings, conversationSelections } from '@/core/providers/ChatSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import type { ChatMessage, ConversationSelections, ImageAttachment } from '@/core/types';
import type { SessionMessageSender } from '@/core/types/chat';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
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
  ChatHistoryReplacementBlockedError,
  ChatHistoryUnavailableError,
  type ChatTurnSubmission,
} from '@/features/chat/execution/ChatExecutionCoordinator';
import { resolveSessionInstructions } from '@/features/chat/execution/SessionInstructions';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { hasResponseOutput } from '@/features/chat/rendering/ResponseLayout';
import type { ChatState } from '@/features/chat/state/ChatState';
import { captureSelectionSnapshots, createQueuedMessage } from '@/features/chat/state/chatTurnRequest';
import type { ChatTurnRequest, TabReviewOutcome } from '@/features/chat/state/types';
import { ResponseStream } from '@/features/chat/turns/ResponseStream';
import type { StreamController } from '@/features/chat/turns/StreamController';
import type { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import type { TurnQueue } from '@/features/chat/turns/TurnQueue';
import type { TurnSteering } from '@/features/chat/turns/TurnSteering';
import { t } from '@/i18n/i18n';
import { toError } from '@/utils/error';

/** Only definitely unsent messages return to the mailbox for a decision. */
export type UnsentMessageDisposition = 'deferred' | 'retry-history' | 'discarded';

/** The recipient's mailbox defers a session message while competing work runs. */
export class SessionMessageDeferredError extends Error {}

/** The first provider action could not bind and prepare execution; nothing was sent. */
class ExecutionInitializationError extends ChatExecutionPreHandoffError {}

/** A main turn admitted for execution, with everything captured when it was admitted. */
export interface MainTurn {
  origin: 'user' | 'mailbox';
  /** The session a mailbox message is from; absent for the user's own words. */
  sender?: SessionMessageSender;
  onUnsent?: (disposition: UnsentMessageDisposition) => void;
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
  plugin: ChatSessionHost;
  state: ChatState;
  renderer: MessageRenderer | null;
  streamController: StreamController;
  conversationController: ConversationController;
  drafts: ComposerDraftController;
  turns: TurnCoordinator;
  steering: TurnSteering;
  queue: TurnQueue;
  firstTurn: FirstTurnAdmission;
  getWelcomeEl: () => HTMLElement | null;
  generateId: () => string;
  getSettings: () => Readonly<ChatSettings>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  getProviderId: () => ProviderId;
  /** Returns true if ready, false when the session closed; throws why it could not initialize. */
  ensureExecutionInitialized: () => Promise<boolean>;
  /** Captures a review reporter when a terminal provider turn becomes visible. */
  captureReviewableSettlement?: (outcome: TabReviewOutcome) => () => void;
  isClosing: () => boolean;
  canStartTurn: () => boolean;
  /** An invalidated turn expires every live question it asked. */
  onInvalidated: () => void;
}

/**
 * How a handed-off turn ended, decided from its result or error. `unsent` was rolled back and its input
 * returned; `invalidated` no longer owns its stream; only `response` finalizes its reply.
 */
type MainTurnEnd =
  | { readonly kind: 'unsent'; readonly invalidated: boolean }
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'response'; readonly outcome: 'completed' | 'cancelled' | 'failed' | 'ended'; readonly accepted: boolean };

/**
 * Owns one main turn from admission through settlement: the transcript projection and its
 * rollback, the response stream with its provider message boundaries, delivery, and the
 * review a continuation defers until it settles.
 */
export class MainTurnExecution {
  private readonly responseStream: ResponseStream;
  #submission:
    | { phase: 'idle' | 'preparing' }
    | { phase: 'projected'; message: ChatMessage } = { phase: 'idle' };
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
    if (!this.responseStream.active) return;
    if (event.type === 'user_message_started') {
      if (this.responseStream.acceptUserStart(event) === 'prompt') return;
      await this.#handleProviderUserMessageStart(event.content ?? '', event.nativeUserMessageId, event.inputId, event.scope);
      return;
    }
    if (event.type === 'assistant_message_started') {
      if (await this.responseStream.acceptAssistantStart(event)) {
        this.deps.streamController.thinkingIndicator.show();
      }
      return;
    }
    await this.responseStream.handleEvent(event);
  }

  /**
   * Where settled history ends in `messages`: before this turn's submission, or everything when no turn
   * runs here yet. Null while a running turn may still rewrite the transcript before placing its submission.
   */
  settledTranscriptEnd(messages: readonly ChatMessage[]): number | null {
    if (this.#submission.phase === 'idle') return messages.length;
    if (this.#submission.phase !== 'projected') return null;
    const start = messages.indexOf(this.#submission.message);
    return start < 0 ? null : start;
  }

  async run(turn: MainTurn, signal: AbortSignal): Promise<void> {
    this.#submission = { phase: 'preparing' };
    try {
      await this.#run(turn, signal);
    } finally {
      this.#submission = { phase: 'idle' };
    }
  }

  async #run(turn: MainTurn, signal: AbortSignal): Promise<void> {
    const { state, streamController, conversationController } = this.deps;
    const { displayContent, request: turnRequest, images: imagesForMessage } = turn;
    const isCompact = parseCompactCommand(turnRequest.text) !== null;
    const restoreUnsentInput = (request: ChatTurnRequest, disposition: UnsentMessageDisposition = 'discarded'): void => {
      if (turn.origin === 'mailbox') {
        turn.onUnsent?.(signal.aborted ? 'discarded' : disposition);
        return;
      }
      // Unadmitted interaction replies stay with their prompt; queued replies use normal draft recovery.
      if (turn.assertBeforeHandoff) return;
      // Restore later submissions first so this turn precedes them and any newer unsent draft.
      this.deps.queue.restoreToComposer();
      this.deps.queue.returnMessageToComposer(createQueuedMessage(displayContent, request), conversationController.isPreviewingBranch);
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

    const userMsg: ChatMessage = {
      id: this.deps.generateId(),
      role: 'user',
      ...(turn.sender ? { sessionMessage: turn.sender } : {}),
      content: displayContent,
      displayContent,                // Original user input (for UI display)
      timestamp: Date.now(),
      images: imagesForMessage,
    };
    state.addMessage(userMsg);
    this.#submission = { phase: 'projected', message: userMsg };
    state.markConversationDirty();
    if (turn.origin === 'user') this.deps.renderer?.addPrompt(userMsg);
    else this.deps.renderer?.addMessage(userMsg);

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
      this.reportDeferredReview();
      return true;
    };

    try {
      await admission.ensureConversation(() => {
        const settings = this.deps.getSettings();
        return {
          providerId: this.deps.getProviderId(),
          selectedModel: settings.model || undefined,
          ...conversationSelections(settings),
        };
      });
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

    const assistantMsg = this.responseStream.start(turn.onDelivery);

    streamController.thinkingIndicator.show(
      isCompact ? 'Compacting...' : undefined,
      isCompact ? 'claudian-thinking--compact' : undefined,
    );
    state.responseStartTime = performance.now();

    let end: MainTurnEnd = { kind: 'response', outcome: 'ended', accepted: false };
    // Review can be deferred by a continuation even when this submission was rolled back.
    let reviewReporter: (() => void) | null = null;
    let scheduledContinuation = false;

    const providerId = this.deps.getProviderId();
    /** A later change means a transition ended the session prepared here. The provider's first start also counts one. */
    let preparedGeneration: number | undefined;
    try {
      const coordinator = await this.#prepareCoordinator(signal);
      if (turn.origin === 'mailbox') preparedGeneration = coordinator.getProviderGeneration(providerId);
      userMsg.content = admittedTurnRequest.text;
      userMsg.linkedContentPath = admittedTurnRequest.linkedContentPath;
      const submission = await this.createSubmission(displayContent, admittedTurnRequest, userMsg, assistantMsg).catch(error => {
        // All mailbox preparation failures precede provider execution, including workspace resolution.
        if (turn.origin !== 'mailbox' || error instanceof ChatExecutionPreHandoffError) throw error;
        throw new ChatExecutionPreHandoffError(error);
      });
      if (turn.assertBeforeHandoff) submission.assertBeforeHandoff = turn.assertBeforeHandoff;
      const result = await coordinator.execute(submission, signal);
      end = result.status === 'invalidated'
        ? { kind: 'invalidated' }
        : { kind: 'response', outcome: result.status === 'error' ? 'failed' : result.status, accepted: result.accepted };
      if (result.status === 'completed') {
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
      if (!result.accepted && turn.origin === 'mailbox') {
        // Stop or transport loss can beat the provider's acknowledgement. Only a definite
        // pre-handoff rejection below can tell the sender it is safe to retry.
        rollbackFailedTurn(assistantMsg);
        end = { kind: 'unsent', invalidated: result.status === 'invalidated' };
      }
      if (result.accepted) turn.onDelivery?.(true);
      if (result.status === 'completed' || (result.status === 'error' && result.accepted)) {
        reviewReporter = this.deps.captureReviewableSettlement?.(
          result.status === 'error' ? 'error' : 'completed',
        ) ?? null;
      }
      if (result.status === 'invalidated') this.deps.onInvalidated();
      if (end.kind === 'response' && result.status === 'error') {
        // A rolled-back unsent turn has no reply left to carry the error.
        await streamController.appendError(result.error.message, this.responseStream.active ?? assistantMsg);
      }
    } catch (error) {
      if (error instanceof ChatExecutionPreHandoffError) {
        if (!turn.assertBeforeHandoff && (turn.origin === 'user' && this.#retainUnsentTurnOnClose(signal, assistantMsg.id))) return;
        let disposition: UnsentMessageDisposition = 'discarded';
        if (turn.origin === 'mailbox') {
          if (error instanceof ChatHistoryUnavailableError) disposition = 'retry-history';
          else if (error.cause instanceof SessionMessageDeferredError || error instanceof ChatHistoryReplacementBlockedError
            // A provider transition refuses sessions, or ended the one prepared for this message, only for now.
            || error.cause instanceof ProviderExecutionTransitionError
            || (preparedGeneration !== undefined
              && this.deps.getExecutionCoordinator()?.getProviderGeneration(providerId) !== preparedGeneration)) {
            disposition = 'deferred';
          }
        }
        const deferred = disposition !== 'discarded';
        restoreUnsentInput(admittedTurnRequest, disposition);
        rollbackFailedTurn(assistantMsg);
        end = { kind: 'unsent', invalidated: end.kind === 'invalidated' };
        if (!signal.aborted && !deferred) {
          if (error instanceof ExecutionInitializationError && error.cause instanceof Error) new Notice(error.cause.message);
          new Notice(error.userMessage ?? t('chat.executionNotices.unsentFallback'));
        }
        this.reportDeferredReview();
      } else {
        if (end.kind === 'response') end = { ...end, outcome: 'failed' };
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        await streamController.appendError(errorMsg, this.responseStream.active ?? assistantMsg);
        reviewReporter = this.deps.captureReviewableSettlement?.('error') ?? null;
      }
    } finally {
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
          await this.responseStream.finish(finalAssistantMsg,
            interrupted ? 'interrupted' : end.outcome === 'failed' ? 'failed' : 'completed');

          const saveExtras = end.accepted ? { resumeAtMessageId: undefined } : undefined;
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
              this.deps.queue.returnMessageToComposer(draft);
            });
          }
          scheduledContinuation = this.deps.queue.scheduleContinuation();
        }

        // A prompt queued behind a session message outlives that message, whether it was requeued, dropped or never
        // acknowledged. Stop returns queued input to the composer itself.
        if (end.kind === 'unsent' && turn.origin === 'mailbox' && !signal.aborted) {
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
      }
    }
  }

  /** Binds and prepares execution on the first provider action. Every failure here precedes provider handoff. */
  async #prepareCoordinator(signal: AbortSignal): Promise<ChatExecutionCoordinator> {
    const initializeFailed = t('chat.executionNotices.initializeFailed');
    let ready: boolean;
    try {
      ready = await this.deps.ensureExecutionInitialized();
    } catch (error) {
      throw new ExecutionInitializationError(error, initializeFailed);
    }
    if (signal.aborted) throw new ChatExecutionPreHandoffError('Turn cancelled before provider handoff');
    if (!ready) throw new ExecutionInitializationError('Execution is not initialized', initializeFailed);
    const coordinator = this.deps.getExecutionCoordinator();
    if (!coordinator) throw new ExecutionInitializationError('Execution is unavailable', t('chat.executionNotices.unavailable'));
    return coordinator;
  }

  async createSubmission(
    displayContent: string,
    request: ChatTurnRequest,
    user?: ChatMessage,
    assistant?: ChatMessage,
  ): Promise<ChatTurnSubmission> {
    const { plugin, state } = this.deps;
    const settings = { ...this.deps.getSettings() };
    const { systemPrompt, mediaFolder, userName, enableWidgets } = plugin.settings;
    const providerId = this.deps.getProviderId();
    const workingDirectory = this.deps.getExecutionCoordinator()?.workingDirectory ?? getChatWorkingDirectory(plugin);
    // Membership and project edits apply from the next submission; a steer joins with the same prompt.
    const conversationId = state.currentConversationId;
    const conversation = conversationId ? plugin.getConversationSummary(conversationId) : null;
    const sessionInstructions = resolveSessionInstructions(plugin, conversation);

    // Pin only missing choices, using the same snapshot as this turn, including newly discovered effort.
    if (conversation) {
      const missing: ConversationSelections = {};
      if (conversation.selectedPermissionMode === undefined) missing.selectedPermissionMode = settings.permissionMode;
      if (conversation.selectedServiceTier === undefined) missing.selectedServiceTier = settings.serviceTier;
      if (conversation.selectedReasoning === undefined && settings.reasoning !== null) missing.selectedReasoning = settings.reasoning;
      if (Object.keys(missing).length) {
        try {
          await plugin.updateConversation(conversation.id, missing);
        } catch (error) {
          throw new ChatExecutionPreHandoffError(error);
        }
      }
    }

    const submission = this.#captureSubmission(displayContent, request, user, assistant);
    const executionWorkspace = await ProviderRegistry.resolveExecutionWorkspace(plugin.providerHost, providerId, workingDirectory);
    return {
      ...submission,
      configuration: {
        ...buildChatExecutionConfiguration(settings, resolveChatSystemInstructions(
          { systemPrompt, mediaFolder, userName, enableWidgets }, executionWorkspace, sessionInstructions,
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

  #captureSubmission(
    displayContent: string,
    request: ChatTurnRequest,
    user?: ChatMessage,
    assistant?: ChatMessage,
  ): Omit<ChatTurnSubmission, 'configuration'> {
    const images = [...(request.images ?? [])];
    const selections = captureSelectionSnapshots(request);
    return {
      canonicalText: request.text,
      context: {
        ...(selections.length ? { selections } : {}),
        ...(request.profileReferences?.length ? { profileReferences: request.profileReferences } : {}),
        ...(request.sessionReferences?.length ? { sessionReferences: request.sessionReferences } : {}),
        ...(request.linkedContentPath
          ? { linkedContent: { path: request.linkedContentPath } }
          : {}),
      },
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

  async #handleProviderUserMessageStart(
    content: string,
    nativeUserMessageId: string | undefined,
    inputId: string | undefined,
    scope: ProviderTurnEventScope,
  ): Promise<void> {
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
      const sender = sessionMessageSender(persistedContent);
      const userMessage: ChatMessage = {
        id: this.deps.generateId(),
        role: 'user',
        ...sender,
        content: persistedContent,
        displayContent,
        timestamp: Date.now(),
        linkedContentPath: expected?.linkedContentPath,
        images,
        ...(nativeUserMessageId ? { userMessageId: nativeUserMessageId } : {}),
      };
      this.deps.state.addMessage(userMessage);
      if (expected && !sender.sessionMessage) this.deps.renderer?.addPrompt(userMessage, 'steer');
      else this.deps.renderer?.addMessage(userMessage);
    }
    echo.settle();

    this.responseStream.startAfterSteer(scope);
    this.deps.streamController.thinkingIndicator.show();
    this.deps.state.responseStartTime = performance.now();
    if (acceptanceError) throw toError(acceptanceError, 'Provider user message failed');
  }

  #shouldDiscardPendingAssistantPlaceholder(message: ChatMessage | null): boolean {
    return this.responseStream.awaitingAssistant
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
    if (this.deps.steering.mayHaveReachedProvider) return false;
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
