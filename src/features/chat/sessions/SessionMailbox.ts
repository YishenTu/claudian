import type { MailboxMessage } from '@/core/session-tools/sessionMessageEnvelope';
import type { SessionToolDeliveryStatus, SessionToolSendMode, SessionToolSendStatus } from '@/core/session-tools/sessionToolSpecs';
import { SessionMessageDeferredError } from '@/features/chat/input/MainTurnExecution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { throwIfAborted } from '@/utils/abort';

interface MailboxEntry {
  readonly message: MailboxMessage;
  /** Queue order: interrupts first, newest first, then ordinary entries in admission order. */
  readonly rank: number;
  /** Repeated read failures back off for this entry only. */
  readonly retryDelayMs?: number;
}

type Dispatch =
  | { phase: 'idle' | 'selecting' | 'sending' | 'cancelled' | 'reported' }
  | { phase: 'preparing'; entry: MailboxEntry }
  | { phase: 'retry-history'; entry: MailboxEntry & { retryDelayMs: number } }
  | { phase: 'waiting-for-history'; timer: number };

export interface SessionMessageDelivery {
  /** Null only for an interrupt that just stops the recipient. */
  readonly message: MailboxMessage | null;
  /** Omitted for a queued message. */
  readonly mode?: SessionToolSendMode;
  readonly signal: AbortSignal;
}

/**
 * Recipient-owned delivery of session messages: queue order, steering into a running turn, and
 * interrupts. User input and the existing execution owners decide when a queued message can start.
 */
export class SessionMailbox {
  private readonly pending: MailboxEntry[] = [];
  private admissions = 0;
  private dispatch: Dispatch = { phase: 'idle' };

  constructor(private readonly deps: {
    runtime: ChatSessionRuntime;
    isTargetAvailable(): boolean;
    onDiscard(messages: readonly MailboxMessage[]): void;
  }) {}

  get hasPending(): boolean { return this.pending.length > 0; }

  deliver(delivery: { message: MailboxMessage; mode?: undefined; signal: AbortSignal }): Promise<SessionToolDeliveryStatus>;
  deliver(delivery: SessionMessageDelivery): Promise<SessionToolSendStatus>;
  async deliver({ message, mode, signal }: SessionMessageDelivery): Promise<SessionToolSendStatus> {
    if (mode === 'steer' && message) {
      const model = this.deps.runtime.peekModel;
      const steered = model ? await model.inputController.steerSessionMessage(message, signal) : 'not-sent';
      if (steered === 'accepted') return 'steered';
      if (steered === 'uncertain') return 'uncertain';
      // With no turn to join, the message is queued like a normal send.
      throwIfAborted(signal, 'Session tool call was cancelled');
    }
    if (!message) return this.stop() ? 'interrupted' : 'idle';
    if (!this.isAvailable) throw new Error('The target session is unavailable');

    const admission = ++this.admissions;
    const entry: MailboxEntry = { message, rank: mode === 'interrupt' ? -admission : admission };
    // Stopped before the entry is queued; a dispatch woken meanwhile picks its head only after the
    // model is ready, by which time the entry is already first.
    const interrupted = mode === 'interrupt' && this.stop();
    this.insert(entry);
    if (this.pending[0] === entry && this.dispatch.phase === 'waiting-for-history') {
      window.clearTimeout(this.dispatch.timer);
      this.dispatch = { phase: 'idle' };
    }
    const starts = this.pending[0] === entry && this.dispatch.phase === 'idle' && this.canDispatch;
    this.notify();
    return interrupted ? 'interrupted' : starts ? 'started' : 'queued';
  }

  clear(): void {
    // A cancelled delivery still owns the dispatch slot until its send unwinds.
    const discarded = this.pending.splice(0);
    if (this.dispatch.phase === 'waiting-for-history') {
      window.clearTimeout(this.dispatch.timer);
      this.dispatch = { phase: 'idle' };
    } else if (this.dispatch.phase === 'retry-history') {
      this.dispatch = { phase: 'reported' };
    } else if (this.dispatch.phase === 'preparing') {
      // Page teardown cannot wait for onUnsent. Only this side of handoff is definitely unsent.
      discarded.unshift(this.dispatch.entry);
      this.dispatch = { phase: 'reported' };
    } else if (this.dispatch.phase === 'selecting' || this.dispatch.phase === 'sending') {
      this.dispatch = { phase: 'cancelled' };
    }
    if (discarded.length) {
      this.deps.onDiscard(discarded.map(entry => entry.message));
      this.deps.runtime.publish('work');
    }
  }

