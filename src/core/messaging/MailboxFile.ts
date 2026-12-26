import { getDeviceMailboxPath } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import { DeviceListFile } from '@/core/messaging/DeviceListFile';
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
  | { readonly profileId: string }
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
export type NewSessionRecipient = NewSessionSetup & { readonly projectId?: string };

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
interface SessionsOwn { readonly title?: undefined; readonly taskId?: undefined }

/** A prompt of the user's. */
interface TaskPrompt {
  /** Describes the task to the user and is never sent. */
  readonly title: string;
  /** The repeating task this is the next run of. */
  readonly taskId?: string;
}

/** A timed message that belongs to the user, who sees it as a task. */
export type ScheduledTask = Extract<TimedMessage, TaskPrompt>;

export function isScheduledTask(message: TimedMessage): message is ScheduledTask { return message.title !== undefined; }

type StoredMessage = WaitingMessage | TimedMessage;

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
    return this.#list.read().filter((message): message is TimedMessage => !isWaiting(message))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  /** A recipient's waiting messages in delivery order; none while the file is unreadable, so its session still opens. */
  load(recipientId: string): WaitingMessage[] {
    let messages: StoredMessage[];
    try { messages = this.#list.read(); } catch { return []; }
    return messages.filter(isWaiting).filter(message => message.recipientId === recipientId).sort((a, b) => a.rank - b.rank);
  }

  /** Adds a message, or replaces the one saved under its id in its place, so messages for the same time keep their order. */
  save(saved: StoredMessage): void {
    this.#list.save(isWaiting(saved)
      ? { id: saved.id, recipientId: saved.recipientId, rank: saved.rank, message: saved.message } : saved);
  }

  remove(ids: readonly string[]): void {
    this.#list.remove(ids);
  }
}

function isWaiting(message: StoredMessage): message is WaitingMessage { return 'rank' in message; }

function isStoredMessage(value: unknown): value is StoredMessage {
  return isRecord(value) && typeof value.id === 'string'
    && ('rank' in value ? typeof value.rank === 'number' && typeof value.recipientId === 'string'
      : typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at))
        && (typeof value.title === 'string' ? value.taskId === undefined || typeof value.taskId === 'string'
          : value.title === undefined && value.taskId === undefined)
        && hasLaterRecipient(value))
    && isMailboxMessage(value.message);
}

export function hasLaterRecipient(value: Record<string, unknown>): boolean {
  return typeof value.recipientId === 'string' || isNewSession(value.newSession);
}

export function isMailboxMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.text === 'string' && isSender(value.sender);
}

function isNewSession(value: unknown): boolean {
  return isRecord(value) && (typeof value.profileId === 'string'
    || (typeof value.provider === 'string' && typeof value.model === 'string'));
}

function isSender(value: unknown): boolean {
  return isRecord(value) && (value.kind === 'user' || (value.kind === 'session' && isRecord(value.session)
    && typeof value.session.from === 'string' && typeof value.session.sessionId === 'string'));
}
