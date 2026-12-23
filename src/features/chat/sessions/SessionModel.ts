import { Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { TitleGenerationService } from '@/core/providers/types';
import type { ChatMessage, SubagentInfo, ToolCallInfo } from '@/core/types';
import { agentKey, type BackgroundTaskList, projectBackgroundTasks } from '@/features/chat/background-tasks/ChatBackgroundTask';
import type { LinkedSession } from '@/features/chat/background-tasks/LinkedSession';
import type { ChatSessionHost } from '@/features/chat/ChatSessionHost';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ComposerPromptSuggestion } from '@/features/chat/composer/ComposerPromptSuggestion';
import { SessionComposer } from '@/features/chat/composer/SessionComposer';
import { ConversationController } from '@/features/chat/conversation/ConversationController';
import type { BuiltInCommandController } from '@/features/chat/input/BuiltInCommandController';
import type { ComposerSelections } from '@/features/chat/input/ComposerSelections';
import { InputController } from '@/features/chat/input/InputController';
import { SessionInteractions } from '@/features/chat/interactions/SessionInteractions';
import { LinkedContentController, type LinkedContentControllerOptions } from '@/features/chat/linked-content';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { AsyncSubagentHistoryRecovery } from '@/features/chat/rendering/subagents/AsyncSubagentHistoryRecovery';
import { SubagentManager } from '@/features/chat/rendering/subagents/SubagentManager';
import { collectTranscriptAgents, nestedTranscriptAgent, refreshTranscriptAgent, resolveTranscriptSubagent, type TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';
import { pickWelcomeGreeting } from '@/features/chat/rendering/WelcomeRenderer';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { SessionEvents } from '@/features/chat/sessions/SessionEvents';
import { createConversationExecutionBinding } from '@/features/chat/sessions/sessionExecution';
import { captureLatestCompletedForkSource } from '@/features/chat/sessions/SessionForkSource';
import { requireSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionSelectedModel, getSessionSettingsSnapshot, updateSessionProviderSettings } from '@/features/chat/sessions/sessionSettings';
import { SideChatController, type SideChatControllerPresentation } from '@/features/chat/side-chat/SideChatController';
import { ChatState } from '@/features/chat/state/ChatState';
import type { TabReviewOutcome } from '@/features/chat/state/types';
import { SessionTranscript } from '@/features/chat/turns/SessionTranscript';
import { StreamController } from '@/features/chat/turns/StreamController';
import { scheduleAnimationFrame, type ScheduledAnimationFrame } from '@/features/chat/utils/animationFrame';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';
import { getVaultPath } from '@/utils/path';

export type SessionChange = 'streaming' | 'rewinding' | 'attention' | 'conversation' | 'identity' | 'usage' | 'work' | 'commands' | 'tasks' | 'agentActivity' | 'settings' | 'destination' | 'draftContext';

/** The current view only. No execution dependency may retain an earlier instance. */
export interface SessionPresentation {
  readonly renderer: MessageRenderer;
  readonly messagesEl: HTMLElement;
  readonly queueIndicatorEl: HTMLElement;
  readonly drafts: ComposerDraftController;
  readonly selections: Pick<ComposerSelections, 'capture'>;
  readonly builtInCommands: Pick<BuiltInCommandController, 'execute'>;
  readonly side: SideChatControllerPresentation;
  readonly suggestions: Pick<ComposerPromptSuggestion, 'beginTurn' | 'bindTurn' | 'receive' | 'discard'>;
  /** The view's invalidated vault index; pickers exist only while a view is attached. */
  readonly vaultIndex: Pick<LinkedContentControllerOptions, 'getCachedVaultFiles' | 'getCachedVaultFolders'>;
  getInputEl(): ComposerInputElement;
  getWelcomeEl(): HTMLElement | null;
  setWelcomeEl(element: HTMLElement | null): void;
  getPromptParentEl(): HTMLElement | null;
  getSuppressedEl(): HTMLElement | null;
  isVisible(): boolean;
  onChanged(change: SessionChange): void;
}

/** Evictable main transcript and its controllers. The runtime retains identity and provider ownership. */
export class SessionModel {
  readonly state: ChatState;
  readonly subagentManager: SubagentManager;
  readonly titleGenerationService: TitleGenerationService;
  readonly linkedContentController: LinkedContentController;
  readonly composer: SessionComposer;
  readonly streamController: StreamController;
  readonly inlinePrompts: SessionInteractions;
  readonly conversationController: ConversationController;
  readonly inputController: InputController;
  readonly transcript: SessionTranscript;
  readonly events: SessionEvents;
  private presentation: SessionPresentation | null = null;
  private readonly titleWork = new Set<Promise<void>>();
  private readonly recovery: AsyncSubagentHistoryRecovery;
  #hydration:
    | { phase: 'idle' | 'ready' | 'failed' }
    | { phase: 'loading' | 'publishing'; promise: Promise<void> };

  constructor(readonly session: ChatSessionRuntime, private readonly plugin: ChatSessionHost) {
    const getRenderer = () => this.transcript?.renderer ?? null;
    this.#hydration = { phase: session.conversationId ? 'idle' : 'ready' };
    this.state = new ChatState({
      onStreamingStateChanged: streaming => {
        if (streaming) this.presentation?.suggestions.beginTurn();
        this.publish('streaming');
      },
      onRewindingStateChanged: () => this.publish('rewinding'),
      onAttentionChanged: () => this.publish('attention'),
      onConversationChanged: () => this.publish('conversation'),
      onUsageChanged: () => this.publish('usage'),
      // The background-task panel lists the agents the transcript records.
      onMessagesReplaced: () => this.publish('tasks'),
    }, { get: () => session.conversationId, set: id => session.setConversationId(id) }, session.turns, session.attention);
    this.subagentManager = new SubagentManager(info => {
      this.streamController.subagents.onAsyncSubagentStateChange(info);
      this.publish('work');
    });
    this.subagentManager.onRecordsChanged(scope => this.publish(scope === 'list' ? 'tasks' : 'agentActivity'));
    this.subagentManager.readToolCallsFrom(id => this.state.findToolCall(id));
    this.syncProvider();
    const titles = ProviderRegistry.createTitleGenerationService(plugin.providerHost);
    this.titleGenerationService = {
      cancel: () => titles.cancel(),
      generateTitle: async (...args) => {
        const pending = titles.generateTitle(...args);
        this.titleWork.add(pending);
        try { await pending; }
        finally { this.titleWork.delete(pending); session.notifyChanged(); }
      },
    };
    this.linkedContentController = new LinkedContentController({
      app: plugin.app,
      getExcludedTags: () => plugin.settings.excludedTags,
      getCachedVaultFiles: () => this.presentation?.vaultIndex.getCachedVaultFiles() ?? [],
      getCachedVaultFolders: () => this.presentation?.vaultIndex.getCachedVaultFolders() ?? [],
    });
    if (session.conversationId) this.linkedContentController.lock(plugin.getConversationMetadata(session.conversationId)?.linkedContentPath);
    else this.linkedContentController.resetAutoDraft();
    this.composer = new SessionComposer(() => this.presentation?.drafts ?? null);
    const recovery = this.recovery = new AsyncSubagentHistoryRecovery({
      subagentManager: this.subagentManager,
      getProviderId: () => requireSessionProviderId(session, plugin),
      getProviderSessionId: () => session.executionCoordinator.snapshot?.providerSessionId ?? null,
      loadSubagentToolCalls: async request => {
        const vaultPath = getVaultPath(plugin.app);
        if (!vaultPath) return undefined;
        return ProviderRegistry.createSubagentHistoryService(plugin.providerHost, request.providerId)
          ?.loadToolCalls({ ...request, vaultPath });
      },
      loadSubagentFinalResult: async request => {
        const vaultPath = getVaultPath(plugin.app);
        if (!vaultPath) return undefined;
        return ProviderRegistry.createSubagentHistoryService(plugin.providerHost, request.providerId)
          ?.loadFinalResult({ ...request, vaultPath });
      },
      enqueueBackgroundWork: work => session.enqueueBackgroundWork(work),
      persistConversation: () => this.conversationController.save(false),
      onWorkChanged: () => session.notifyChanged(),
    });
    this.streamController = new StreamController({
      plugin, state: this.state, subagentManager: this.subagentManager,
      get renderer() { return getRenderer(); },
      getMessagesEl: () => this.transcript?.messagesEl ?? null,
      getProviderId: () => requireSessionProviderId(session, plugin),
      onQuestionToolChanged: tool => this.inputController.updateAsyncQuestion(tool),
      updateQueueIndicator: () => this.inputController.queue.updateIndicator(),
      asyncSubagentHistoryRecovery: recovery,
      onProgress: progress => session.signal({ type: 'progress', progress }),
    });
    this.transcript = new SessionTranscript(this.state, this.streamController, this.subagentManager);
    this.inlinePrompts = new SessionInteractions({
      getPromptParentEl: () => this.presentation?.getPromptParentEl() ?? null,
      getSuppressedEl: () => this.presentation?.getSuppressedEl() ?? null,
      onBeforeShow: () => this.streamController.hideWaitingIndicators(),
      onPendingChanged: (interactionId, pending) => session.signal({ type: 'interaction', interactionId, pending }),
    });
    this.conversationController = new ConversationController({
      plugin, state: this.state, session, drafts: this.composer,
      get renderer() { return getRenderer(); },
      getWelcomeEl: () => this.presentation?.getWelcomeEl() ?? null,
      setWelcomeEl: element => this.presentation?.setWelcomeEl(element),
      getLinkedContentController: () => this.linkedContentController,
      getExecutionCoordinator: () => session.executionCoordinator,
      ensureExecutionInitialized: () => this.ensureExecutionInitialized(),
      getSelectedModel: () => getSessionSelectedModel(session, plugin),
      isClosing: () => session.isDisposed,
      isConversationHydrated: () => this.hydrationState === 'ready',
      onConversationHydrated: () => {
        // The transcript is writable before loadActive finishes notifying its observers.
        if ('promise' in this.#hydration) this.#hydration.phase = 'publishing';
        else this.#hydration = { phase: 'ready' };
      },
      onPersistenceChanged: () => session.notifyChanged(),
      onBranchPreviewCancelled: () => this.publish('work'),
      // Presentation-only: the seed is no session status, so only the attached composer hears it.
      onDraftContextChanged: () => this.presentation?.onChanged('draftContext'),
      ensureExecutionForConversation: async conversation => {
        this.publish('commands');
        const sameIdentity = session.conversationId === (conversation?.id ?? null);
        session.bindConversation(conversation?.id ?? null, conversation?.providerId ?? session.providerId);
        this.syncProvider();
        // Rehydrating an evicted transcript must not replace a live provider event binding.
        if (!sameIdentity || !session.executionCoordinator.snapshot) {
          await session.executionCoordinator.bindConversation(conversation ? createConversationExecutionBinding(conversation) : null);
        }
        this.publish('settings');
      },
    }, {
      onConversationLoaded: () => this.activated(),
    });
    this.inputController = new InputController({
      onWorkChanged: () => this.publish('work'),
      plugin, state: this.state, session, drafts: this.composer, inlinePrompts: this.inlinePrompts,
      streamController: this.streamController, conversationController: this.conversationController,
      get renderer() { return getRenderer(); },
      selections: { capture: () => this.presentation?.selections.capture() ?? {} },
      builtInCommands: { execute: async (command, capabilities) => { await this.presentation?.builtInCommands.execute(command, capabilities); } },
      getInputEl: () => this.presentation?.getInputEl() ?? null,
      getWelcomeEl: () => this.presentation?.getWelcomeEl() ?? null,
      getLinkedContentController: () => this.linkedContentController,
      getTitleGenerationService: () => this.titleGenerationService,
      generateId: createSessionMessageId,
      getSettings: () => getSessionSettingsSnapshot(session, plugin),
      getExecutionCoordinator: () => session.executionCoordinator,
      getTabProviderId: () => session.providerId,
      canStartTurn: () => session.acceptsIntents,
      isClosing: () => session.isDisposed,
      getSideChatController: () => session.sideChat,
      ensureExecutionInitialized: () => this.ensureExecutionInitialized(),
      historyRefresh: () => this.historyRefresh,
      captureReviewableSettlement: outcome => this.captureReview(outcome),
    });
    this.events = new SessionEvents({
      session, state: this.state, stream: this.streamController,
      get renderer() { return getRenderer(); },
      executionCoordinator: session.executionCoordinator,
      persistence: this.conversationController,
      createMessageId: createSessionMessageId,
      captureReviewableSettlement: outcome => this.captureReview(outcome),
      updatePermissionMode: mode => this.updatePermissionMode(mode),
      receiveSuggestion: (id, suggestion) => {
        if (this.presentation?.isVisible()) this.presentation.suggestions.receive(id, suggestion);
      },
      discardSuggestion: () => this.presentation?.suggestions.discard(),
      canAcceptBackgroundWork: () => !session.isDisposed,
      claimBackgroundUserMessage: (nativeUserMessageId, inputId) => this.inputController.claimBackgroundUserMessage(nativeUserMessageId, inputId),
    });
  }

  private activated(): void {
    this.inputController.onConversationActivated();
    this.publish('commands');
  }

  /**
   * Where settled history ends in `messages`: before the running requested turn's submission and before any
   * automatic turn still running. Null while a running requested turn has not placed its submission yet.
   */
  settledTranscriptEnd(messages: readonly ChatMessage[]): number | null {
    const requested = this.inputController.settledTranscriptEnd(messages);
    return requested === null ? null : Math.min(requested, this.events.settledTranscriptEnd(messages));
  }

  /** The provider's live work merged with the agents this transcript records and the sessions its host links to it. */
  listBackgroundTasks(linked: readonly LinkedSession[]): BackgroundTaskList {
    const list = projectBackgroundTasks(this.session.providerBackgroundTasks, this.#transcriptAgents(), id => this.subagentManager.isTracking(id), linked);
    if (this.#cleared.size === 0) return list;
    return { ...list, finished: list.finished.filter(task => this.#cleared.get(task.key) !== task.run) };
  }

  /**
   * Finished agents and resting sessions the user cleared from the list, by row key, with the run each
   * had then. A later run lists it again. Kept for this session only: the transcript stays the record.
   */
  readonly #cleared = new Map<string, string | null>();

  clearFinished(linked: readonly LinkedSession[]): void {
    for (const task of this.listBackgroundTasks(linked).finished) this.#cleared.set(task.key, task.run);
    this.publish('tasks');
  }

  restoreAgent(identity: string): void {
    if (this.#cleared.delete(agentKey({ identity }))) this.publish('tasks');
  }

  /**
   * One agent the transcript records, by its identity, a run's key, or the id of any call that ran it, with each
   * run's current record. Finding it reads the agent list, which only list changes rebuild.
   */
  transcriptAgent(idOrCall: string): TranscriptAgent | null {
    const agent = this.#transcriptAgents().find(candidate => candidate.runs.some(run => run.key === idOrCall || run.toolCallId === idOrCall));
    const providerId = this.session.providerId;
    if (!agent || !providerId) return null;
    return refreshTranscriptAgent(providerId, this.state.messages, agent, id => this.subagentManager.isTracking(id));
  }

  nestedAgent(parent: TranscriptAgent, toolCallId: string): TranscriptAgent | null {
    const providerId = this.session.providerId;
    return providerId ? nestedTranscriptAgent(providerId, parent, toolCallId) : null;
  }

  /** The agent a call made inside an agent started, under this conversation's provider. */
  resolveAgentCall(toolCall: ToolCallInfo, siblings: readonly ToolCallInfo[]): SubagentInfo | null {
    const providerId = this.session.providerId;
    return providerId ? resolveTranscriptSubagent(providerId, toolCall, siblings) : null;
  }

  /**
   * Walking the transcript builds every agent's record, so the list is kept until a change could
   * alter it. Activity within an agent changes no row; `transcriptAgent` reads that fresh.
   */
  #agents: { readonly providerId: string; readonly agents: TranscriptAgent[] } | null = null;

  #transcriptAgents(): TranscriptAgent[] {
    const providerId = this.session.providerId;
    if (!providerId) return [];
    if (this.#agents?.providerId !== providerId) {
      this.#agents = { providerId, agents: collectTranscriptAgents(providerId, this.state.messages, id => this.subagentManager.isTracking(id)) };
    }
    return this.#agents.agents;
  }

  get hasPendingWork(): boolean {
    return this.subagentManager.hasActiveAsyncSubagents() || this.inputController.hasUnsettledMainWork;
  }

  get hasQueuedInput(): boolean {
    return !!this.inputController.queue.message;
  }

  get hasPendingInteraction(): boolean {
    return this.inlinePrompts.pendingCount > 0;
  }

  /** Expires every pending prompt, including ones outside the active turn. */
  dismissInteractions(): void {
    this.inputController.dismissPendingApproval();
  }

  /**
   * Retention beyond the session's own work and interactions, which keep it from being idle. An
   * uncertain branch keeps its promised reconciliation. Recovered input is kept only for a
   * conversation that can be reattached; nothing can acquire a detached draft again.
   */
  get canEvict(): boolean {
    return !this.presentation && this.canRefreshHistory
      && (!this.composer.hasRecovery || !this.session.conversationId);
  }

  /** Nothing but the presentation depends on the loaded history, so it can be read again in place. */
  get canRefreshHistory(): boolean {
    return !('promise' in this.#hydration) && this.titleWork.size === 0 && !this.recovery.hasPendingWork
      && !this.conversationController.hasPendingPersistence && !this.conversationController.hasBranchDraft;
  }

  /**
   * Checks the shown history and, when `reload` drops it (returning true), loads it again. Until a load has
   * succeeded, main sends are refused and session messages wait: nothing can reach a provider session that
   * predates the history, or be replaced by a later load. A failed load stays refused for the presentation
   * to show and retry.
   */
  async refreshHistory(reload: () => Promise<boolean>): Promise<void> {
    const previous = this.historyRefresh;
    this.historyRefresh = 'checking';
    this.publish('work');
    try {
      if (!await reload()) return;
      if (this.#hydration.phase === 'ready') this.#hydration = { phase: 'idle' };
      this.historyRefresh = 'reloading';
      await this.hydrate().catch(() => undefined);
    } finally {
      // An unchanged check keeps a failed reload refused.
      if (this.historyRefresh === 'checking') this.historyRefresh = previous;
      this.publish('work');
    }
  }

  /** `reloading` lasts until a load of the dropped history succeeds. */
  private historyRefresh: 'checking' | 'reloading' | null = null;

  /**
   * Applies native permission changes through the same owner as toolbar selections. A report of the
   * mode this session already runs is not a change and must not overwrite another tab's later pick.
   */
  async updatePermissionMode(mode: string): Promise<void> {
    if (getSessionSettingsSnapshot(this.session, this.plugin).permissionMode === mode) return;
    await updateSessionProviderSettings(this.session, this.plugin, { selectedPermissionMode: mode });
    this.publish('settings');
  }

  syncProvider(): void {
    if (this.session.providerId) this.subagentManager.setTaskResultInterpreter(ProviderRegistry.getTaskResultInterpreter(this.session.providerId));
  }

  publish(change: SessionChange): void {
    if (change === 'tasks') this.#agents = null;
    this.presentation?.onChanged(change);
    this.session.notifyChanged();
  }

  bindSuggestion(turnId: string, isCurrent: () => boolean): void {
    this.presentation?.suggestions.bindTurn(turnId, isCurrent);
  }

  captureReview(outcome: TabReviewOutcome): () => void {
    const attention = this.session.attention;
    const epoch = attention.reviewEpoch;
    return () => {
      if (epoch !== attention.reviewEpoch) return;
      if (this.presentation?.isVisible()) {
        if (outcome === 'completed') this.scheduleReplyRead();
        return;
      }
      attention.markReviewRequired(outcome);
    };
  }

  acknowledgeReviewIfVisible(): void {
    if (this.presentation?.isVisible()) this.session.attention.acknowledgeReview();
  }

  #readFrame?: ScheduledAnimationFrame;

  /** A queued tab switch can hide a newly loaded reply before the browser draws it. */
  scheduleReplyRead(): void {
    const { conversationId, providerId } = this.session;
    if (!conversationId || !providerId || !this.presentation) return;
    const services = ProviderWorkspaceRegistry.getIfInitialized(providerId);
    if (!services?.markReplyRead) return;

    // Never fall back to an earlier checkpoint when the displayed tail has no confirmed completion.
    const reply = this.state.lastMessage;
    if (reply?.role !== 'assistant' || reply.completedAt === undefined || !reply.assistantMessageId) return;
    const checkpoint = reply.assistantMessageId;
    this.#readFrame?.cancel();
    this.#readFrame = scheduleAnimationFrame(() => {
      this.#readFrame = undefined;
      if (!this.presentation?.isVisible() || this.#hydration.phase !== 'ready' || this.historyRefresh
        || this.state.isRewinding || this.conversationController.hasBranchDraft
        || this.state.lastMessage?.assistantMessageId !== checkpoint) return;

      const binding = this.plugin.getConversationMetadata(conversationId);
      if (binding?.providerId !== providerId) return;
      const { sessionId, providerState, resumeAtMessageId } = binding;
      void services.markReplyRead?.({ sessionId, providerState, resumeAtMessageId }, checkpoint).catch(() => undefined);
    }, this.presentation.messagesEl.ownerDocument.defaultView);
  }

  attach(presentation: SessionPresentation): void {
    if (this.presentation) throw new Error('Session model already attached');
    this.presentation = presentation;
    try {
      this.state.queueIndicatorEl = presentation.queueIndicatorEl;
      const welcome = this.transcript.attach(presentation.renderer, presentation.messagesEl,
        () => pickWelcomeGreeting(this.plugin.settings.userName?.trim(), new Date(), Math.random()));
      presentation.setWelcomeEl(welcome);
      this.session.sideChat.attachPresentation(presentation.side);
      this.inlinePrompts.setActive(this.session.sideChat.destination === 'main');
      this.composer.restoreRecovered();
      this.inputController.queue.updateIndicator();
    } catch (error) {
      this.detach();
      throw error;
    }
  }

  detach(expected?: SessionPresentation): void {
    if (expected && this.presentation !== expected) return;
    this.#readFrame?.cancel();
    this.#readFrame = undefined;
    // A branch preview exists only in the presentation showing it; reattachment renders the full transcript.
    if (this.presentation) this.conversationController.cancelBranchDraft({ render: false });
    this.session.sideChat.detachPresentation();
    this.inlinePrompts.detachPresentation();
    this.linkedContentController.unmountWelcome();
    this.linkedContentController.unmountInfoRow();
    this.transcript.detach();
    this.presentation = null;
  }

  /** Whether the shown transcript is loaded; only this model's loads and conversation changes move it. */
  get hydrationState(): 'idle' | 'loading' | 'ready' | 'failed' {
    return this.#hydration.phase === 'publishing' ? 'ready' : this.#hydration.phase;
  }

  async hydrate(): Promise<void> {
    if (this.hydrationState === 'ready') return;
    if ('promise' in this.#hydration) return this.#hydration.promise;
    const promise = this.conversationController.loadActive().then(() => {
      if ('promise' in this.#hydration) this.#hydration.phase = 'publishing';
      if (this.historyRefresh === 'reloading') {
        this.historyRefresh = null;
        this.publish('work');
      }
      this.session.notifyHydrated();
      this.#hydration = { phase: 'ready' };
    }).catch(error => {
      this.#hydration = { phase: 'failed' };
      throw error;
    });
    this.#hydration = { phase: 'loading', promise };
    return promise;
  }

  async ensureExecutionInitialized(): Promise<boolean> {
    const coordinator = this.session.executionCoordinator;
    if (coordinator.state === 'idle' || coordinator.state === 'active') return true;
    try {
      const providerId = requireSessionProviderId(this.session, this.plugin);
      await ProviderWorkspaceRegistry.ensureInitialized(this.plugin.providerHost, providerId);
      if (this.session.isDisposed) return false;
      const conversation = this.session.conversationId ? await this.plugin.getReconciledConversation(this.session.conversationId) : null;
      if (this.session.isDisposed) return false;
      await coordinator.bindConversation(conversation ? createConversationExecutionBinding(conversation) : null);
      if (conversation) await coordinator.prepare();
      this.publish('settings');
      return !this.session.isDisposed;
    } catch (error) {
      new Notice(error instanceof Error ? error.message : 'Failed to initialize chat execution');
      return false;
    }
  }

  dispose(): void {
    this.detach();
    this.inlinePrompts.dismissAll();
    this.streamController.dispose();
    this.linkedContentController.destroy();
    this.subagentManager.clear();
    this.state.dispose();
    this.recovery.dispose();
  }

  async drainAuxiliaryWork(): Promise<void> {
    this.titleGenerationService.cancel();
    this.recovery.dispose();
    await Promise.allSettled(this.titleWork);
  }
}

export function createSessionMessageId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/** Kept outside the evictable main model so a completed child and its source remain available. */
export function createSessionSideChat(session: ChatSessionRuntime, plugin: ChatSessionHost): SideChatController {
  return new SideChatController({
    plugin,
    // Drafts belong to the attached view; only unsent recovery may need a model to retain it.
    drafts: {
      capture: destination => session.peekModel?.composer.capture(destination) ?? { content: '', images: [] },
      consume: destination => session.peekModel?.composer.consume(destination) ?? { content: '', images: [] },
      restore: (destination, draft, options) => session.model.composer.restore(destination, draft, options),
      changeDestination: update => session.peekModel ? session.peekModel.composer.changeDestination(update) : update(),
    },
    parent: {
      get conversationId() { return session.conversationId; },
      get providerId() { return session.providerId; },
      get isLive() { return !session.isDisposed; },
      getSettings: () => getSessionSettingsSnapshot(session, plugin),
      captureForkSource: async () => {
        const capture = (model: SessionModel) => captureLatestCompletedForkSource({
          get conversationId() { return session.conversationId; },
          get providerId() { return session.providerId; },
          get draftModel() { return session.draftModel; },
          settledTranscriptEnd: messages => model.settledTranscriptEnd(messages),
          state: model.state, executionCoordinator: session.executionCoordinator,
        }, plugin, () => !session.isDisposed);
        if (session.isDisposed) return { ok: false, reason: 'stale-binding' };
        // The attached transcript is the source the user chose; only an evicted parent needs reloading.
        return session.peekModel ? capture(session.peekModel) : session.withModel(capture);
      },
    },
    onDestinationChanged: () => {
      const model = session.peekModel;
      if (!model) return;
      model.inlinePrompts.setActive(session.sideChat.destination === 'main');
      if (session.sideChat.destination === 'side') model.conversationController.cancelBranchDraft();
      model.publish('destination');
    },
    onStatusChanged: () => session.notifyChanged(),
    onSettingsChanged: () => session.peekModel?.publish('settings'),
  });
}