  wake(): void {
    if (!this.hasPending) return;
    if (!this.isAvailable) {
      this.clear();
      return;
    }
    if (this.dispatch.phase !== 'idle' || !this.canDispatch) return;
    this.dispatch = { phase: 'selecting' };
    void this.deps.runtime.withModel(async model => {
      if (this.dispatch.phase !== 'selecting') return;
      if (!this.deps.isTargetAvailable()) { this.clear(); return; }
      // Chosen once the model is ready, so nothing admitted while it hydrated is overtaken.
      const head = this.pending[0];
      if (!head || !this.canDispatch) return;
      this.dispatch = { phase: 'preparing', entry: head };
      this.pending.shift();
      await model.inputController.sendSessionMessage(head.message, {
        assertBeforeHandoff: () => {
          if (this.dispatch.phase !== 'preparing' || !this.isAvailable) {
            throw new Error('Session message delivery was cancelled');
          }
          if (this.hasCompetingWork) throw new SessionMessageDeferredError('The recipient has competing work');
          this.dispatch = { phase: 'sending' };
        },
        onUnsent: disposition => {
          const { phase } = this.dispatch;
          if (phase !== 'preparing' && phase !== 'sending' && phase !== 'cancelled') return;
          this.dispatch = { phase: 'reported' };
          if (disposition === 'discarded' || phase === 'cancelled' || !this.isAvailable) {
            this.deps.onDiscard([head.message]);
          } else if (disposition === 'retry-history') {
            const entry = { ...head, retryDelayMs: Math.min(30_000, (head.retryDelayMs ?? 500) * 2) };
            this.insert(entry);
            this.dispatch = { phase: 'retry-history', entry };
          } else this.insert(head);
        },
      });
    }).catch(() => {
      const current = this.dispatch;
      if (current.phase !== 'selecting' && current.phase !== 'preparing') return;
      // A model that cannot hydrate fails its head entry rather than retrying it forever.
      const failed = current.phase === 'preparing' ? current.entry : this.pending.shift();
      if (failed) this.deps.onDiscard([failed.message]);
    }).finally(() => {
      // A failed read has no competing work to hold the mailbox. Arm the delay before
      // publishing, since publication itself wakes the next delivery.
      if (this.dispatch.phase === 'retry-history' && this.pending[0] === this.dispatch.entry) {
        const timer = window.setTimeout(() => {
          this.dispatch = { phase: 'idle' };
          this.wake();
        }, this.dispatch.entry.retryDelayMs);
        this.dispatch = { phase: 'waiting-for-history', timer };
      } else this.dispatch = { phase: 'idle' };
      this.deps.runtime.publish('work');
      this.wake();
    });
  }

  private get isAvailable(): boolean {
    return this.deps.runtime.acceptsIntents && this.deps.isTargetAvailable();
  }

  /** Work that defers a session message: checked when one is picked and again at provider handoff. */
  private get hasCompetingWork(): boolean {
    const runtime = this.deps.runtime;
    // Automatic replies own the main transcript. Detached tasks and side chats can run alongside it.
    return !runtime.admitsConversationOperations || runtime.hasPendingInteraction || runtime.executionCoordinator.blocksSessionMessage;
  }

  private get canDispatch(): boolean {
    const runtime = this.deps.runtime;
    const model = runtime.peekModel;
    return (model ? model.inputController.canStartSessionMessage : !runtime.turns.isActive) && !this.hasCompetingWork;
  }

  /** The user's Stop from outside the session's composer: also discards waiting messages; whether anything ran. */
  stopForUser(): boolean {
    this.clear();
    return this.stop();
  }

  /** Stops the recipient's main work as the user's Stop would, keeping waiting messages; whether anything ran. */
  private stop(): boolean {
    const runtime = this.deps.runtime;
    const model = runtime.peekModel;
    const running = runtime.hasStoppableMainWork;
    if (model) model.inputController.interruptForSessionMessage();
    else runtime.stopMainBackgroundWork();
    return running;
  }

  /** Also how a deferred entry returns: to its own place, not the front. */
  private insert(entry: MailboxEntry): void {
    const index = this.pending.findIndex(candidate => candidate.rank > entry.rank);
    this.pending.splice(index === -1 ? this.pending.length : index, 0, entry);
  }

  private notify(): void {
    this.wake();
    // Publication cannot reject an admission that already committed.
    try { this.deps.runtime.publish('work'); } catch { /* The session still owns the entry. */ }
  }
}
