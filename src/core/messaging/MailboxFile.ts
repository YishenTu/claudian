import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { getDeviceMailboxPath } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import { isRecord } from '@/utils/plainData';

/** An accepted message that has not been handed to its recipient's provider. */
export interface WaitingMessage {
  readonly id: string;
  /** Recipient conversation id. */
  readonly recipientId: string;
  /** Queue order: interrupts first, newest first, then ordinary entries in admission order. */
  readonly rank: number;
  readonly message: MailboxMessage;
}

/**
 * This device's waiting messages, in one vault file that no other device writes or delivers from.
 * Writes reach the disk before they return: a sender hears "accepted" only for a saved message, and a
 * crash cannot bring back a message that was already handed over.
 */
export class MailboxFile {
  readonly #file: string | null;

  constructor(vaultPath: string | null, deviceKey: InstallationKey) {
    this.#file = vaultPath === null ? null : path.join(vaultPath, getDeviceMailboxPath(deviceKey));
  }

  get recipientIds(): string[] { return [...new Set(this.#read().map(message => message.recipientId))]; }

  /** A recipient's waiting messages in delivery order; none while the file is unreadable, so its session still opens. */
  load(recipientId: string): WaitingMessage[] {
    let messages: WaitingMessage[];
    try { messages = this.#read(); } catch { return []; }
    return messages.filter(message => message.recipientId === recipientId).sort((a, b) => a.rank - b.rank);
  }

  save({ id, recipientId, rank, message }: WaitingMessage): void {
    this.#write([...this.#read().filter(stored => stored.id !== id), { id, recipientId, rank, message }]);
  }

  remove(ids: readonly string[]): void {
    const messages = this.#read();
    const kept = messages.filter(message => !ids.includes(message.id));
    if (kept.length !== messages.length) this.#write(kept);
  }

  #read(): WaitingMessage[] {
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
    return stored.filter(isWaitingMessage);
  }

  #write(messages: readonly WaitingMessage[]): void {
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

function isWaitingMessage(value: unknown): value is WaitingMessage {
  return isRecord(value) && typeof value.id === 'string' && typeof value.recipientId === 'string'
    && typeof value.rank === 'number' && isRecord(value.message) && typeof value.message.text === 'string'
    && isSender(value.message.sender);
}

function isSender(value: unknown): boolean {
  return isRecord(value) && (value.kind === 'user' || (value.kind === 'session' && isRecord(value.session)
    && typeof value.session.from === 'string' && typeof value.session.sessionId === 'string'));
}
