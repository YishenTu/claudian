import { CLAUDIAN_STORAGE_PATH, isValidSessionMetadataId } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import { isNotFound, type VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { mapWithConcurrency } from '@/utils/concurrency';
import { isRecord } from '@/utils/plainData';

export interface InboxMessageRef {
  readonly threadId: string;
  readonly messageId: string;
}

export interface InboxMessage {
  readonly id: string;
  readonly at: number;
  readonly author: { readonly kind: 'user' } | { readonly kind: 'agent'; readonly sessionId: string; readonly title: string };
  readonly text: string;
  /** Only a definite discard before handoff is durable. Waiting belongs to the mailbox. */
  readonly failed?: true;
  readonly replyTo?: string;
  readonly scheduleId?: string;
}

export interface InboxThread {
  readonly id: string;
  /** The only session that can post follow-ups. Independent of the forwarded authors. */
  readonly sessionId: string;
  readonly subject: string;
  readonly messages: readonly InboxMessage[];
  /** A flat snapshot, independent of both the original thread and the sender's lifetime. */
  readonly source?: InboxMessageRef & { readonly history: readonly InboxMessage[] };
  /** Reading and archiving are independent user actions. */
  readonly unread: boolean;
  readonly archived: boolean;
}

export function lastInboxMessage(thread: InboxThread, author: InboxMessage['author']['kind']): InboxMessage | undefined {
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    if (thread.messages[i].author.kind === author) return thread.messages[i];
  }
}

/** Preview and delivery use the same immutable prefix, including any earlier forward. */
export function inboxHistoryThrough(thread: InboxThread, messageId: string, undelivered: ReadonlySet<string>) {
  const index = thread.messages.findIndex(message => message.id === messageId);
  if (index < 0) throw new Error('The selected message is unavailable.');
  return [...(thread.source?.history ?? []), ...thread.messages.slice(0, index + 1)]
    .filter(message => !message.failed && !undelivered.has(message.id));
}

// Handoff can add eligible messages without moving the endpoint. Never extend an
// immediate forward when the reader refreshes or delivery rechecks eligibility.
export function previewedHistory(history: InboxMessage[], ids: readonly string[]): InboxMessage[] {
  const selected = new Set(ids);
  const preview = history.filter(message => selected.has(message.id));
  if (preview.length !== ids.length) throw new Error('The previewed messages are unavailable.');
  return preview;
}

function isMessage(value: unknown): value is InboxMessage {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string'
    || (value.failed !== undefined && value.failed !== true)
    || (value.scheduleId !== undefined && typeof value.scheduleId !== 'string')
    || typeof value.at !== 'number' || !Number.isFinite(new Date(value.at).getTime()) || (value.replyTo !== undefined && typeof value.replyTo !== 'string')) return false;
  const author = value.author;
  return isRecord(author) && (author.kind === 'user' || (author.kind === 'agent'
    && typeof author.sessionId === 'string' && typeof author.title === 'string'));
}

function isThread(value: unknown, id: string): value is InboxThread {
  if (!isRecord(value) || value.id !== id || typeof value.subject !== 'string'
    || typeof value.sessionId !== 'string' || !isValidSessionMetadataId(value.sessionId)
    || typeof value.archived !== 'boolean' || typeof value.unread !== 'boolean'
    || !Array.isArray(value.messages) || !value.messages.length || !value.messages.every(isMessage)) return false;
  const { source } = value;
  return source === undefined || (isRecord(source) && typeof source.threadId === 'string'
    && typeof source.messageId === 'string' && Array.isArray(source.history) && source.history.every(isMessage));
}

export interface InboxSnapshot {
  readonly threads: readonly InboxThread[];
  readonly unreadCount: number;
  readonly unavailableCount: number;
}

export function inboxSnapshot(threads: InboxThread[], unavailableCount: number): InboxSnapshot {
  threads.sort((a, b) => b.messages.at(-1)!.at - a.messages.at(-1)!.at);
  return { threads, unreadCount: threads.filter(thread => !thread.archived && thread.unread).length, unavailableCount };
}

const THREAD_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export class InboxFiles {
  private readonly directory: string;

  constructor(private readonly adapter: VaultFileAdapter, installationKey: InstallationKey) {
    this.directory = `${CLAUDIAN_STORAGE_PATH}/inbox/${installationKey}`;
  }

  private path(id: string): string {
    if (!THREAD_ID.test(id)) throw new Error('Invalid inbox thread ID.');
    return `${this.directory}/${id}.json`;
  }

  async readIfPresent(id: string): Promise<InboxThread | undefined> {
    try {
      return await this.read(id);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async read(id: string): Promise<InboxThread> {
    const thread: unknown = JSON.parse(await this.adapter.read(this.path(id)));
    if (!isThread(thread, id)) throw new Error('Invalid inbox thread.');
    return thread;
  }

  save(thread: InboxThread): Promise<void> {
    return this.adapter.write(this.path(thread.id), JSON.stringify(thread, null, 2) + '\n');
  }

  async list(): Promise<InboxSnapshot> {
    const files = await this.adapter.listFiles(this.directory);
    const ids = files.filter(file => file.endsWith('.json'))
      .map(file => file.slice(this.directory.length + 1, -5))
      .filter(id => THREAD_ID.test(id));
    // A damaged thread should neither hide the rest of the inbox nor be overwritten.
    const records = await mapWithConcurrency(ids, id => this.read(id).catch(() => null), 8);
    const threads = records.filter((thread): thread is InboxThread => thread !== null);
    return inboxSnapshot(threads, records.length - threads.length);
  }
}
