import { Notice } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ComposerDraftController } from '@/features/chat/composer/ComposerDraftController';
import type { ComposerShortcut } from '@/features/chat/composer/ComposerKeyIntent';
import { type QueueStripView, renderQueueStrip } from '@/features/chat/composer/QueueStrip';
import type { ChatState } from '@/features/chat/state/ChatState';
import { createQueuedMessage, mergeQueuedMessages } from '@/features/chat/state/chatTurnRequest';
import type { QueuedMessage } from '@/features/chat/state/types';
import type { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import type { TurnSteering } from '@/features/chat/turns/TurnSteering';
import { t } from '@/i18n/i18n';

export interface QueuedRelayStage {
  readonly roleId: string | null;
  readonly roleName: string;
  readonly prompt: string;
  readonly rawStageText: string;
}

export interface DraftRelayPreview {
  readonly mode: 'delegate' | 'pipeline';
  readonly stages: ReadonlyArray<{ readonly roleName: string | null }>;
}

export interface TurnQueueDeps {
  onWorkChanged?: () => void;
  state: ChatState;
  turns: TurnCoordinator;
  drafts: Pick<ComposerDraftController, 'restore'>;
  steering: TurnSteering;
  canStartTurn: () => boolean;
  getTabProviderId: () => ProviderId | null;
  getSteerShortcut: () => ComposerShortcut;
  /** Switches in-place to the next queued role before entering its turn. */
  prepareQueuedRole?: (roleId: string) => Promise<boolean>;
  /** Runs an admitted continuation inside the turn the queue opened for it. */
  runQueued: (message: QueuedMessage, signal: AbortSignal) => Promise<void>;
  /** A continuation that could not start or failed settles the review its predecessor deferred. */
  onContinuationFailed: () => void;
  /** Called once queue, pipeline, and active turns settle idle. */
  onSettledIdle?: () => void;
  /** Called when the user bypasses the draft role dispatch strip (`×`). */
  onBypassDraftPreview?: () => void;
}

/**
 * Owns the main follow-up and multi-role auto-relay pipeline waiting behind the running turn:
 * its single follow-up slot or ordered `@Role` stages, scheduled continuation, and restoration to the composer.
 */
export class TurnQueue {
  readonly #write: (value: QueuedMessage | null) => void;
  #scheduled: { conversationId: string | null; timer: number | null } | null = null;
  #pipelineStages: QueuedRelayStage[] = [];
  #inFlightPipelineStage: QueuedRelayStage | null = null;
  #draftPreview: DraftRelayPreview | null = null;
  #switchGeneration = 0;

  constructor(private readonly deps: TurnQueueDeps) {
    const write = deps.state.claimQueuedMessageWriter();
    this.#write = value => { write(value); deps.onWorkChanged?.(); };
  }

  get message(): QueuedMessage | null {
    return this.deps.state.queuedMessage;
  }

  get hasPendingPipeline(): boolean {
    return this.#pipelineStages.length > 0 || this.#inFlightPipelineStage !== null;
  }

  /** Ordered auto-relay stages still waiting or currently switching roles. */
  get pendingPipelineStages(): readonly QueuedRelayStage[] {
    return this.#inFlightPipelineStage
      ? [this.#inFlightPipelineStage, ...this.#pipelineStages]
      : [...this.#pipelineStages];
  }

  get isBusy(): boolean {
    return this.message !== null || this.hasPendingPipeline;
  }

  get hasScheduled(): boolean {
    return this.#scheduled !== null;
  }

  setDraftPreview(preview: DraftRelayPreview | null): void {
    if (preview === null && this.#draftPreview === null) return;
    if (
      preview !== null
      && this.#draftPreview !== null
      && preview.mode === this.#draftPreview.mode
      && preview.stages.length === this.#draftPreview.stages.length
      && preview.stages.every((stage, idx) => stage.roleName === this.#draftPreview!.stages[idx].roleName)
    ) {
      return;
    }
    this.#draftPreview = preview;
    this.updateIndicator();
  }

  #notifyIfSettledIdle(): void {
    if (!this.deps.turns.isActive && !this.isBusy && !this.hasScheduled) {
      this.deps.onSettledIdle?.();
    }
  }

  enqueue(message: QueuedMessage): void {
    this.#write(mergeQueuedMessages(this.message, message));
    this.updateIndicator();
  }

  enqueuePipeline(stages: readonly QueuedRelayStage[]): void {
    this.#switchGeneration += 1;
    this.#pipelineStages = [...stages];
    this.#inFlightPipelineStage = null;
    this.deps.onWorkChanged?.();
    this.updateIndicator();
  }

  haltPipelineOnIncompleteTurn(): void {
    if (!this.hasPendingPipeline) return;
    this.withdrawToComposer();
  }

  clear(): void {
    this.#switchGeneration += 1;
    this.cancelScheduled();
    this.#pipelineStages = [];
    this.#inFlightPipelineStage = null;
    this.message?.onDelivery?.(false);
    this.#write(null);
    this.updateIndicator();
    this.#notifyIfSettledIdle();
  }

  withdrawToComposer(): void {
    this.#switchGeneration += 1;
    this.cancelScheduled();
    const message = this.message;
    const pendingPipeline = this.#drainPipelineStages();
    if (!message && pendingPipeline.length === 0) return;

    this.#write(null);
    if (pendingPipeline.length > 0) this.#restorePipelineToComposer(pendingPipeline);
    if (message) this.returnMessageToComposer(message, { merge: true });
    this.deps.onWorkChanged?.();
    this.updateIndicator();
    this.#notifyIfSettledIdle();
  }

  restoreToComposer(): void {
    this.#switchGeneration += 1;
    this.cancelScheduled();
    const message = this.message;
    const pendingPipeline = this.#drainPipelineStages();
    if (pendingPipeline.length > 0) this.#restorePipelineToComposer(pendingPipeline);
    if (message) this.returnMessageToComposer(message, { merge: true });
    this.#write(null);
    if (pendingPipeline.length > 0) this.deps.onWorkChanged?.();
    this.updateIndicator();
    this.#notifyIfSettledIdle();
  }

  /** Unsent input goes back to the main composer as its original draft text. */
  returnMessageToComposer(message: QueuedMessage | null, options: { merge?: boolean } = {}): void {
    if (!message) return;
    message.onDelivery?.(false);
    this.deps.drafts.restore('main', {
      content: message.turnRequest.draftContent ?? message.content,
      images: message.turnRequest.images,
    }, { merge: options.merge, focus: true, notify: true });
  }

  /** Unsent steering rejoins the queue while its turn still runs, otherwise the composer. */
  returnUnsent(message: QueuedMessage): void {
    const { turns } = this.deps;
    if (turns.isInFlight && !turns.cancelRequested) {
      this.#write(this.message ? mergeQueuedMessages(message, this.message) : message);
    } else {
      this.returnMessageToComposer(message, { merge: true });
    }
  }

  /** Returns whether a continuation now owns the queued message or next pipeline stage. */
  scheduleContinuation(): boolean {
    const { state } = this.deps;
    if (!this.message && this.#pipelineStages.length === 0) return false;
    if (this.#scheduled) return true;

    // The visible queue retains ownership until the scheduled callback enters a turn.
    const reservation = { conversationId: state.currentConversationId, timer: null as number | null };
    this.#scheduled = reservation;
    reservation.timer = window.setTimeout(
      () => {
        if (this.#scheduled !== reservation) return;
        if (state.currentConversationId !== reservation.conversationId
          || state.isRewinding) {
          this.restoreToComposer();
          return;
        }
        if (!this.deps.canStartTurn() || this.deps.turns.isActive) {
          this.cancelScheduled();
          return;
        }
        if (this.deps.getTabProviderId() === null) {
          this.cancelScheduled();
          new Notice(t('chat.selectAvailableModel'));
          return;
        }
        if (this.#pipelineStages.length > 0) {
          const stage = this.#pipelineStages.shift()!;
          this.#inFlightPipelineStage = stage;
          this.cancelScheduled();
          const gen = ++this.#switchGeneration;
          this.updateIndicator();
          void this.#runPipelineStage(stage, reservation.conversationId, gen);
          return;
        }
        const queuedMessage = this.message;
        if (!queuedMessage) {
          this.cancelScheduled();
          return;
        }
        void this.deps.turns.run(signal => {
          this.cancelScheduled();
          this.#write(null);
          this.updateIndicator();
          return this.deps.runQueued(queuedMessage, signal);
        }).catch(() => {
          if (this.#scheduled === reservation) this.cancelScheduled();
          this.deps.onContinuationFailed();
        })
          .finally(() => {
            queuedMessage.onDelivery?.(false);
            this.#notifyIfSettledIdle();
          });
      },
      0
    );
    return true;
  }

  async #runPipelineStage(stage: QueuedRelayStage, conversationId: string | null, generation: number): Promise<void> {
    const { state } = this.deps;
    let switched = true;
    if (stage.roleId !== null && this.deps.prepareQueuedRole) {
      try {
        switched = await this.deps.prepareQueuedRole(stage.roleId);
      } catch {
        switched = false;
      }
    }
    if (
      !switched
      || generation !== this.#switchGeneration
      || state.currentConversationId !== conversationId
      || state.isRewinding
      || !this.deps.canStartTurn()
      || this.deps.turns.isActive
      || this.deps.getTabProviderId() === null
    ) {
      this.#inFlightPipelineStage = null;
      if (generation === this.#switchGeneration) {
        this.#pipelineStages.unshift(stage);
        this.restoreToComposer();
        this.deps.onContinuationFailed();
      } else {
        this.deps.onWorkChanged?.();
        this.updateIndicator();
      }
      this.#notifyIfSettledIdle();
      return;
    }

    this.#inFlightPipelineStage = null;
    this.deps.onWorkChanged?.();
    this.updateIndicator();
    const message = createQueuedMessage(stage.rawStageText, {
      text: stage.prompt,
      draftContent: stage.rawStageText,
    });
    void this.deps.turns.run(signal => this.deps.runQueued(message, signal))
      .catch(() => {
        this.deps.onContinuationFailed();
      })
      .finally(() => {
        message.onDelivery?.(false);
        this.#notifyIfSettledIdle();
      });
  }

  #drainPipelineStages(): QueuedRelayStage[] {
    const stages = [
      ...(this.#inFlightPipelineStage ? [this.#inFlightPipelineStage] : []),
      ...this.#pipelineStages,
    ];
    this.#inFlightPipelineStage = null;
    this.#pipelineStages = [];
    return stages;
  }

  #restorePipelineToComposer(stages: readonly QueuedRelayStage[]): void {
    const text = stages.map(stage => stage.rawStageText).join(' -> ');
    if (!text) return;
    this.deps.drafts.restore('main', { content: text }, { merge: true, focus: true, notify: true });
  }

  cancelScheduled(): void {
    if (!this.#scheduled) return;
    if (this.#scheduled.timer !== null) window.clearTimeout(this.#scheduled.timer);
    this.#scheduled = null;
  }

  async steerNow(): Promise<void> {
    const { steering } = this.deps;
    const message = this.message;
    if (!message || !steering.canSteer) return;

    this.#write(null);
    await steering.steerMessage(message, 'restore');
  }

  /** The queued message, remaining pipeline stages, or visible pending steer. */
  get visible(): QueueStripView | null {
    if (this.#pipelineStages.length > 0) {
      return {
        kind: 'pipeline',
        stages: this.#pipelineStages.map(stage => ({
          roleName: stage.roleName,
          prompt: stage.prompt,
        })),
      };
    }
    if (this.message) {
      return {
        kind: 'queued', message: this.message, canSteer: this.deps.steering.canSteer, steerShortcut: this.deps.getSteerShortcut(),
      };
    }
    const pendingSteer = this.deps.steering.current;
    if (pendingSteer?.uiState === 'visible') {
      return { kind: 'steering', message: pendingSteer.message };
    }
    if (!this.deps.turns.isActive && this.#draftPreview) {
      return {
        kind: 'draft-relay',
        mode: this.#draftPreview.mode,
        stages: this.#draftPreview.stages,
      };
    }
    return null;
  }

  updateIndicator(): void {
    const el = this.deps.state.queueIndicatorEl;
    if (!el) return;
    renderQueueStrip(el, this.visible, {
      steer: () => { void this.steerNow(); },
      edit: () => this.withdrawToComposer(),
      discard: () => this.clear(),
      bypassDraft: () => this.deps.onBypassDraftPreview?.(),
    });
  }
}
