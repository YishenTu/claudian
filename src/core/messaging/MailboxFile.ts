import { getDeviceMailboxPath } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import { DeviceListFile } from '@/core/messaging/DeviceListFile';
import type { InboxMessageRef } from '@/core/messaging/InboxFiles';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import type { ProfileSetup } from '@/core/types/Profile';
import { isRecord } from '@/utils/plainData';

export interface SavedMessage {
  readonly id: string;
  readonly message: MailboxMessage;
}

interface ToSession {
  /** Recipient conversation id. */
  readonly recipientId: string;
}

/** What a later session starts with, chosen when scheduling, so later changes to defaults do not affect it. */
export type NewSessionSetup =
  // The provider pins any overridden model or permission to its original provider.
  | { readonly profileId: string; readonly provider?: string; readonly model?: string;
      readonly reasoning?: string; readonly permissionMode?: string }
  | {
    readonly provider: string;
    readonly model: string;
    readonly reasoning?: string;
    /** Absent when the provider has no permission modes. */
    readonly permissionMode?: string;
  };

export function newSessionSetup({ providerId, model, reasoning, permissionMode }: ProfileSetup): NewSessionSetup {
  return { provider: providerId, model, ...(reasoning ? { reasoning } : {}), ...(permissionMode ? { permissionMode } : {}) };
}

/** The session a timed message starts. */
export type NewSessionRecipient = NewSessionSetup & { readonly projectId?: string } & (
  | { readonly chat?: 'quick_chat'; readonly taskFolderPath?: never }
  | { readonly chat: 'new_chat'; readonly taskFolderPath?: string }
);

/** A quoted letter points to an immutable prefix of a thread. Only a fresh letter can repeat. */
export type ScheduledMail =
  | { readonly kind: 'compose' }
  | { readonly kind: 'reply' | 'forward'; readonly ref: InboxMessageRef };

/** Who a message for later goes to. */
export type LaterRecipient = ToSession | { readonly newSession: NewSessionRecipient };

/** An accepted message in its recipient's queue that has not been handed to the provider. */
export interface WaitingMessage extends SavedMessage, ToSession {
  /** Queue order: interrupts first, newest first, then ordinary entries in admission order. */
  readonly rank: number;
}

/** A message for later. It joins its recipient's queue when due, by being saved again as waiting under the same id. */
export type TimedMessage = SavedMessage & LaterRecipient & {
  /** ISO 8601 date and time. */
  readonly at: string;
} & (SessionsOwn | TaskPrompt);

/** What a session sends itself or another for later. */
interface SessionsOwn { readonly mail?: never; readonly title?: undefined; readonly taskId?: undefined }

/** A prompt of the user's. */
interface TaskPrompt {
  readonly mail?: ScheduledMail;
  /** An extra send from a repeating letter. It does not consume the plan’s next run. */
  readonly manualRunOf?: string;
  /** The letter subject, or a display-only title for an ordinary prompt. */
  readonly title: string;
  /** The repeating task this is the next run of. */
  readonly taskId?: string;
}

/** A timed message that belongs to the user, who sees it as a task. */
export type ScheduledTask = Extract<TimedMessage, TaskPrompt>;

export function isScheduledTask(message: TimedMessage): message is ScheduledTask { return message.title !== undefined; }

// A discard replaces the queued body until the thread records the failure, including across a restart.
type DiscardedMail = { readonly id: string; readonly discardedThreadId: string };
type StoredMessage = WaitingMessage | TimedMessage | DiscardedMail;

/**
 * This device's undelivered messages, in one vault file that no other device writes or delivers from.
 * Writes reach the disk before they return: a sender hears "accepted" only for a saved message, and a
 * crash cannot bring back a message that was already handed over.
 */
export class MailboxFile {
  readonly #list: DeviceListFile<StoredMessage>;

  constructor(vaultPath: string | null, deviceKey: InstallationKey) {
    this.#list = new DeviceListFile(vaultPath, getDeviceMailboxPath(deviceKey), isStoredMessage);
  }

