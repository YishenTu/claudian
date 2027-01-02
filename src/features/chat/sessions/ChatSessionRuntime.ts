import type { DraftProfile } from '@/core/bootstrap/tabManagerState';
import type { ProviderBackgroundTask } from '@/core/execution';
import type { ProviderId } from '@/core/providers/types';
import type { ConversationSelections } from '@/core/types';
import type { ProfileSetup } from '@/core/types/Profile';
import { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ChatExecutionCoordinator } from '@/features/chat/execution/ChatExecutionCoordinator';
import { SessionHistorySync } from '@/features/chat/sessions/SessionHistorySync';
import type { SessionMailbox } from '@/features/chat/sessions/SessionMailbox';
import type { SessionChange, SessionModel } from '@/features/chat/sessions/SessionModel';
import type { SideChatController } from '@/features/chat/side-chat/SideChatController';
import { SessionAttention } from '@/features/chat/state/SessionAttention';
import type { ResponseProgress } from '@/features/chat/state/types';
import { type TurnCancelOptions, type TurnCancelReason, TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import { AsyncDisposal } from '@/utils/AsyncDisposal';

export interface SessionIdentity {
  conversationId: string | null;
  providerId: ProviderId | null;
  draftModel: string | null;
  draftProfile?: DraftProfile;
  /** A held draft session to reattach, while it has no conversation to be found by. */
  draftSessionKey?: string;
}

// Reading the toolbar caches provider defaults for the life of the draft. Only local
// edits need to travel with a profileless draft across workspace restores.
export class DraftSelections extends Map<ProviderId, ConversationSelections & { local?: boolean }> {
  merge(providerId: ProviderId, choices: ConversationSelections): void {
    const previous = this.get(providerId);
    const local = previous?.local || choices.selectedReasoning !== undefined || choices.selectedPermissionMode !== undefined;
    this.set(providerId, { ...previous, ...choices, local });
  }
}

type SessionBinding = { providerId: ProviderId | null } & (
  | { phase: 'draft'; selections: DraftSelections; draftModel: string | null; claimConversation?: (id: string) => void }
  | { phase: 'bound'; conversationId: string }
);

/** What outside observers hear from the session as it happens; nothing is retained. */
export type SessionSignal =
  | { readonly type: 'progress'; readonly progress: ResponseProgress }
  | { readonly type: 'interaction'; readonly interactionId: string; readonly pending: boolean };

/** The pool observes native completions that can arrive outside a foreground turn. */
type RuntimeSignal = SessionSignal | { readonly type: 'automatic-reply' };

let nextSessionKey = 0;

export class ChatSessionRuntime {
  /** Stable for the session's lifetime; how a held draft is reattached before it has a conversation. */
  readonly sessionKey = `session-${++nextSessionKey}`;
  readonly attention = new SessionAttention();
  /** Unsent composer input, shown by whichever view presents this session; it outlives the evictable model. */
  readonly drafts = new ComposerDraftController();
  private binding: SessionBinding;
  private currentModel: SessionModel | null = null;
  private mailboxOwner: SessionMailbox | null = null;
  private childOwner: SideChatController | null = null;
  private readonly listeners = new Set<() => void>();
  readonly history: SessionHistorySync;
  private readonly signalListeners = new Set<(signal: RuntimeSignal) => void>();
  private pendingBackgroundWork = 0;
  private readonly modelWork = new Set<Promise<unknown>>();
  private readonly disposal = new AsyncDisposal();

  get isDisposed(): boolean { return this.disposal.started; }
  get peekModel(): SessionModel | null { return this.currentModel; }
  get model(): SessionModel {
    if (!this.currentModel) {
      if (this.isDisposed) throw new Error('Cannot create a model for a disposed session');
      this.currentModel = this.createModel(this);
    }
    return this.currentModel;
  }

  get statusAttention() {
    const child = this.childOwner?.runtime?.state.attention;
    return child?.kind === 'action-required' ? child : this.attention.attention;
  }

  releaseModel(model: SessionModel): void {
    if (this.currentModel !== model || !model.canEvict || !this.isIdle) return;
    model.dispose();
    this.currentModel = null;
  }

  async ensureModel(): Promise<SessionModel> {
    const model = this.model;
    await model.hydrate();
    return model;
  }

  /** Holds the main model through hydration and the whole unsolicited event callback. */
  async withModel<T>(operation: (model: SessionModel) => Promise<T>): Promise<T> {
    if (this.isDisposed) throw new Error('Session is shutting down');
    const pending = this.ensureModel().then(operation);
    this.modelWork.add(pending);
    try { return await pending; }
    finally { this.modelWork.delete(pending); this.notifyChanged(); }
  }

  /** A closing view snapshots an admitted draft's promotion without waiting for its response. */
  async awaitIdentitySettlement(): Promise<void> {
    if (!this.conversationId && this.turns.isPreparing) {
      await new Promise<void>(resolve => {
        const check = () => {
          if (!this.conversationId && this.turns.isPreparing) return;
          unsubscribeRuntime();
          unsubscribeTurn();
          resolve();
        };
        const unsubscribeRuntime = this.subscribe(check);
        const unsubscribeTurn = this.turns.subscribe(check);
        check();
      });
    }
    await this.currentModel?.conversationController.awaitCreation();
  }

  get mailbox(): SessionMailbox | null { return this.mailboxOwner; }

  installMailbox(mailbox: SessionMailbox): void {
    if (this.mailboxOwner) throw new Error('Mailbox already installed');
    this.mailboxOwner = mailbox;
    this.subscribe(() => mailbox.wake());
  }

  installSideChat(side: SideChatController): void {
    if (this.childOwner) throw new Error('Side chat owner already installed');
    this.childOwner = side;
  }

  get sideChat(): SideChatController {
    if (!this.childOwner) throw new Error('Side chat owner is not configured');
    return this.childOwner;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyChanged(): void {
    for (const listener of this.listeners) listener();
  }

  /** Listeners run synchronously for every streamed chunk and must stay cheap. */
  subscribeSignals(listener: (signal: RuntimeSignal) => void): () => void {
    this.signalListeners.add(listener);
    return () => this.signalListeners.delete(listener);
  }

  signal(signal: RuntimeSignal): void {
    for (const listener of this.signalListeners) listener(signal);
  }

  /** Delivers a change to the attached presentation, if any, and to session observers once. */
  publish(change: SessionChange): void {
    if (this.currentModel) this.currentModel.publish(change);
    else this.notifyChanged();
  }

  /** Selections survive presentation changes and idle provider release. */
  readonly effortReturnPoints = new Map<string, string>();
  /** The single owner of this session's foreground turn activity. */
  readonly turns = new TurnCoordinator(() => this.admitsConversationOperations);
  private backgroundWork: Promise<void> = Promise.resolve();
  private identityRevisionValue = 0;

  constructor(
    identity: SessionIdentity,
    private readonly coordinator: ChatExecutionCoordinator,
    private readonly createModel: (session: ChatSessionRuntime) => SessionModel,
    claimConversation?: (id: string) => void,
    readRevision?: (id: string) => Promise<string | null>,
  ) {
    this.history = new SessionHistorySync(this, readRevision);
    const { providerId, conversationId, draftModel } = identity;
    this.binding = conversationId === null
      ? { phase: 'draft', selections: new DraftSelections(), draftModel, providerId, claimConversation }
      : { phase: 'bound', conversationId, providerId };
    let wasActive = false;
    this.turns.subscribe(() => {
      // Session work changes at admission and release; phases within a turn are presentation.
      if (this.turns.isActive === wasActive) return;
      wasActive = this.turns.isActive;
      this.publish('work');
    });
    // A loaded model publishes attention itself; a released one leaves session lists to us.
    this.attention.subscribe(() => {
      if (!this.currentModel) this.notifyChanged();
    });
  }

  get providerId(): ProviderId | null { return this.binding.providerId; }
  get conversationId(): string | null { return this.binding.phase === 'bound' ? this.binding.conversationId : null; }
  get draftSelections(): DraftSelections | undefined {
    return this.binding.phase === 'draft' ? this.binding.selections : undefined;
  }
  get draftModel(): string | null { return this.binding.phase === 'draft' ? this.binding.draftModel : null; }
  get draftProfile(): DraftProfile | undefined {
    if (this.binding.phase !== 'draft') return;
    const id = this.peekModel?.conversationController.context.profileId;
    const { providerId, selections } = this.binding;
    const choices = providerId ? selections.get(providerId) : undefined;
    if (!id && !choices?.local) return;
    return { id: id ?? null, reasoning: choices?.selectedReasoning ?? null, permissionMode: choices?.selectedPermissionMode ?? null };
  }
  get executionCoordinator(): ChatExecutionCoordinator { return this.coordinator; }
  get acceptsIntents(): boolean { return !this.disposal.started; }
  get identityRevision(): number { return this.identityRevisionValue; }

  /** Admission is open, execution is allowed, and no conversation transition is running. */
  get admitsConversationOperations(): boolean {
    return this.acceptsIntents && !this.isConversationBusy;
  }

  /**
   * No admitted turn, background work, interaction, or history operation requires the provider.
   */
  get isIdle(): boolean {
    return !this.coordinator.isWritingNativeHistory && !this.turns.isActive && this.pendingBackgroundWork === 0 && this.modelWork.size === 0 && !this.hasBackgroundWork && !this.isConversationBusy
      && !this.hasPendingInteraction && !this.mailboxOwner?.hasPending;
  }

  private get isConversationBusy(): boolean {
    return !!this.currentModel?.state.isRewinding;
  }

  /** An approval or question awaits the user. */
  get hasPendingInteraction(): boolean {
    return !!this.currentModel?.hasPendingInteraction;
  }

  get canNavigateConversation(): boolean {
    return this.admitsConversationOperations && !this.turns.isActive && !this.coordinator.hasBackgroundWork;
  }

  /** A foreground response remains active from admission through settlement. */
  get hasActiveTurn(): boolean {
    return this.turns.isResponseActive;
  }

  /** Provider background turns, async subagents, or side chat work that outlives the foreground turn. */
  get hasBackgroundWork(): boolean {
    return this.coordinator.hasBackgroundWork || !!this.currentModel?.hasPendingWork
      || !!this.currentModel?.hasQueuedInput || !!this.childOwner?.isWorking;
  }

  /** Main-destination work already published to the user, excluding detached side work. */
  get hasMainBackgroundWork(): boolean { return this.coordinator.publishedBackgroundWork; }

  /** Work that can delay a main turn's completion. A queued prompt belongs to the next turn. */
  get hasPendingTurnWork(): boolean {
    return this.hasMainBackgroundWork || !!this.currentModel?.hasPendingWork;
  }

  /** Main transcript work, excluding the independently owned side chat. */
  get isMainWorking(): boolean {
    // An idle approval can write native history without generating a response.
    return this.coordinator.isWritingNativeHistory || this.hasActiveTurn || this.hasPendingTurnWork || !!this.currentModel?.hasQueuedInput;
  }

  /**
   * Main work that Stop would cancel now. Narrower than `isMainWorking`, which also counts work that only
   * settles by itself, such as history recovery or a subagent the provider no longer lists.
   */
  get hasStoppableMainWork(): boolean {
    return this.hasActiveTurn || this.hasMainBackgroundWork || !!this.currentModel?.inputController.isPreparingMainTurn;
  }

  /** Any foreground or background work a user can see. */
  get isWorking(): boolean {
    return this.isMainWorking || !!this.childOwner?.isWorking;
  }

  /**
   * The one cancellation recipe for this session's turn: records the request, aborts the turn,
   * then cancels provider execution. Non-user reasons also release the turn's presentation.
   */
  cancelTurn(reason: TurnCancelReason, options: TurnCancelOptions = {}): boolean {
    if (!options.keepMailbox && reason !== 'shutdown') this.mailboxOwner?.clear();
    const cancelled = this.turns.cancel(reason);
    try {
      if (options.dismissInteractions) this.currentModel?.dismissInteractions();
    } finally {
      if (cancelled) this.coordinator.cancel();
    }
    return cancelled;
  }

  /** Live background tasks the bound provider session reports; changes publish `'tasks'`. */
  get providerBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.coordinator.getBackgroundTasks();
  }

  /** Stops one provider task; it leaves the list when the provider reports it ended. */
  stopBackgroundTask(taskId: string): Promise<void> {
    return this.coordinator.stopBackgroundTask(taskId);
  }

  /** User Stop for published main background work; a settling foreground turn keeps its response. */
  stopMainBackgroundWork(): void {
    if (this.hasMainBackgroundWork) this.coordinator.cancelBackgroundWork();
  }

  /** Stops main work as the user's Stop would, keeping waiting mailbox messages; whether anything ran. */
  stopMainWork(): boolean {
    const running = this.hasStoppableMainWork;
    if (this.currentModel) this.currentModel.inputController.interruptForSessionMessage();
    else this.stopMainBackgroundWork();
    return running;
  }

  /** The user's Stop from outside the session's composer: also discards waiting messages; whether anything ran. */
  stopForUser(): boolean {
    this.mailboxOwner?.clear();
    return this.stopMainWork();
  }

  /**
   * Shutdown's synchronous fence, ahead of the drain's `cancelTurn`: closes intent admission and
   * aborts the admitted turn, whose signal stops its provider execution. Interactions and detached
   * provider work stay untouched until the drain has joined navigation and close.
   */
  beginShutdown(): void {
    if (!this.disposal.begin()) return;
    this.mailboxOwner?.suspend();
    this.turns.cancel('shutdown');
    this.childOwner?.beginShutdown();
  }

  async runConversationNavigation(operation: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    if (!this.canNavigateConversation) return;
    await this.turns.run(async signal => { await operation(signal); }, 'navigation');
  }

  bindConversation(conversationId: string | null, providerId: ProviderId | null): void {
    this.replaceIdentity(conversationId, providerId, null);
  }

  selectDraftProfile({ providerId, model, reasoning, permissionMode, id }: ProfileSetup & { id: string | null }): void {
    this.draftSelections?.merge(providerId, {
      selectedReasoning: reasoning ?? undefined,
      ...(permissionMode !== null && { selectedPermissionMode: permissionMode }),
    });
    this.selectDraft(providerId, model, id);
  }

  /** Omit profileId for manual model changes. A rollback can explicitly clear it with null. */
  selectDraft(providerId: ProviderId | null, model: string | null, profileId?: string | null): void {
    const current = this.binding;
    if (current.phase !== 'draft') throw new Error('Cannot select a draft on a bound session');
    const changed = providerId !== current.providerId || model !== current.draftModel;
    if (changed) {
      this.binding = { ...current, providerId, draftModel: model };
      this.identityRevisionValue++;
    }
    // Both context and identity notifications must observe the complete selection.
    if (profileId !== undefined) this.model.conversationController.selectProfile(profileId ?? undefined);
    if (changed) this.publish('identity');
  }

  setConversationId(conversationId: string | null): void {
    this.replaceIdentity(conversationId, this.providerId, conversationId ? null : this.draftModel);
  }

  private replaceIdentity(conversationId: string | null, providerId: ProviderId | null, draftModel: string | null): void {
    const current = this.binding;
    if (current.phase === 'bound') {
      if (conversationId !== current.conversationId || providerId !== current.providerId) {
        throw new Error('Cannot replace the identity of a bound session');
      }
      return;
    }

    if (conversationId === null) return this.selectDraft(providerId, draftModel);
    // The pool must accept the ID before the draft or its revision changes.
    current.claimConversation?.(conversationId);
    this.binding = { phase: 'bound', conversationId, providerId };
    this.identityRevisionValue++;
    this.publish('identity');
  }

  enqueueBackgroundWork(work: () => Promise<void>, independent = false): Promise<void> | null {
    if (this.isDisposed) return null;

    const previous = this.backgroundWork.catch(() => undefined);
    // Independent notifications must precede reservations from later native events.
    const pending = independent ? (async () => work())() : previous.then(work);
    this.pendingBackgroundWork++;
    void pending.finally(() => {
      this.pendingBackgroundWork--;
      this.notifyChanged();
    }).catch(() => undefined);
    this.backgroundWork = independent
      ? Promise.allSettled([previous, pending]).then(() => undefined)
      : pending;
    return pending;
  }

  async awaitBackgroundWork(): Promise<void> {
    await this.backgroundWork.catch(() => undefined);
  }

  dispose(options: { save?: boolean } = {}): Promise<void> {
    this.beginShutdown();
    return this.disposal.run(() => this.disposeOnce(options.save !== false));
  }

  private async disposeOnce(save: boolean): Promise<void> {
    if (!this.cancelTurn('shutdown', { dismissInteractions: true })) this.coordinator.cancel();
    const model = this.currentModel;
    const results = await Promise.allSettled([
      // An admitted first turn can still launch its title request until the turn settles.
      this.turns.drain().finally(() => model?.drainAuxiliaryWork()),
      model?.inputController.drainSessionMentionPreparations(),
      this.awaitBackgroundWork(),
      ...this.modelWork,
      this.childOwner?.dispose(),
    ]);
    // A clean session holds nothing storage lacks; saving it could only overwrite stored state with less.
    if (save && model && this.conversationId && model.state.hasPendingConversationSave) {
      results.push(await model.conversationController.save(false)
        .then(value => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason })));
    }
    results.push(await this.coordinator.dispose()
      .then(value => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason })));
    model?.dispose();
    this.currentModel = null;
    this.listeners.clear();
    this.signalListeners.clear();
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason as unknown), 'Failed to drain session');
  }
}
