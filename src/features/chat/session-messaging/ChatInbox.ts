import { randomUUID } from 'node:crypto';

import { type InboxFiles, inboxHistoryThrough, type InboxMessage, type InboxMessageRef, type InboxSnapshot, inboxSnapshot, type InboxThread, lastInboxMessage, previewedHistory } from '@/core/messaging/InboxFiles';
import { formatInboxLetter, formatInboxQuote } from '@/core/messaging/inboxPrompt';
import type { MailboxFile, ScheduledMail, ScheduledTask } from '@/core/messaging/MailboxFile';
import type { MessageDeliveryStatus } from '@/core/messaging/messageDelivery';
import type { InboxSender } from '@/core/messaging/sessionMessageEnvelope';
import type { SessionToolInboxArgs, SessionToolInboxResult } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationSummary } from '@/core/types';
import { throwIfAborted } from '@/utils/abort';
import { SerialQueue } from '@/utils/SerialQueue';

import type { NewSessionOptions } from './sessionOptionResolution';

export type InboxDestination =
  | { readonly kind: 'existing'; readonly sessionId: string }
  | ({ readonly kind: 'new_chat' | 'quick_chat'; readonly taskFolderPath?: string; readonly permissionMode?: string }
    & Omit<NewSessionOptions, 'linkedContentPath'>);

interface Delivery {
  readonly sessionId: string;
  readonly status: MessageDeliveryStatus;
}

export interface InboxDelivery {
  readonly destination: InboxDestination;
  readonly text: string;
  readonly messageId: string;
  readonly sender: InboxSender;
  readonly restore: boolean;
}

type Letter =
  | { readonly kind: 'compose'; readonly destination: InboxDestination; readonly subject: string }
  | { readonly kind: 'reply'; readonly ref: InboxMessageRef }
  | { readonly kind: 'forward'; readonly ref: InboxMessageRef; readonly destination: InboxDestination; readonly previewIds?: readonly string[] };

type Deliver = (request: InboxDelivery) => Promise<Delivery>;

export type HumanInbox = Pick<ChatInbox, 'quote' | 'list' | 'sent' | 'compose' | 'subscribe' | 'setArchived' | 'markRead' | 'markUnread' | 'markFailed' | 'reply' | 'forward'>;

/** The human sees Sent on admission. A session sees only its own posts and mail handed off to it. */
function deliveredMessages(thread: InboxThread, undelivered: ReadonlySet<string>) {
  return thread.messages.filter(message => !message.failed && !undelivered.has(message.id));
}

export class ChatInbox {
  readonly #changes = new SerialQueue();
  /** Shared while views are mounted. Disk remains authoritative for every mutation. */
  #snapshot?: InboxSnapshot;
  readonly #listeners = new Set<() => void>();

  constructor(
    private readonly storage: () => { inbox: InboxFiles; mailbox: MailboxFile },
    private readonly deliver: Deliver,
  ) {}