  /** Sessions with messages in their queue. */
  get recipientIds(): string[] { return [...new Set(this.#list.read().filter(isWaiting).map(message => message.recipientId))]; }

  /** Messages for later, the first due first. */
  get scheduled(): TimedMessage[] {
    return this.#list.read().filter((message): message is TimedMessage => 'at' in message)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  /** Agent inbox reads must not treat an unreadable queue as successful delivery. */
  get undeliveredIds(): ReadonlySet<string> {
    return new Set(this.#list.read().map(entry => entry.id));
  }

  get discardedMail(): InboxMessageRef[] {
    return this.#list.read().flatMap(entry => 'discardedThreadId' in entry
      ? [{ threadId: entry.discardedThreadId, messageId: entry.id }] : []);
  }

  discard(entries: readonly SavedMessage[]): void {
    const remove: string[] = [];
    for (const { id, message: { sender } } of entries) {
      if (sender.kind === 'user' && sender.inboxThreadId) this.#list.save({ id, discardedThreadId: sender.inboxThreadId });
      else remove.push(id);
    }
    if (remove.length) this.remove(remove);
  }

  /** A recipient's waiting messages in delivery order; none while the file is unreadable, so its session still opens. */
  load(recipientId: string): WaitingMessage[] {
    let messages: StoredMessage[];
    try { messages = this.#list.read(); } catch { return []; }
    return messages.filter(isWaiting).filter(message => message.recipientId === recipientId).sort((a, b) => a.rank - b.rank);
  }

  /** Adds a message, or replaces the one saved under its id in its place, so messages for the same time keep their order. */
  save(saved: WaitingMessage | TimedMessage): void {
    this.#list.save(isWaiting(saved)
      ? { id: saved.id, recipientId: saved.recipientId, rank: saved.rank, message: saved.message } : saved);
  }

  remove(ids: readonly string[]): void {
    this.#list.remove(ids);
  }
}

function isWaiting(message: StoredMessage): message is WaitingMessage { return 'rank' in message; }

function isStoredMessage(value: unknown): value is StoredMessage {
  if (!isRecord(value) || typeof value.id !== 'string') return false;
  if ('discardedThreadId' in value) return typeof value.discardedThreadId === 'string' && !('at' in value) && !('rank' in value);
  return ('rank' in value ? typeof value.rank === 'number' && typeof value.recipientId === 'string'
      : typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at))
        && (typeof value.title === 'string'
          ? (value.taskId === undefined || typeof value.taskId === 'string') && isValidMail(value)
          : value.title === undefined && value.taskId === undefined && value.mail === undefined)
        && hasLaterRecipient(value))
    && isMailboxMessage(value.message);
}

function isValidMail({ mail, message, taskId, recipientId, manualRunOf }: Record<string, unknown>): boolean {
  if (mail === undefined) return true;
  if (!isRecord(mail) || !isRecord(message) || !isRecord(message.sender) || message.sender.kind !== 'user') return false;
  if (mail.kind === 'compose') return manualRunOf === undefined || typeof manualRunOf === 'string';
  return taskId === undefined && (mail.kind === 'forward' || (mail.kind === 'reply' && typeof recipientId === 'string'))
    && isRecord(mail.ref) && typeof mail.ref.threadId === 'string' && typeof mail.ref.messageId === 'string';
}

export function hasLaterRecipient(value: Record<string, unknown>): boolean {
  return typeof value.recipientId === 'string' || isNewSession(value.newSession);
}

export function isMailboxMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.text === 'string' && isSender(value.sender);
}

function isNewSession(value: unknown): boolean {
  return isRecord(value) && (value.chat === undefined || value.chat === 'quick_chat' || value.chat === 'new_chat')
    && (value.taskFolderPath === undefined || (value.chat === 'new_chat' && typeof value.taskFolderPath === 'string'))
    && ['provider', 'model', 'reasoning', 'permissionMode'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.profileId !== undefined ? typeof value.profileId === 'string' && !!value.profileId
      : typeof value.provider === 'string' && typeof value.model === 'string');
}

function isSender(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === 'session') return isRecord(value.session)
    && typeof value.session.from === 'string' && typeof value.session.sessionId === 'string';
  if (value.kind !== 'user') return false;
  if (value.inboxThreadId === undefined) return value.mail === undefined;
  const { mail } = value;
  return typeof value.inboxThreadId === 'string' && (mail === undefined || (isRecord(mail)
    && (mail.kind === 'quote' || (mail.kind === 'letter' && typeof mail.subject === 'string'
      && (mail.seriesId === undefined || typeof mail.seriesId === 'string')))));
}
