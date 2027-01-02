import { randomUUID } from 'node:crypto';

import type { MailboxFile, WaitingMessage } from '@/core/messaging/MailboxFile';
import type { MessageDeliveryStatus, MessageSendMode, MessageSendStatus } from '@/core/messaging/messageDelivery';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import { SessionMessageDeferredError } from '@/features/chat/input/MainTurnExecution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { throwIfAborted } from '@/utils/abort';

interface MailboxEntry extends WaitingMessage {
  /** Repeated read failures back off for this entry only. */
  readonly retryDelayMs?: number;
}

type Dispatch =
  | { phase: 'idle' | 'selecting' | 'sending' | 'cancelled' | 'reported' }
  | { phase: 'preparing'; entry: MailboxEntry }
  | { phase: 'retry-history'; entry: MailboxEntry & { retryDelayMs: number } }
  | { phase: 'waiting-for-history'; timer: number };

export interface SessionMessageDelivery {
  readonly message: MailboxMessage;
  /** Omitted for a queued message. */
  readonly mode?: MessageSendMode;
  /** The saved timed message that this delivery replaces. */
  readonly id?: string;
  readonly signal: AbortSignal;
}

/**
 * Recipient-owned delivery of messages from other senders: queue order, steering into a running turn, and
 * interrupts. User input and the existing execution owners decide when a queued message can start.
 * A message stays saved until it is handed to the provider or dropped, so it outlives a reload.
 */
export class SessionMailbox {
  private readonly pending: MailboxEntry[];
  private admissions: number;
  private dispatch: Dispatch = { phase: 'idle' };

  constructor(private readonly deps: {
    runtime: ChatSessionRuntime;
    storage: MailboxFile;
    isTargetAvailable(): boolean;
    onDiscard(messages: readonly MailboxMessage[]): void;
  }) {
    const { conversationId } = deps.runtime;
    this.pending = conversationId ? deps.storage.load(conversationId) : [];
    this.admissions = Math.max(0, ...this.pending.map(entry => Math.abs(entry.rank)));
  }

  get hasPending(): boolean { return this.pending.length > 0; }

  deliver(delivery: { message: MailboxMessage; mode?: undefined; id?: string; signal: AbortSignal }): Promise<MessageDeliveryStatus>;
  deliver(delivery: SessionMessageDelivery): Promise<MessageSendStatus>;
  async deliver({ message, mode, id = randomUUID(), signal }: SessionMessageDelivery): Promise<MessageSendStatus> {
    if (mode === 'steer') {
      const model = this.deps.runtime.peekModel;
      const steered = model ? await model.inputController.steerSessionMessage(message, signal) : 'not-sent';
      if (steered === 'accepted') return 'steered';
      if (steered === 'uncertain') return 'uncertain';
      // With no turn to join, the message is queued like a normal send.
      throwIfAborted(signal, 'Session tool call was cancelled');
    }
    const recipientId = this.deps.runtime.conversationId;
    if (!recipientId || !this.isAvailable) throw new Error('The target session is unavailable');

    const admission = ++this.admissions;
    const entry: MailboxEntry = {
      id, recipientId, message, rank: mode === 'interrupt' ? -admission : admission,
    };
    // A message that cannot be saved is refused before anything is stopped for it.
    this.deps.storage.save(entry);
    // Stopped before the entry is queued; a dispatch woken meanwhile picks its head only after the
    // model is ready, by which time the entry is already first.
    const interrupted = mode === 'interrupt' && this.deps.runtime.stopMainWork();
    this.insert(entry);
    if (this.pending[0] === entry && this.dispatch.phase === 'waiting-for-history') {
      window.clearTimeout(this.dispatch.timer);
      this.dispatch = { phase: 'idle' };
    }
    const starts = this.pending[0] === entry && this.dispatch.phase === 'idle' && this.canDispatch;
    this.notify();
    return interrupted ? 'interrupted' : starts ? 'started' : 'queued';
  }

  /** Shutdown leaves waiting messages saved for the next launch; an attempt in progress settles in `onUnsent`. */
  suspend(): void {
    this.pending.length = 0;
    if (this.dispatch.phase === 'waiting-for-history') {
      window.clearTimeout(this.dispatch.timer);
      this.dispatch = { phase: 'idle' };
    }
  }

