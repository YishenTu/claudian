import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { getDeviceMailboxPath } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import type { ProfileSetup } from '@/core/types/Profile';
import { isRecord } from '@/utils/plainData';

interface SavedMessage {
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

/** An accepted message in its recipient's queue that has not been handed to the provider. */
export interface WaitingMessage extends SavedMessage, ToSession {
  /** Queue order: interrupts first, newest first, then ordinary entries in admission order. */
  readonly rank: number;
}

/** A message for later. It joins its recipient's queue when due, by being saved again as waiting under the same id. */
export type TimedMessage = SavedMessage & (ToSession | { readonly newSession: NewSessionRecipient }) & {
  /** ISO 8601 date and time. */
  readonly at: string;
  /** Describes a task to the user and is never sent. Only tasks have one, not a session's own message for later. */
  readonly title?: string;
};

/** A timed message that belongs to the user, who sees it as a task. */
export type ScheduledTask = TimedMessage & { readonly title: string };

export function isScheduledTask(message: TimedMessage): message is ScheduledTask { return message.title !== undefined; }

type StoredMessage = WaitingMessage | TimedMessage;

/**
 * This device's undelivered messages, in one vault file that no other device writes or delivers from.
 * Writes reach the disk before they return: a sender hears "accepted" only for a saved message, and a
 * crash cannot bring back a message that was already handed over.
 */
export class MailboxFile {
  readonly #file: string | null;

  constructor(vaultPath: string | null, deviceKey: InstallationKey) {
    this.#file = vaultPath === null ? null : path.join(vaultPath, getDeviceMailboxPath(deviceKey));
  }

  /** Sessions with messages in their queue. */
  get recipientIds(): string[] { return [...new Set(this.#read().filter(isWaiting).map(message => message.recipientId))]; }

  /** Messages for later, the first due first. */
  get scheduled(): TimedMessage[] {
    return this.#read().filter((message): message is TimedMessage => !isWaiting(message))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  /** A recipient's waiting messages in delivery order; none while the file is unreadable, so its session still opens. */
  load(recipientId: string): WaitingMessage[] {
    let messages: StoredMessage[];
    try { messages = this.#read(); } catch { return []; }
    return messages.filter(isWaiting).filter(message => message.recipientId === recipientId).sort((a, b) => a.rank - b.rank);
  }

  /** Adds a message, or replaces the one saved under its id in its place, so messages for the same time keep their order. */
  save(saved: StoredMessage): void {
    const { id, message } = saved;
    const entry: StoredMessage = isWaiting(saved)
      ? { id, recipientId: saved.recipientId, rank: saved.rank, message } : saved;
    const messages = this.#read();
    const index = messages.findIndex(stored => stored.id === id);
    if (index < 0) messages.push(entry);
    else messages[index] = entry;
    this.#write(messages);
  }

  remove(ids: readonly string[]): void {
    const messages = this.#read();
    const kept = messages.filter(message => !ids.includes(message.id));
    if (kept.length !== messages.length) this.#write(kept);
  }

  #read(): StoredMessage[] {
    if (!this.#file) return [];
    let content: string;
    try {
      content = fs.readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let stored: unknown;
    try { stored = JSON.parse(content); } catch { /* Refused below. */ }
    // Never treated as empty: the next write would erase messages that are still waiting.
    if (!Array.isArray(stored)) throw new Error(`The mailbox file is not a valid JSON list: ${this.#file}`);
    return stored.filter(isStoredMessage);
  }

  #write(messages: readonly StoredMessage[]): void {
    if (!this.#file) throw new Error('The mailbox needs a vault on disk');
    if (!messages.length) {
      fs.rmSync(this.#file, { force: true });
      return;
    }
    const content = `${JSON.stringify(messages, null, 2)}\n`;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = path.join(path.dirname(this.#file), `.claudian-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, content, { flush: true });
      try {
        fs.renameSync(temporary, this.#file);
      } catch {
        // Windows refuses the replacement while a sync client or scanner holds the file; it can still be rewritten.
        fs.writeFileSync(this.#file, content, { flush: true });
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

function isWaiting(message: StoredMessage): message is WaitingMessage { return 'rank' in message; }

function isStoredMessage(value: unknown): value is StoredMessage {
  return isRecord(value) && typeof value.id === 'string'
    && ('rank' in value ? typeof value.rank === 'number' && typeof value.recipientId === 'string'
      : typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at))
        && (value.title === undefined || typeof value.title === 'string')
        && (typeof value.recipientId === 'string' || isNewSession(value.newSession)))
    && isRecord(value.message) && typeof value.message.text === 'string'
    && isSender(value.message.sender);
}

function isNewSession(value: unknown): boolean {
  return isRecord(value) && (typeof value.profileId === 'string'
    || (typeof value.provider === 'string' && typeof value.model === 'string'));
}

function isSender(value: unknown): boolean {
  return isRecord(value) && (value.kind === 'user' || (value.kind === 'session' && isRecord(value.session)
    && typeof value.session.from === 'string' && typeof value.session.sessionId === 'string'));
}
