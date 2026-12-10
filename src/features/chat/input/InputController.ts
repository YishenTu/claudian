import { Notice } from 'obsidian';

import {
  detectBuiltInCommand,
  detectMainOnlyBuiltInCommand,
  detectSideChatCommand,
  isSideChatCommandSupported,
} from '@/core/commands/builtInCommands';
import type { ProviderExecutionContext, ProviderExecutionEvent } from '@/core/execution';
import type { BrowserSelectionContext } from '@/core/prompt/browserContext';
import type { CanvasSelectionContext } from '@/core/prompt/canvasContext';
import type { EditorSelectionContext } from '@/core/prompt/editorContext';
import { findRoleMentionTokens, resolveRoleDispatchPlan } from '@/core/prompt/rolePrompt';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderCapabilities, ProviderId, TitleGenerationService } from '@/core/providers/types';
import { encodeSessionMessage, type MailboxMessage } from '@/core/session-tools/sessionMessageEnvelope';
import type { AskUserAnswers, ChatMessage, ToolCallInfo } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ChatSettings } from '@/features/chat/ChatSettings';
import { type ComposerKeyIntent, composerSteerShortcut } from '@/features/chat/composer/ComposerKeyIntent';
import { findComposerSessionMentions } from '@/features/chat/composer/composerSessionMentions';
import { resolveSessionMentions } from '@/features/chat/composer/resolveSessionMentions';
import type { SessionComposerPort } from '@/features/chat/composer/SessionComposer';
import type { ConversationController } from '@/features/chat/conversation/ConversationController';
import { FirstTurnAdmission } from '@/features/chat/conversation/FirstTurnAdmission';
import type { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import type { BuiltInCommandController } from '@/features/chat/input/BuiltInCommandController';
import type { ComposerSelections } from '@/features/chat/input/ComposerSelections';
import { type MainTurn, MainTurnExecution, type SessionMessageUnsentReason } from '@/features/chat/input/MainTurnExecution';
import { SubmissionPreparations } from '@/features/chat/input/SubmissionPreparations';
import { deliverAsyncQuestion } from '@/features/chat/interactions/asyncQuestionDelivery';
import type { SessionInteractions } from '@/features/chat/interactions/SessionInteractions';
import type { LinkedContentController } from '@/features/chat/linked-content';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import type { SideChatController } from '@/features/chat/side-chat/SideChatController';
import type { ChatState } from '@/features/chat/state/ChatState';
import { captureSelectionSnapshots, createQueuedMessage } from '@/features/chat/state/chatTurnRequest';
import type { ChatTurnRequest, TabReviewOutcome } from '@/features/chat/state/types';
import type { StreamController } from '@/features/chat/turns/StreamController';
import type { TurnCancelOptions, TurnCancelReason, TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import { type DraftRelayPreview, type QueuedRelayStage, TurnQueue } from '@/features/chat/turns/TurnQueue';
import { type ProviderEchoClaim, TurnSteering } from '@/features/chat/turns/TurnSteering';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export interface ResponderBaselineSnapshot {
  readonly providerId: ProviderId;
  readonly model: string;
  readonly reasoning?: string;
  readonly permissionMode?: string;
  readonly serviceTier?: string;
  readonly roleId: string | null;
}

/** Rejected dispatch leaves draft recovery with its caller; handled work owns recovery. */
type DispatchResult = 'rejected' | 'handled' | 'queued';

/** The session capabilities input coordinates with. */
export interface InputSession {
  readonly turns: TurnCoordinator;
  /** Pending session messages, which Stop discards. */
  readonly mailbox: { clear(): void } | null;
  cancelTurn(reason: TurnCancelReason, options?: TurnCancelOptions): boolean;
  stopMainBackgroundWork(): void;
}

export interface InputControllerDeps {
  plugin: ChatFeatureHost;
  state: ChatState;
  renderer: MessageRenderer | null;
  streamController: StreamController;
  selections: Pick<ComposerSelections, 'capture'>;
  conversationController: ConversationController;
  drafts: SessionComposerPort;
  /** The tab's inline prompt surface, shared with its provider interaction port. */
  inlinePrompts: SessionInteractions;
  getInputEl: () => ComposerInputElement | null;
  getWelcomeEl: () => HTMLElement | null;
  getLinkedContentController: () => LinkedContentController;
  getTitleGenerationService: () => TitleGenerationService | null;
  generateId: () => string;
  getSettings: () => Readonly<ChatSettings>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  /** Authoritative tab/conversation provider; null means no available model is selected. */
  getTabProviderId: () => ProviderId | null;
  /** Returns true if ready. */
  ensureExecutionInitialized: () => Promise<boolean>;
  /** The shown history is being checked, or reloaded after a change outside Claudian. */
  historyRefresh: () => 'checking' | 'reloading' | null;
  builtInCommands: Pick<BuiltInCommandController, 'execute'>;
  /** Captures a review reporter when a terminal provider turn becomes visible. */
  captureReviewableSettlement?: (outcome: TabReviewOutcome) => () => void;
  canStartTurn: () => boolean;
  isClosing: () => boolean;
  /** The session-owned turn activity and its single cancellation recipe. */
  session: InputSession;
  /** Queued work and preparation can outlive the foreground turn's idle notification. */
  onWorkChanged?: () => void;
  /** Destination seam for the shared composer; absent means main-only. */
  getSideChatController?: () => SideChatController | null;
  /** Applies an inline `@role` switch before sending the remaining prompt in place. */
  readonly applyInlineRole?: (roleId: string) => Promise<boolean>;
  /** Whether Workbench multi-agent mode is enabled for the active view. */
  readonly isMultiAgentModeEnabled?: () => boolean;
  /** Captures the primary responder state before temporary delegation or relay. */
  readonly captureResponderBaseline?: () => ResponderBaselineSnapshot | null;
  /** Restores the primary responder baseline once temporary delegation finishes. */
  readonly restoreResponderBaseline?: (baseline: ResponderBaselineSnapshot) => Promise<boolean>;
}

export interface SendMessageOptions {
  /** Only unqueued submissions retain the originating interaction lifetime. */
  assertBeforeHandoff?: () => void;
  onDelivery?: (accepted: boolean) => void;
  /** Queue admission releases an async question without waiting for the next turn. */
  onQueued?: () => void;
  /** Retained main input must not follow later composer destination changes. */
  destination?: 'main';
  editorContextOverride?: EditorSelectionContext | null;
  browserContextOverride?: BrowserSelectionContext | null;
  canvasContextOverride?: CanvasSelectionContext | null;
  content?: string;
  images?: ChatMessage['images'];
  turnRequestOverride?: ChatTurnRequest;
  /** Preserves original `@role ...` user text in transcript while sending cleaned stage prompt. */
  displayContentOverride?: string;
  /** The original composer draft was consumed before asynchronous preparation. */
  draftConsumed?: boolean;
  /**
   * `steer` joins main input to the running turn through the queue's steer, with any queued
   * follow-up; it queues when the turn cannot be steered and sends when no turn runs.
   */
  intent?: ComposerKeyIntent;
}

/** Admits composer and answer submissions and routes each to its destination. */
export class InputController {
  /** Main follow-up input waiting behind the running turn. */
  readonly queue: TurnQueue;
  private readonly deps: InputControllerDeps;
  private readonly turns: TurnCoordinator;
  private readonly steering: TurnSteering;
  private readonly execution: MainTurnExecution;
  private readonly preparations: SubmissionPreparations;
  #delegatedBaseline: ResponderBaselineSnapshot | null = null;
  #bypassedDraftText: string | null = null;

  constructor(deps: InputControllerDeps) {
    this.deps = deps;
    this.preparations = new SubmissionPreparations(deps.onWorkChanged);
    this.turns = deps.session.turns;
    this.steering = new TurnSteering({
      state: deps.state,
      turns: this.turns,
      getExecutionCoordinator: () => this.deps.getExecutionCoordinator(),
      getCapabilities: () => this.#getActiveCapabilities(),
      canStartTurn: () => this.deps.canStartTurn(),
      toQueuedChatTurn: message => ({
        displayContent: message.content,
        request: message.turnRequest,
      }),
      createSubmission: (displayContent, request) => this.execution.createSteerSubmission(displayContent, request),
      onVisibleSteerChanged: () => this.queue.updateIndicator(),
      returnUnsent: message => this.queue.returnUnsent(message),
    });
    this.queue = new TurnQueue({
      onWorkChanged: deps.onWorkChanged,
      state: deps.state,
      turns: this.turns,
      drafts: deps.drafts,
      steering: this.steering,
      canStartTurn: () => this.deps.canStartTurn(),
      getTabProviderId: () => this.deps.getTabProviderId(),
      getSteerShortcut: () => composerSteerShortcut(this.deps.plugin.settings),
      prepareQueuedRole: roleId => (this.deps.applyInlineRole ? this.deps.applyInlineRole(roleId) : Promise.resolve(false)),
      runQueued: (message, signal) => {
        this.deps.conversationController.cancelBranchDraft();
        const images = message.turnRequest.images ?? [];
        return this.execution.run({
          origin: 'user',
          displayContent: message.content,
          request: message.turnRequest,
          images: images.length > 0 ? [...images] : undefined,
          composerDraft: 'none',
          onDelivery: message.onDelivery,
        }, signal);
      },
      onContinuationFailed: () => this.execution.reportDeferredReview(),
      onSettledIdle: () => {
        void this.#maybeRestoreDelegatedBaseline();
        this.updateDraftRelayPreview();
      },
      onBypassDraftPreview: () => this.bypassCurrentDraftRelay(),
    });
    deps.inlinePrompts.subscribe(() => deps.state.setActionRequired(deps.inlinePrompts.pendingCount > 0));
    deps.inlinePrompts.bindAsyncQuestions({
      answer: (tool, answers, signal) => this.answerQuestion(tool, answers, this.deps.state.currentConversationId, signal),
      onChange: tool => this.deps.renderer?.updateQuestionTool(tool),
    });
    this.execution = new MainTurnExecution({
      plugin: deps.plugin,
      state: deps.state,
      get renderer() { return deps.renderer; },
      streamController: deps.streamController,
      conversationController: deps.conversationController,
      drafts: deps.drafts,
      turns: this.turns,
      steering: this.steering,
      queue: this.queue,
      firstTurn: new FirstTurnAdmission({
        host: deps.plugin,
        state: deps.state,
        conversationController: deps.conversationController,
        getLinkedContentController: () => this.deps.getLinkedContentController(),
        getTitleGenerationService: () => this.deps.getTitleGenerationService(),
        isMultiAgentModeEnabled: this.deps.isMultiAgentModeEnabled,
      }),
      getWelcomeEl: () => this.deps.getWelcomeEl(),
      generateId: () => this.deps.generateId(),
      getSettings: () => this.deps.getSettings(),
      getExecutionCoordinator: () => this.deps.getExecutionCoordinator(),
      getProviderId: () => this.#getActiveProviderId(),
      ensureExecutionInitialized: () => this.deps.ensureExecutionInitialized(),
      captureReviewableSettlement: deps.captureReviewableSettlement,
      isClosing: () => this.deps.isClosing(),
      canStartTurn: () => this.deps.canStartTurn(),
      isMultiAgentModeEnabled: this.deps.isMultiAgentModeEnabled,
      onInvalidated: () => this.deps.inlinePrompts.expireAsyncQuestions(),
    });
  }

  #getActiveProviderId(): ProviderId {
    const providerId = this.deps.getTabProviderId();
    if (providerId === null) throw new Error(t('chat.selectAvailableModel'));
    return providerId;
  }

  #getActiveCapabilities(): ProviderCapabilities {
    return ProviderRegistry.getCapabilities(this.#getActiveProviderId());
  }

  // ============================================
  // Message Sending
  // ============================================

  async sendMessage(options?: SendMessageOptions): Promise<void> {
    let queued = false;
    try {
      if (!this.deps.canStartTurn()) return;
      if (this.deps.getTabProviderId() === null) {
        new Notice(t('chat.selectAvailableModel'));
        return;
      }
      // Main input waits for a reload of changed history; the draft stays for the user to send again.
      if (this.deps.historyRefresh() && (options?.destination ?? this.deps.drafts.destination) === 'main') {
        new Notice(t('chat.reloadingHistory'));
        return;
      }
      const result = await this.#dispatchMessage(options);
      queued = result === 'queued';
    } finally {
      if (!queued) options?.onDelivery?.(false);
    }
  }

  /**
   * Mailbox dispatch never reads the composer destination, drafts, or live selections. A reload does not
   * block it: dispatch loads the history first, which also retries a failed reload.
   */
  get canStartSessionMessage(): boolean {
    return this.deps.canStartTurn() && !this.turns.isActive && !this.queue.isBusy && this.deps.historyRefresh() !== 'checking'
      && !this.preparations.pendingMainAdmission && !this.isPreparingMainTurn
      && !this.deps.conversationController.hasBranchDraft;
  }

  async sendSessionMessage(message: MailboxMessage, options: {
    assertBeforeHandoff(): void;
    onUnsent(reason: SessionMessageUnsentReason): void;
  }): Promise<void> {
    if (!this.canStartSessionMessage) {
      options.onUnsent('deferred');
      return;
    }
    if (this.deps.getTabProviderId() === null) {
      options.onUnsent('failed');
      return;
    }
    await this.turns.run(signal => this.execution.run({
      origin: 'session-message',
      displayContent: message.text,
      request: { text: encodeSessionMessage(message), images: [], editorSelection: null, browserSelection: null, canvasSelection: null },
      images: [],
      composerDraft: 'none',
      ...options,
    }, signal));
  }

  /** Joins another session's message to the running turn; an unsent steer is dropped, never returned to the composer. */
  async steerSessionMessage(message: MailboxMessage, signal: AbortSignal): Promise<'accepted' | 'uncertain' | 'not-sent'> {
    // A turn waiting on the user's answer is not steered by another session; the message waits its turn.
    if (!this.steering.canSteer || this.deps.inlinePrompts.pendingCount > 0) return 'not-sent';
    const request: ChatTurnRequest = {
      text: encodeSessionMessage(message), images: [], editorSelection: null, browserSelection: null, canvasSelection: null,
    };
    return this.steering.steerMessage(createQueuedMessage(message.text, request), 'drop', () => undefined, signal);
  }

  /** Another session's interrupt: the user's Stop for main work, keeping pending session messages. */
  interruptForSessionMessage(): void {
    const cancelledPreparation = this.preparations.isPreparing('main');
    this.preparations.abort('main');
    if (!this.#cancelMainStreaming({ keepMailbox: true }) && !cancelledPreparation) this.deps.session.stopMainBackgroundWork();
  }

  updateAsyncQuestion(tool: ToolCallInfo): void {
    this.deps.inlinePrompts.updateAsyncQuestion(tool);
  }

  async answerQuestion(tool: ToolCallInfo, answers: AskUserAnswers, conversationId: string | null, signal?: AbortSignal): Promise<void> {
    const { state } = this.deps;
    await deliverAsyncQuestion(tool, answers, {
      providerId: this.#getActiveProviderId(),
      assertCurrent: () => {
        if (state.currentConversationId !== conversationId || !state.messages.some(message => message.toolCalls?.includes(tool))) {
          throw new Error(t('chat.questions.differentConversation'));
        }
        if (!this.deps.canStartTurn() || state.cancelRequested || state.isRewinding) {
          throw new Error(t('chat.questions.notSent'));
        }
      },
      prepare: reply => {
        const { turnRequest } = this.#buildTurnSubmission(reply.content, [], {
          editorContextOverride: null, browserContextOverride: null, canvasContextOverride: null,
        });
        turnRequest.draftContent = reply.draftContent;
        return {
          steer: async onDelivery => {
            if (!this.steering.canSteer) return 'not-sent';
            return this.steering.steerMessage(
              { ...createQueuedMessage(reply.displayContent, turnRequest), onDelivery }, 'drop', () => undefined, signal,
            );
          },
          submit: (onDelivery, assertBeforeHandoff) => this.sendMessage({
            destination: 'main', content: reply.displayContent, images: [], turnRequestOverride: turnRequest,
            onDelivery, assertBeforeHandoff, onQueued: () => onDelivery(true),
          }),
        };
      },
    }, signal);
  }

  settledTranscriptEnd(messages: readonly ChatMessage[]): number | null {
    return this.execution.settledTranscriptEnd(messages);
  }

  /** A main submission Stop can still withdraw; drives the busy UI and Stop. */
  get isPreparingMainTurn(): boolean {
    return this.preparations.isPreparing('main');
  }

  /** Any main preparation that has not settled, including stopped ones still unwinding into the composer. */
  get hasUnsettledMainWork(): boolean {
    return this.preparations.hasUnsettled('main');
  }

  handleExecutionEvent(event: ProviderExecutionEvent): Promise<void> {
    return this.execution.handleEvent(event);
  }

  /** Capture submitted display input before a late steering acknowledgement releases its correlation. */
  claimBackgroundUserMessage(nativeUserMessageId: string | undefined, inputId?: string): ProviderEchoClaim {
    return this.steering.claimProviderEcho(nativeUserMessageId, inputId);
  }

  clearDelegatedBaseline(): void {
    this.#delegatedBaseline = null;
  }

  bypassCurrentDraftRelay(): void {
    const raw = (this.deps.getInputEl()?.value ?? this.deps.drafts.capture('main').content).trim();
    this.#bypassedDraftText = raw.length > 0 ? raw : null;
    this.queue.setDraftPreview(null);
  }

  updateDraftRelayPreview(): void {
    if (
      this.deps.drafts.destination !== 'main'
      || !(this.deps.isMultiAgentModeEnabled?.() ?? true)
      || this.turns.isActive
      || this.queue.isBusy
      || this.preparations.pendingMainAdmission
    ) {
      this.queue.setDraftPreview(null);
      return;
    }

    const raw = (this.deps.getInputEl()?.value ?? this.deps.drafts.capture('main').content).trim();
    if (this.#bypassedDraftText !== null) {
      if (raw === this.#bypassedDraftText) {
        this.queue.setDraftPreview(null);
        return;
      }
      this.#bypassedDraftText = null;
    }

    if (!raw || detectSideChatCommand(raw) || detectBuiltInCommand(raw, this.deps.getTabProviderId() ?? undefined)) {
      this.queue.setDraftPreview(null);
      return;
    }

    const eligibleRoles = this.#getEligibleRoles();
    const plan = resolveRoleDispatchPlan(raw, eligibleRoles, {
      fallbackStagePrompt: () => t('chat.relay.defaultStagePrompt'),
    });
    let preview: DraftRelayPreview | null = plan
      ? {
          mode: plan.mode,
          stages: plan.stages.map(stage => ({ roleName: stage.role?.name ?? null })),
        }
      : null;
    if (!preview) {
      const tokens = findRoleMentionTokens(raw, eligibleRoles, { allowEndOfInput: true });
      if (tokens.length > 0) {
        const collapsedRoles = tokens.reduce<typeof eligibleRoles>((acc, token) => {
          if (acc.at(-1)?.id !== token.role.id) acc.push(token.role);
          return acc;
        }, []);
        preview = {
          mode: collapsedRoles.length >= 2 ? 'pipeline' : 'delegate',
          stages: collapsedRoles.map(role => ({ roleName: role.name })),
        };
      }
    }
    this.queue.setDraftPreview(preview);
  }

  #getEligibleRoles() {
    return this.deps.plugin.roles.list().filter(
      role => !role.isArchived && ProviderRegistry.isEnabled(role.providerId, this.deps.plugin.settings),
    );
  }

  async #maybeRestoreDelegatedBaseline(): Promise<void> {
    const baseline = this.#delegatedBaseline;
    if (!baseline) return;
    if (
      this.turns.isActive
      || this.queue.isBusy
      || this.queue.hasScheduled
      || this.preparations.pendingMainAdmission
    ) {
      return;
    }
    this.#delegatedBaseline = null;
    await this.deps.restoreResponderBaseline?.(baseline);
    this.updateDraftRelayPreview();
  }

  async #dispatchMessage(
    options?: SendMessageOptions, skipPreparationBarrier = false, onAdmitted?: () => void,
  ): Promise<DispatchResult> {
    const { state } = this.deps;
    this.execution.discardStaleDeferredReview();

    const destination = options?.destination ?? this.deps.drafts.destination;
    const composerDraft = this.deps.drafts.capture(destination);

    const contentOverride = options?.content;
    const shouldUseInput = contentOverride === undefined;
    let content = (contentOverride ?? composerDraft.content).trim();
    const imageOverride = options?.images;
    const hasImages = imageOverride !== undefined
      ? imageOverride.length > 0
      : (composerDraft.images.length > 0);
    if (!content && !hasImages && !options?.turnRequestOverride?.text.trim()) {
      // An empty steer steers the queued follow-up, as the queue strip's Steer button does.
      if (options?.intent === 'steer' && destination === 'main' && this.queue.message) {
        await this.queue.steerNow();
        return 'handled';
      }
      this.execution.reportDeferredReview();
      return 'rejected';
    }

    if (state.isRewinding) {
      new Notice(t('chat.rewind.inProgress'));
      this.execution.reportDeferredReview();
      return 'rejected';
    }

    const bypassedThisSend = this.#bypassedDraftText !== null && content === this.#bypassedDraftText;
    let pendingPipelineTail: QueuedRelayStage[] = [];
    let delegatedInDispatch = false;
    if (
      destination === 'main'
      && (this.deps.isMultiAgentModeEnabled?.() ?? true)
      && !this.turns.isActive
      && !this.queue.isBusy
      && !this.preparations.pendingMainAdmission
      && !options?.turnRequestOverride
      && this.deps.applyInlineRole
      && !bypassedThisSend
    ) {
      const plan = resolveRoleDispatchPlan(content, this.#getEligibleRoles(), {
        fallbackStagePrompt: () => t('chat.relay.defaultStagePrompt'),
      });
      if (plan) {
        const capturedBaseline = this.#delegatedBaseline ?? this.deps.captureResponderBaseline?.() ?? null;
        const firstStage = plan.stages[0];
        if (firstStage.role !== null) {
          const switched = await this.deps.applyInlineRole(firstStage.role.id);
          if (!switched) return 'rejected';
        }
        if (capturedBaseline && !this.#delegatedBaseline) {
          this.#delegatedBaseline = capturedBaseline;
        }
        delegatedInDispatch = true;
        options = {
          ...options,
          displayContentOverride: plan.mode === 'delegate' ? content : firstStage.rawStageText,
        };
        content = firstStage.prompt;
        pendingPipelineTail = plan.stages.slice(1).map(stage => ({
          roleId: stage.role?.id ?? null,
          roleName: stage.role?.name ?? t('chat.workbench.primaryResponder'),
          prompt: stage.prompt,
          rawStageText: stage.rawStageText,
        }));
      }
    }

    const sideChat = this.deps.getSideChatController?.() ?? null;

    // Reserved side-chat aliases never reach provider chat as ordinary text.
    const sideCommand = options?.turnRequestOverride ? null : detectSideChatCommand(content);
    if (sideCommand) {
      this.execution.reportDeferredReview();
      if (!sideChat || !isSideChatCommandSupported(this.#getActiveCapabilities())) {
        if (delegatedInDispatch) await this.#maybeRestoreDelegatedBaseline();
        new Notice(t('chat.sideChat.unsupportedProvider'));
        return 'rejected';
      }
      const images = hasImages
        ? [...(imageOverride ?? composerDraft.images)]
        : [];
      this.#bypassedDraftText = null;
      this.queue.setDraftPreview(null);
      // The side controller owns composer clearing so a rejected command keeps the draft.
      try {
        await sideChat.handleCommandSubmission(sideCommand.argument, images, this.#captureSideContext());
      } finally {
        if (delegatedInDispatch) {
          await this.#maybeRestoreDelegatedBaseline();
          this.updateDraftRelayPreview();
        }
      }
      return 'handled';
    }

    // Check for built-in commands first (e.g., /new, /clear)
    const builtInCmd = options?.turnRequestOverride ? null : detectBuiltInCommand(content, this.#getActiveProviderId());
    if (builtInCmd && destination !== 'side') {
      if (builtInCmd.command.action === 'clear') {
        this.execution.clearDeferredReview();
      } else {
        this.execution.reportDeferredReview();
      }
      this.#bypassedDraftText = null;
      this.queue.setDraftPreview(null);
      if (shouldUseInput) {
        this.deps.drafts.restore(destination, { content: '', images: composerDraft.images });
      }
      try {
        await this.deps.builtInCommands.execute(builtInCmd.command, this.#getActiveCapabilities());
      } finally {
        if (delegatedInDispatch) {
          await this.#maybeRestoreDelegatedBaseline();
          this.updateDraftRelayPreview();
        }
      }
      return 'handled';
    }

    // Reserve busy-main admission order before any hydration can yield.
    const previousMainAdmission = this.preparations.pendingMainAdmission;
    if (destination === 'main' && previousMainAdmission && !skipPreparationBarrier) {
      const conversationId = state.currentConversationId;
      const original = shouldUseInput ? this.deps.drafts.consume('main') : { content, images: imageOverride ?? composerDraft.images };
      const captured = this.#resolveSelections(options);
      const capturedOptions: SendMessageOptions = {
        ...options, destination: 'main', content, images: [...(imageOverride ?? composerDraft.images)],
        editorContextOverride: captured.editorSelection,
        browserContextOverride: captured.browserSelection,
        canvasContextOverride: captured.canvasSelection,
        draftConsumed: shouldUseInput,
      };
      const controller = new AbortController();
      const releaseAdmission = this.preparations.reserveMainAdmission();
      let queued = false;
      const pending = (async () => {
        await previousMainAdmission;
        options?.assertBeforeHandoff?.();
        if (controller.signal.aborted || state.currentConversationId !== conversationId || !this.deps.canStartTurn()) {
          this.deps.drafts.restore('main', original, { merge: true });
          return;
        }
        const result = await this.#dispatchMessage(capturedOptions, true, releaseAdmission);
        if (result === 'rejected') this.deps.drafts.restore('main', original, { merge: true });
        queued = result === 'queued';
      })();
      try {
        await this.preparations.track(controller, destination, pending);
      } finally {
        releaseAdmission();
      }
      return queued ? 'queued' : 'handled';
    }

    const hasSessionMentions = !options?.turnRequestOverride && findComposerSessionMentions(content).length > 0;
    if (destination === 'side' && (sideChat || hasSessionMentions)) {
      // An immediate side submission settles deferred main review; reference preparation does not.
      if (!hasSessionMentions) this.execution.reportDeferredReview();
      const mainOnly = detectMainOnlyBuiltInCommand(content, this.#getActiveProviderId());
      if (mainOnly) {
        new Notice(t('chat.sideChat.mainOnlyCommand', { command: mainOnly.name }));
        return 'rejected';
      }
    }

    if (hasSessionMentions) {
      const conversationId = state.currentConversationId;
      const capturedSideRuntime = sideChat?.runtime;
      const images = [...(imageOverride ?? composerDraft.images)];
      const captured = this.#buildTurnSubmission(content, images, options);
      const sideContext = this.#captureSideContext();
      this.#bypassedDraftText = null;
      this.queue.setDraftPreview(null);
      const original = shouldUseInput
        ? this.deps.drafts.consume(destination)
        : { content: options?.displayContentOverride ?? content, images };
      const preparation = new AbortController();
      const ownsMainTurn = destination === 'main' && !this.turns.isActive && !this.queue.isBusy;
      const releaseAdmission = destination === 'main' && !ownsMainTurn && !skipPreparationBarrier
        ? this.preparations.reserveMainAdmission() : onAdmitted;
      let queued = false;
      const prepare = async (signal: AbortSignal): Promise<void> => {
        const cancelSidePreparation = () => { if (destination === 'side') capturedSideRuntime?.cancel(); };
        signal.addEventListener('abort', cancelSidePreparation, { once: true });
        this.deps.getInputEl()?.setAttribute?.('aria-busy', 'true');
        let handedOff = false;
        try {
          const resolved = destination === 'side' && capturedSideRuntime
            ? await capturedSideRuntime.prepareSubmission(sideSignal => resolveSessionMentions(this.deps.plugin, content, sideSignal))
            : await resolveSessionMentions(this.deps.plugin, content, signal);
          signal.throwIfAborted();
          if (state.currentConversationId !== conversationId || !this.deps.canStartTurn()
            || (destination === 'side' && sideChat?.runtime !== capturedSideRuntime)) {
            throw new Error('The destination changed while preparing session references.');
          }
          const turnRequest = { ...captured.turnRequest, text: resolved.text, draftContent: original.content,
            sessionReferences: resolved.references };
          if (destination === 'side') {
            const accepted = await sideChat?.submitToSide(resolved.text, images,
              { ...sideContext, sessionReferences: resolved.references }, resolved.text);
            if (!accepted) throw new Error('The side chat could not accept this message.');
          } else if (ownsMainTurn) {
            handedOff = true;
            releaseAdmission?.();
            if (pendingPipelineTail.length > 0) {
              this.queue.enqueuePipeline(pendingPipelineTail);
            }
            await this.execution.run(this.#resolveMainTurn(resolved.text, { ...options, images, turnRequestOverride: turnRequest,
              draftConsumed: shouldUseInput || options?.draftConsumed }), signal);
          } else {
            handedOff = true;
            const result = await this.#dispatchMessage({ ...options, destination: 'main', content: resolved.text, images, turnRequestOverride: turnRequest }, true, releaseAdmission);
            if (result === 'rejected') this.deps.drafts.restore(destination, original, { merge: true });
            queued = result === 'queued';
          }
          handedOff = true;
        } catch (error) {
          if (!handedOff) {
            this.deps.drafts.restore(destination, original, { merge: true });
            if (!signal.aborted) new Notice(error instanceof Error ? error.message : String(error));
          } else throw error;
        } finally {
          signal.removeEventListener('abort', cancelSidePreparation);
          this.deps.getInputEl()?.removeAttribute?.('aria-busy');
          if (ownsMainTurn && !handedOff) this.queue.restoreToComposer();
        }
      };
      const pending = ownsMainTurn ? this.turns.run(prepare) : prepare(preparation.signal);
      try {
        await this.preparations.track(preparation, destination, pending);
      } finally {
        releaseAdmission?.();
        if (ownsMainTurn) {
          await this.#maybeRestoreDelegatedBaseline();
          this.updateDraftRelayPreview();
        }
      }
      return queued ? 'queued' : 'handled';
    }

    if (destination === 'side' && sideChat) {
      const images = hasImages
        ? [...(imageOverride ?? composerDraft.images)]
        : [];
      const context = this.#captureSideContext();
      const previousDraft = shouldUseInput ? this.deps.drafts.consume('side') : null;
      const accepted = await sideChat.submitToSide(
        content,
        images,
        context,
      );
      if (!accepted && previousDraft) this.deps.drafts.restore('side', previousDraft, { merge: true });
      return 'handled';
    }

    // Interaction ownership ends at queue admission, or at direct provider handoff.
    options?.assertBeforeHandoff?.();
    // If agent is working, queue the message instead of dropping it
    if (this.turns.isActive || this.queue.isBusy) {
      const images = hasImages
        ? [...(imageOverride ?? composerDraft.images)]
        : undefined;
      const { displayContent, turnRequest } = this.#buildTurnSubmission(content, images, options);
      this.queue.enqueue({ ...createQueuedMessage(displayContent, turnRequest), onDelivery: options?.onDelivery });

      if (shouldUseInput) this.deps.drafts.consume(destination);
      onAdmitted?.();
      options?.onQueued?.();
      if (!this.turns.isActive) this.queue.scheduleContinuation();
      // Steering owns delivery from here: definitely unsent input returns to the queue.
      else if (options?.intent === 'steer') await this.queue.steerNow();
      return 'queued';
    }

    if (!shouldUseInput) this.deps.conversationController.cancelBranchDraft();
    this.#bypassedDraftText = null;
    this.queue.setDraftPreview(null);
    try {
      await this.turns.run(signal => {
        onAdmitted?.();
        if (pendingPipelineTail.length > 0) {
          this.queue.enqueuePipeline(pendingPipelineTail);
        }
        return this.execution.run(this.#resolveMainTurn(content, options), signal);
      });
    } finally {
      await this.#maybeRestoreDelegatedBaseline();
      this.updateDraftRelayPreview();
    }
    return 'handled';
  }

  /** Captures a main turn when it is admitted to run now. */
  #resolveMainTurn(content: string, options?: SendMessageOptions): MainTurn {
    // Slash commands are passed directly to the provider, which owns their expansion.
    const images = options?.images ?? this.deps.drafts.capture('main').images;
    const imagesForMessage = images.length > 0 ? [...images] : undefined;
    const { displayContent, turnRequest } = this.#buildTurnSubmission(content, imagesForMessage, options);
    const fromComposer = options?.content === undefined || options?.draftConsumed === true;
    return {
      origin: 'user',
      displayContent,
      request: turnRequest,
      images: imagesForMessage,
      composerDraft: !fromComposer ? 'none' : options?.draftConsumed ? 'consumed' : 'consume',
      assertBeforeHandoff: options?.assertBeforeHandoff,
      onDelivery: options?.onDelivery,
    };
  }

  /** Live selections for a side-chat turn, in capture order. */
  #captureSideContext(): ProviderExecutionContext {
    const selections = captureSelectionSnapshots(this.deps.selections.capture());
    return selections.length ? { selections } : {};
  }

  #resolveSelections(options?: SendMessageOptions): Required<Pick<ChatTurnRequest, 'editorSelection' | 'browserSelection' | 'canvasSelection'>> {
    const live = this.deps.selections.capture();
    return {
      editorSelection: options?.editorContextOverride !== undefined
        ? options.editorContextOverride
        : live.editorSelection ?? null,
      browserSelection: options?.browserContextOverride !== undefined
        ? options.browserContextOverride
        : live.browserSelection ?? null,
      canvasSelection: options?.canvasContextOverride !== undefined
        ? options.canvasContextOverride
        : live.canvasSelection ?? null,
    };
  }

  #buildTurnSubmission(content: string, images: ChatMessage['images'], options?: SendMessageOptions): {
    displayContent: string;
    turnRequest: ChatTurnRequest;
  } {
    const displayContent = options?.displayContentOverride ?? content;
    if (options?.turnRequestOverride) {
      return { displayContent, turnRequest: options.turnRequestOverride };
    }
    // Linked content is bound only at admission, never from capture-time transcript state.
    return {
      displayContent,
      turnRequest: { text: content, images, ...this.#resolveSelections(options) },
    };
  }

  onConversationActivated(): void {
    this.#delegatedBaseline = null;
    this.#bypassedDraftText = null;
    this.execution.discardStaleDeferredReview();
    if (this.steering.resumeParked()) return;
    this.updateDraftRelayPreview();
    this.queue.updateIndicator();
  }

  // ============================================
  // Streaming Control
  // ============================================

  /** Plugin shutdown closes admission before cancelling and joining preparations. */
  async drainSessionMentionPreparations(): Promise<void> {
    this.queue.cancelScheduled();
    await this.preparations.drain();
  }

  cancelStreaming(): void {
    const cancelledPreparation = this.preparations.isPreparing(this.deps.drafts.destination);
    this.preparations.abort(this.deps.drafts.destination);
    const sideChat = this.deps.getSideChatController?.() ?? null;
    if (sideChat?.destination === 'side') {
      sideChat.cancelSide();
      return;
    }
    this.deps.session.mailbox?.clear();
    // Withdrawing a preparation is the whole Stop; background work keeps running.
    if (!this.#cancelMainStreaming() && !cancelledPreparation) this.deps.session.stopMainBackgroundWork();
  }

  /** Returns whether an in-flight response was cancelled. */
  #cancelMainStreaming(options: TurnCancelOptions = {}): boolean {
    this.deps.inlinePrompts.cancelAsyncSubmissions();
    // Settlement already owns the response; only queued input can still be withdrawn.
    if (!this.turns.isInFlight) {
      this.queue.restoreToComposer();
      return false;
    }
    this.deps.session.cancelTurn('user', options);
    this.queue.restoreToComposer();
    this.steering.clearCurrentUi();
    this.deps.streamController.thinkingIndicator.hide();
    return true;
  }

  dismissPendingApproval(): void {
    this.deps.inlinePrompts.expireAsyncQuestions();
    this.deps.inlinePrompts.dismissAll();
  }
}