  /** Drops every message not handed over yet. */
  clear(): void {
    // A cancelled delivery still owns the dispatch slot until its send unwinds.
    const discarded = this.pending.splice(0);
    if (this.dispatch.phase === 'waiting-for-history') {
      window.clearTimeout(this.dispatch.timer);
      this.dispatch = { phase: 'idle' };
    } else if (this.dispatch.phase === 'retry-history') {
      this.dispatch = { phase: 'reported' };
    } else if (this.dispatch.phase === 'preparing') {
      // Only this side of handoff is definitely unsent.
      discarded.unshift(this.dispatch.entry);
      this.dispatch = { phase: 'reported' };
    } else if (this.dispatch.phase === 'selecting' || this.dispatch.phase === 'sending') {
      this.dispatch = { phase: 'cancelled' };
    }
    if (discarded.length) {
      this.discard(discarded);
      this.deps.runtime.publish('work');
    }
  }

  wake(): void {
    if (!this.hasPending) return;
    if (!this.deps.isTargetAvailable()) {
      this.clear();
      return;
    }
    if (this.dispatch.phase !== 'idle') return;
    if (this.isProviderTransitioning) {
      // Nothing else is sure to wake the mailbox once the provider accepts sessions again.
      const { providerId, executionCoordinator } = this.deps.runtime;
      void executionCoordinator.whenProviderTransitionEnds(providerId!).then(() => this.wake());
      return;
    }
    if (!this.canDispatch) return;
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
          // Removed first: a message that may have arrived is never sent again.
          this.deps.storage.remove([head.id]);
          this.dispatch = { phase: 'sending' };
        },
        onUnsent: disposition => {
          const { phase } = this.dispatch;
          if (phase !== 'preparing' && phase !== 'sending' && phase !== 'cancelled') return;
          this.dispatch = { phase: 'reported' };
          const shutDown = phase !== 'cancelled' && !this.deps.runtime.acceptsIntents;
          if (!shutDown && (disposition === 'discarded' || phase === 'cancelled' || !this.deps.isTargetAvailable())) {
            this.discard([head]);
            return;
          }
          // Only handoff removed it from the file. Otherwise it is still saved, and after shutdown the next launch may own it.
          if (phase === 'sending') this.deps.storage.save(head);
          if (shutDown) return;
          if (disposition === 'retry-history') {
            const entry = { ...head, retryDelayMs: Math.min(30_000, (head.retryDelayMs ?? 500) * 2) };
            this.insert(entry);
            this.dispatch = { phase: 'retry-history', entry };
          } else this.insert(head);
        },
      });
    }).catch(() => {
      const current = this.dispatch;
      if (current.phase !== 'selecting' && current.phase !== 'preparing') return;
      if (!this.deps.runtime.acceptsIntents) return;
      // A model that cannot hydrate fails its head entry rather than retrying it forever.
      const failed = current.phase === 'preparing' ? current.entry : this.pending.shift();
      if (failed) this.discard([failed]);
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

  private get isProviderTransitioning(): boolean {
    const { providerId, executionCoordinator } = this.deps.runtime;
    return providerId !== null && executionCoordinator.isProviderTransitioning(providerId);
  }

  private get isAvailable(): boolean {
    return this.deps.runtime.acceptsIntents && this.deps.isTargetAvailable();
  }

  /** Work that defers a session message: checked when one is picked and again at provider handoff. */
  private get hasCompetingWork(): boolean {
    const runtime = this.deps.runtime;
    // Automatic replies own the main transcript. Detached tasks and side chats can run alongside it.
    return !runtime.admitsConversationOperations || runtime.hasPendingInteraction || runtime.executionCoordinator.blocksSessionMessage
      || this.isProviderTransitioning;
  }

  private get canDispatch(): boolean {
    const runtime = this.deps.runtime;
    const model = runtime.peekModel;
    return (model ? model.inputController.canStartSessionMessage : !runtime.turns.isActive) && !this.hasCompetingWork;
  }

  private discard(entries: readonly MailboxEntry[]): void {
    // Stop, archive and delete must succeed even when the file cannot be written.
    try { this.deps.storage.remove(entries.map(entry => entry.id)); } catch { /* It may be offered again at launch. */ }
    this.deps.onDiscard(entries.map(entry => entry.message));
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
