import { randomUUID } from 'node:crypto';

import type { InboxFiles, InboxMessage, InboxMessageRef, InboxThread } from '@/core/messaging/InboxFiles';
import type { MessageDeliveryStatus } from '@/core/messaging/messageDelivery';
import type { SessionToolInboxArgs, SessionToolInboxResult } from '@/core/session-tools/sessionToolSpecs';
import { TOOL_CLAUDIAN_INBOX } from '@/core/tools/toolNames';
import type { ConversationSummary } from '@/core/types';
import { throwIfAborted } from '@/utils/abort';
import { SerialQueue } from '@/utils/SerialQueue';

import type { SessionOptions } from './sessionOptionResolution';

export type InboxDestination =
  | { readonly kind: 'existing'; readonly sessionId: string }
  | ({ readonly kind: 'new_chat' | 'quick_chat'; readonly taskFolderPath?: string } & Omit<SessionOptions, 'linkedContentPath'>);

interface Delivery {
  readonly sessionId: string;
  readonly status: MessageDeliveryStatus;
}

type Deliver = (destination: InboxDestination, text: string) => Promise<Delivery>;

export type HumanInbox = Pick<ChatInbox, 'list' | 'subscribe' | 'setArchived' | 'markRead' | 'markUnread' | 'reply' | 'forward'>;

// The chat and the provider receive the same ordinary user message. Prefix every line of
// the snapshot so quoted instructions stay inside one collapsed Obsidian callout.
function quote(threadId: string, subject: string, messages: readonly InboxMessage[]): string {
  const history = messages.map(({ author, at, text }) => {
    const from = author.kind === 'user' ? 'User' : author.title;
    return `${from} · ${new Date(at).toISOString()}\n${text}`;
  }).join('\n\n');
  const body = `${subject}\nInbox threadId: ${threadId}. If a follow-up merits the user's attention, use ${TOOL_CLAUDIAN_INBOX} with action "send" and this threadId.\n\n${history}`;
  return '> [!quote]- ' + body.replace(/\r\n?|\n/g, '\n> ');
}

export class ChatInbox {
  readonly #changes = new SerialQueue();
  readonly #listeners = new Set<() => void>();

  constructor(private readonly files: () => InboxFiles, private readonly deliver: Deliver) {}

  settled(): Promise<void> { return this.#changes.settled(); }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async list() {
    await this.#changes.settled();
    return this.files().list();
  }

  private async save(thread: InboxThread): Promise<void> {
    await this.files().save(thread);
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* View failures cannot undo a committed message. */ }
    }
  }

  setArchived(threadId: string, archived: boolean): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.files().read(threadId);
      if (thread.archived !== archived) await this.save({ ...thread, archived });
    });
  }

  markUnread(threadId: string): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.files().read(threadId);
      if (!thread.unread) await this.save({ ...thread, unread: true });
    });
  }

  markRead(threadId: string, messageId: string): Promise<void> {
    return this.#changes.run(async () => {
      const thread = await this.files().read(threadId);
      // Do not mark a newer post read while an older snapshot is being opened.
      if (thread.unread && thread.messages.at(-1)!.id === messageId) await this.save({ ...thread, unread: false });
    });
  }

  private async ownedThread(sessionId: string, threadId: string): Promise<InboxThread> {
    const thread = await this.files().read(threadId).catch(() => null);
    if (!thread || thread.sessionId !== sessionId) throw new Error('Inbox thread unavailable to this session.');
    return thread;
  }

  async forSession(caller: ConversationSummary, args: SessionToolInboxArgs, signal: AbortSignal): Promise<SessionToolInboxResult> {
    if (args.action === 'list') {
      const { threads } = await this.list();
      throwIfAborted(signal, 'Inbox list cancelled');
      return {
        threads: threads.filter(thread => thread.sessionId === caller.id).map(thread => {
          const latest = thread.messages.at(-1)!;
          return {
            threadId: thread.id, subject: thread.subject, messageCount: thread.messages.length,
            lastAuthor: latest.author.kind, lastMessageAt: latest.at,
            preview: latest.text.trim().replace(/\s+/g, ' ').slice(0, 160),
          };
        }),
      };
    }
    if (args.action === 'read') {
      await this.#changes.settled();
      const thread = await this.ownedThread(caller.id, args.threadId);
      throwIfAborted(signal, 'Inbox read cancelled');
      return {
        threadId: thread.id, subject: thread.subject,
        messages: thread.messages.map(({ id, author, at, text, replyTo }) => ({
          messageId: id, author: author.kind, at, text, ...(replyTo && { replyTo }),
        })),
        // The recipient gets only the quote the user sent, without source identifiers.
        ...(thread.source && {
          quotedHistory: thread.source.history.map(({ author, at, text }) => ({
            author: author.kind, at, text, ...(author.kind === 'agent' && { title: author.title }),
          })),
        }),
      };
    }
    return this.#changes.run(async () => {
      const previous = args.threadId === undefined ? undefined : await this.ownedThread(caller.id, args.threadId);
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

  reply(ref: InboxMessageRef, text: string) {
    return this.send(ref, text);
  }

  forward(ref: InboxMessageRef, text: string, destination: InboxDestination) {
    return this.send(ref, text, destination);
  }

  private send(ref: InboxMessageRef, text: string, forward?: InboxDestination) {
    return this.#changes.run(async () => {
      if (!text.trim()) throw new Error('Enter a message.');
      const thread = await this.files().read(ref.threadId);
      const index = thread.messages.findIndex(message => message.id === ref.messageId);
      if (index < 0 || (!forward && thread.messages[index].author.kind !== 'agent')) {
        throw new Error('Select an inbox message from the agent to reply to.');
      }
      const history = [...(thread.source?.history ?? []), ...thread.messages.slice(0, index + 1)];
      const threadId = forward ? randomUUID() : thread.id;
      const destination = forward ?? { kind: 'existing', sessionId: thread.sessionId };
      const delivery = await this.deliver(destination, `${text}\n\n${quote(threadId, thread.subject, history)}`);
      const message: InboxMessage = {
        id: randomUUID(), at: Date.now(), author: { kind: 'user' }, text,
        ...(!forward && { replyTo: ref.messageId }),
      };
      const updated: InboxThread = forward ? {
        id: threadId, sessionId: delivery.sessionId, subject: thread.subject,
        source: { threadId: ref.threadId, messageId: ref.messageId, history },
        messages: [message], unread: false, archived: false,
      } : { ...thread, messages: [...thread.messages, message] };
      // Admission is irrevocable. If saving the history fails, the UI must not offer to send again.
      const historySaved = await this.save(updated).then(() => true, () => false);
      return { ...delivery, threadId, messageId: message.id, historySaved };
    });
  }
}
