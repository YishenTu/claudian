import { Notice } from 'obsidian';

import type { ProviderCapabilities } from '@/core/providers/types';
import type { ChatMessage } from '@/core/types';
import type {
  ChatExecutionCoordinator,
  ChatSteerOutcome,
  ChatTurnSubmission,
} from '@/features/chat/execution/ChatExecutionCoordinator';
import type { ChatState } from '@/features/chat/state/ChatState';
import type { ChatTurnRequest, QueuedMessage } from '@/features/chat/state/types';
import type { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';

/** The user message a provider is expected to echo for submitted input. */
export interface PendingProviderUserMessage {
  displayContent: string;
  persistedContent?: string;
  linkedContentPath?: string;
  images?: ChatMessage['images'];
}

type SteerState =
  // The queue strip can be dismissed before the RPC answers.
  | { phase: 'sending' | 'declined'; visible: boolean }
  | { phase: 'turn-ended' } // The RPC still owns the decision to return or retain this input.
  | { phase: 'accepted' | 'uncertain' } // An echo may still identify this message.
  | { phase: 'echoed' }
  | { phase: 'parked' | 'restored' };

export interface PendingSteerState {
  readonly conversationId: string;
  readonly coordinator: ChatExecutionCoordinator;
  readonly submissionId: string;
  readonly message: QueuedMessage;
  readonly expectedProviderMessage: PendingProviderUserMessage;
  state: SteerState;
}

/** A provider-echoed user message, claimed by the steer it confirms when there is one. */
export interface ProviderEchoClaim {
  /** Null when the echo does not confirm a pending steer. */
  readonly expected: PendingProviderUserMessage | null;
  /** Resolves with any persistence error; capturing display input never waits for persistence. */
  readonly acceptance: Promise<unknown>;
  /** Releases a settled steer once its message is rendered. */
  settle(): void;
}

export interface TurnSteeringDeps {
  state: ChatState;
  turns: Pick<TurnCoordinator, 'isResponding'>;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  getCapabilities: () => ProviderCapabilities;
  canStartTurn?: () => boolean;
  toQueuedChatTurn: (message: QueuedMessage) => { displayContent: string; request: ChatTurnRequest };
  createSubmission: (displayContent: string, request: ChatTurnRequest) => ChatTurnSubmission;
  /** The queue strip shows the visible pending steer of the current conversation. */
  onVisibleSteerChanged: () => void;
  /** Returns a definitely unsent steer to the owner of queued and composer input. */
  returnUnsent: (message: QueuedMessage) => void;
}

/**
 * Owns steering follow-up input into the running provider turn: one pending steer per
 * conversation, from submission through provider correlation or its return as unsent input.
 */
export class TurnSteering {
  private readonly pendingSteersByConversation = new Map<string, PendingSteerState>();

  constructor(private readonly deps: TurnSteeringDeps) {}

  /** The current conversation's pending steer. */
  get current(): PendingSteerState | null {
    const conversationId = this.deps.state.currentConversationId;
    if (!conversationId) return null;
    return this.pendingSteersByConversation.get(conversationId) ?? null;
  }

  get visibleMessage(): QueuedMessage | null {
    const pending = this.current;
    return pending && 'visible' in pending.state && pending.state.visible ? pending.message : null;
  }

  /** An unanswered Stop must not rewind across a possibly delivered steer. */
  get mayHaveReachedProvider(): boolean {
    const phase = this.current?.state.phase;
    return phase !== undefined && phase !== 'declined' && phase !== 'parked' && phase !== 'restored';
  }

  get canSteer(): boolean {
    return this.deps.turns.isResponding
      && this.deps.state.currentConversationId !== null
      && this.current === null
      && this.deps.getCapabilities().supportsTurnSteer === true
      && this.deps.getExecutionCoordinator()?.systemInstructions != null;
  }

  async steer(
    queuedMessage: QueuedMessage,
    reportFailure: (message: string) => void = message => { new Notice(message); },
    signal?: AbortSignal,
  ): Promise<PendingSteerState> {
    const { state } = this.deps;
    const coordinator = this.deps.getExecutionCoordinator()!;
    const conversationId = state.currentConversationId!;
    const { displayContent, request } = this.deps.toQueuedChatTurn(queuedMessage);
    const submission = this.deps.createSubmission(displayContent, request);
    const pending: PendingSteerState = {
      conversationId,
      coordinator,
      expectedProviderMessage: {
        displayContent,
        persistedContent: request.text,
        images: request.images,
      },
      submissionId: submission.submissionId,
      message: queuedMessage,
      state: { phase: 'sending', visible: true },
    };
    this.pendingSteersByConversation.set(conversationId, pending);
    this.deps.onVisibleSteerChanged();

    if (signal?.aborted || this.deps.canStartTurn?.() === false
      || state.cancelRequested || state.isRewinding) {
      pending.state = { phase: 'declined', visible: true };
      return pending;
    }

    let outcome: ChatSteerOutcome;
    try {
      outcome = await coordinator.steer(submission, signal);
    } catch (error) {
      outcome = { delivery: 'uncertain', error };
    }
    // An echo is already proof of delivery, even if the RPC failed or returned false.
    if (pending.state.phase === 'echoed') return pending;
    if (outcome.delivery === 'not-sent') {
      pending.state = { phase: 'declined', visible: 'visible' in pending.state && pending.state.visible };
      if (outcome.error) reportFailure('Failed to steer the queued message. It is still available.');
      return pending;
    }

    const turnEnded = pending.state.phase === 'turn-ended';
    pending.state = { phase: outcome.delivery };
    if (outcome.delivery === 'accepted') pending.message.onDelivery?.(true);
    this.#refresh(pending);
    if (turnEnded) this.#release(pending);
    if (outcome.delivery === 'uncertain') {
      reportFailure('Steer delivery could not be confirmed. The message was not requeued to avoid sending it twice.');
    }
    return pending;
  }

  /**
   * Steers and settles definitely unsent input: `drop` discards it, `restore` returns it to the
   * composer (parking it while its conversation is inactive). Accepted or uncertain delivery stays
   * pending for provider correlation and is never resent.
   */
  async steerMessage(
    queuedMessage: QueuedMessage,
    unsent: 'drop' | 'restore',
    reportFailure?: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<'accepted' | 'uncertain' | 'not-sent'> {
    const pending = await this.steer(queuedMessage, reportFailure, signal);
    if (pending.state.phase === 'declined') {
      if (unsent === 'drop') this.#release(pending);
      else this.restoreIfDefinitelyUnsent(pending);
      return 'not-sent';
    }
    return pending.state.phase === 'uncertain' ? 'uncertain' : 'accepted';
  }

  #release(pending: PendingSteerState): void {
    if (this.pendingSteersByConversation.get(pending.conversationId) !== pending) return;
    this.pendingSteersByConversation.delete(pending.conversationId);
    // The coordinator retains acknowledged or uncertain input for a late, identified echo.
    if (pending.state.phase !== 'accepted' && pending.state.phase !== 'uncertain') {
      pending.coordinator.releaseSteerCorrelation(pending.submissionId);
    }
  }

  /** Hide the current queue presentation without changing delivery or correlation. */
  clearCurrentUi(): void {
    const pending = this.current;
    if (!pending || !('visible' in pending.state)) return;
    pending.state.visible = false;
    this.#refresh(pending);
  }

  finishTurn(conversationId: string | null): void {
    if (!conversationId) return;
    const pending = this.pendingSteersByConversation.get(conversationId);
    if (!pending) return;
    switch (pending.state.phase) {
      case 'sending':
        pending.state = { phase: 'turn-ended' };
        this.#refresh(pending);
        break;
      case 'accepted':
      case 'uncertain':
      case 'echoed':
        this.#release(pending);
        break;
      // Keep pending results and rejected input with the original conversation until resolved.
      case 'declined':
      case 'parked':
      case 'restored':
      case 'turn-ended':
        break;
    }
  }

  /** Returns a definitely unsent steer now, or parks it until its conversation is active again. */
  restoreIfDefinitelyUnsent(pending: PendingSteerState): void {
    if (pending.state.phase !== 'declined') return;
    if (pending.conversationId !== this.deps.state.currentConversationId) {
      pending.state = { phase: 'parked' };
      return;
    }
    this.#restoreForActiveConversation(pending);
  }

  /** Restores a steer parked for the newly active conversation; returns whether one was restored. */
  resumeParked(): boolean {
    const pending = this.current;
    if (pending?.state.phase !== 'parked') return false;
    this.#restoreForActiveConversation(pending);
    return true;
  }

  claimProviderEcho(nativeUserMessageId: string | undefined, inputId?: string): ProviderEchoClaim {
    const current = this.current;
    const pending = current && this.mayHaveReachedProvider && current.state.phase !== 'echoed'
      && (inputId === undefined || current.submissionId === inputId) ? current : null;
    const coordinator = pending?.coordinator ?? this.deps.getExecutionCoordinator();
    const submission = !pending && inputId ? coordinator?.getSteerSubmission(inputId) : undefined;
    const settle = () => {
      if (pending) this.#release(pending);
    };
    if (!pending && !submission) return { expected: null, acceptance: Promise.resolve(), settle };

    if (pending) {
      const acknowledged = pending.state.phase === 'accepted';
      pending.state = { phase: 'echoed' };
      if (!acknowledged) pending.message.onDelivery?.(true);
      this.#refresh(pending);
    }
    const expected = pending?.expectedProviderMessage ?? {
      displayContent: submission!.rawDisplayText,
      persistedContent: submission!.canonicalText,
      images: [...submission!.images],
    };
    const acceptance = coordinator!.acceptSteerFromProviderEvent(pending?.submissionId ?? inputId!, nativeUserMessageId)
      .then(() => undefined, (error: unknown) => error);
    return { expected, acceptance, settle };
  }

  #restoreForActiveConversation(pending: PendingSteerState): void {
    pending.state = { phase: 'restored' };
    this.#release(pending);
    this.deps.returnUnsent(pending.message);
    this.#refresh(pending);
  }

  #refresh(pending: PendingSteerState): void {
    if (pending.conversationId === this.deps.state.currentConversationId) {
      this.deps.onVisibleSteerChanged();
    }
  }
}