  settled(): Promise<void> { return this.#changes.settled(); }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size) this.#snapshot = undefined;
    };
  }

  list() {
    return this.#changes.run(() => this.snapshot());
  }

  private async snapshot() {
    if (this.#snapshot) return this.#snapshot;
    const snapshot = await this.storage().inbox.list();
    if (this.#listeners.size && !snapshot.unavailableCount) this.#snapshot = snapshot;
    return snapshot;
  }

  /** One row per thread, ordered by the human's latest send even if the agent wrote back later. */
  async sent(snapshot?: InboxSnapshot) {
    const { threads } = snapshot ?? await this.list();
    return threads.flatMap(thread => {
      const message = lastInboxMessage(thread, 'user');
      return message ? [{ thread, message }] : [];
    }).sort((a, b) => b.message.at - a.message.at);
  }

  private async save(thread: InboxThread): Promise<void> {
    await this.storage().inbox.save(thread);
    if (this.#snapshot) {
      const others = this.#snapshot.threads.filter(item => item.id !== thread.id);
      this.#snapshot = inboxSnapshot([thread, ...others], this.#snapshot.unavailableCount);
    }
    this.notify();
  }

  private notify() {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* View failures cannot undo a committed message. */ }
    }
  }

  markFailed({ threadId, messageId }: InboxMessageRef): Promise<void> {
    return this.#changes.run(async () => {
      const { inbox, mailbox } = this.storage();
      // Admission may have succeeded without a Sent record. Only a confirmed absence
      // permits clearing the discard without recording failure in the thread.
      const thread = await inbox.readIfPresent(threadId);
      if (thread) {
        const messages = thread.messages.map(message => message.id === messageId ? { ...message, failed: true as const } : message);
        await this.save({ ...thread, messages });
      } else {
        this.#snapshot = undefined;
        this.notify();
      }
      mailbox.remove([messageId]);
    });
  }

  setArchived(threadId: string, archived: boolean, expectedAgentMessageId?: string): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.storage().inbox.read(threadId);
      // Send and archive must leave an intervening agent post in the inbox.
      if (expectedAgentMessageId && lastInboxMessage(thread, 'agent')?.id !== expectedAgentMessageId) return;
      if (thread.archived !== archived) await this.save({ ...thread, archived });
    });
  }

  markUnread(threadId: string): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.storage().inbox.read(threadId);
      if (!thread.unread) await this.save({ ...thread, unread: true });
    });
  }

  markRead(threadId: string, messageId: string): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.storage().inbox.read(threadId);
      // Do not mark a newer post read while an older snapshot is being opened.
      if (thread.unread && thread.messages.at(-1)!.id === messageId) await this.save({ ...thread, unread: false });
    });
  }

  private async ownedThread(sessionId: string, threadId: string) {
    const thread = await this.storage().inbox.read(threadId).catch(() => null);
    if (thread?.sessionId === sessionId) {
      const messages = deliveredMessages(thread, this.storage().mailbox.undeliveredIds);
      if (messages.length) return { thread, messages };
    }
    throw new Error('Inbox thread unavailable to this session.');
  }

  async forSession(caller: ConversationSummary, args: SessionToolInboxArgs, signal: AbortSignal): Promise<SessionToolInboxResult> {
    if (args.action === 'list') {
      // Read the thread and the mailbox exclusion set together. A discard writes
      // the failed flag before removing its exclusion from the mailbox.
      const { threads, undelivered } = await this.#changes.run(async () => {
        const { threads } = await this.snapshot();
        return { threads, undelivered: this.storage().mailbox.undeliveredIds };
      });
      throwIfAborted(signal, 'Inbox list cancelled');
      const visible = threads.flatMap(thread => {
        if (thread.sessionId !== caller.id) return [];
        const messages = deliveredMessages(thread, undelivered);
        const latest = messages.at(-1);
        return latest ? [{
          threadId: thread.id, subject: thread.subject, messageCount: messages.length,
          lastAuthor: latest.author.kind, lastMessageAt: latest.at,
          preview: latest.text.trim().replace(/\s+/g, ' ').slice(0, 160),
        }] : [];
      });
      return { threads: visible.sort((a, b) => b.lastMessageAt - a.lastMessageAt) };
    }
    if (args.action === 'read') {
      const { thread, messages } = await this.#changes.run(() => this.ownedThread(caller.id, args.threadId));
      throwIfAborted(signal, 'Inbox read cancelled');
      return {
        threadId: thread.id, subject: thread.subject,
        messages: messages.map(({ id, author, at, text, replyTo }) => ({
          messageId: id, author: author.kind, at, text, ...(replyTo && { replyTo }),
        })),
        // The recipient gets only the quote the user sent, without source identifiers.
        ...(thread.source && {
          quotedHistory: thread.source.history.filter(message => !message.failed).map(({ author, at, text }) => ({
            author: author.kind, at, text, ...(author.kind === 'agent' && { title: author.title }),
          })),
        }),
      };
    }
    return this.#changes.run(async () => {
      const previous = args.threadId === undefined ? undefined : (await this.ownedThread(caller.id, args.threadId)).thread;
      throwIfAborted(signal, 'Inbox post cancelled');
      const message: InboxMessage = {
        id: randomUUID(), at: Date.now(), text: args.text,
        author: { kind: 'agent', title: caller.title, sessionId: caller.id },
      };
      const threadId = previous?.id ?? randomUUID();
      await this.save({
        ...previous, id: threadId, sessionId: caller.id, subject: previous?.subject ?? args.subject ?? caller.title,
        messages: [...(previous?.messages ?? []), message], archived: false, unread: true,
      });
      return { threadId, messageId: message.id };
    });
  }

  compose(destination: InboxDestination, subject: string, text: string) {
    return this.send({ kind: 'compose', destination, subject }, text);
  }

  reply(ref: InboxMessageRef, text: string) {
    return this.send({ kind: 'reply', ref }, text);
  }

  forward(ref: InboxMessageRef, text: string, destination: InboxDestination, previewIds: readonly string[]) {
    return this.send({ kind: 'forward', ref, destination, previewIds }, text);
  }

  async validateQuote(mail: ScheduledMail, recipientId?: string): Promise<void> {
    if (mail.kind === 'compose') return;
    const { thread } = await this.readQuote(mail);
    if (mail.kind === 'reply' && thread.sessionId !== recipientId) throw new Error('A reply must go to its original session.');
  }

  sendScheduled(task: ScheduledTask) {
    const { mail, message } = task;
    if (!mail) throw new Error('Expected scheduled mail.');
    if (mail.kind === 'reply') return this.send({ kind: 'reply', ref: mail.ref }, message.text, task);
    const destination: InboxDestination = 'recipientId' in task
      ? { kind: 'existing', sessionId: task.recipientId }
      : { ...task.newSession, kind: task.newSession.chat ?? 'new_chat' };
    return this.send(mail.kind === 'compose'
      ? { kind: 'compose', destination, subject: task.title }
      : { kind: 'forward', destination, ref: mail.ref }, message.text, task);
  }

  quote(thread: InboxThread, messageId: string): InboxMessage[] {
    return inboxHistoryThrough(thread, messageId, this.storage().mailbox.undeliveredIds);
  }

  private async readQuote(letter: Exclude<ScheduledMail, { kind: 'compose' }> & { readonly previewIds?: readonly string[] }) {
    const { ref } = letter;
    const thread = await this.storage().inbox.read(ref.threadId);
    const eligible = this.quote(thread, ref.messageId);
    const history = letter.kind === 'forward' && letter.previewIds ? previewedHistory(eligible, letter.previewIds) : eligible;
    if (letter.kind === 'forward' && history.at(-1)?.id !== ref.messageId) {
      throw new Error('The selected message is unavailable for forwarding.');
    }
    return { thread, history };
  }

  private async prepare(letter: Letter, text: string) {
    if (!text.trim()) throw new Error('Enter a message.');
    if (letter.kind === 'compose') {
      const subject = letter.subject.trim();
      if (!subject) throw new Error('Enter a subject.');
      return { destination: letter.destination, threadId: randomUUID(), subject, text };
    }
    const { thread, history } = await this.readQuote(letter);
    const { subject } = thread;
    const threadId = letter.kind === 'reply' ? thread.id : randomUUID();
    const prompt = history.length ? `${text}\n\n${formatInboxQuote(threadId, subject, history)}`
      : formatInboxLetter(text, threadId, subject);
    if (letter.kind === 'reply') {
      return {
        destination: { kind: 'existing' as const, sessionId: thread.sessionId },
        threadId, subject, text: prompt, previous: thread, replyTo: letter.ref.messageId,
      };
    }
    return {
      destination: letter.destination, threadId, subject, text: prompt,
      source: { ...letter.ref, history },
    };
  }

  private send(letter: Letter, text: string, task?: ScheduledTask) {
    return this.#changes.run(async () => {
      const prepared = await this.prepare(letter, text);
      const { threadId, subject, previous, source, replyTo } = prepared;
      const id = task?.id ?? randomUUID();
      const seriesId = task?.taskId ?? task?.manualRunOf;
      const delivery = await this.deliver({
        destination: prepared.destination, text: prepared.text, messageId: id, restore: !task?.taskId,
        sender: {
          kind: 'user', inboxThreadId: threadId,
          mail: letter.kind === 'compose' ? { kind: 'letter', subject, seriesId } : { kind: 'quote' },
        },
      });
      const message: InboxMessage = {
        id, at: Date.now(), author: { kind: 'user' }, text,
        ...(task && { scheduleId: seriesId ?? task.id }),
        ...(replyTo && { replyTo }),
      };
      const updated: InboxThread = previous ? { ...previous, messages: [...previous.messages, message] } : {
        id: threadId, sessionId: delivery.sessionId, subject, ...(source && { source }),
        messages: [message], unread: false, archived: false,
      };
      // Admission is irrevocable. If saving the history fails, the UI must not offer to send again.
      const historySaved = await this.save(updated).then(() => true, () => false);
      return { ...delivery, threadId, messageId: id, historySaved };
    });
  }
}
