import type { App } from 'obsidian';

import type { UndeliveredMessageCount } from '@/core/messaging/messageDelivery';
import type { MailboxMessage } from '@/core/messaging/sessionMessageEnvelope';
import { isRecord } from '@/utils/plainData';

const storageKey = (senderId: string) => `claudian:undelivered:${senderId}`;

function readCounts(app: App, senderId: string): UndeliveredMessageCount[] {
  const stored: unknown = app.loadLocalStorage(storageKey(senderId));
  if (!Array.isArray(stored)) return [];
  return stored.flatMap(item => isRecord(item) && typeof item.sessionId === 'string'
    && typeof item.count === 'number' && Number.isSafeInteger(item.count) && item.count > 0
    ? [{ sessionId: item.sessionId, count: item.count }] : []);
}

/** Page teardown is synchronous. Keep only recipient counts in this vault on this device. */
export function recordUndeliveredMessages(app: App, sessionId: string, messages: readonly MailboxMessage[]): void {
  const senders = new Map<string, number>();
  for (const { sender } of messages) {
    if (sender.kind !== 'session') continue;
    const { sessionId: id } = sender.session;
    senders.set(id, (senders.get(id) ?? 0) + 1);
  }
  for (const [sender, count] of senders) {
    try {
      const counts = readCounts(app, sender);
      const previous = counts.find(item => item.sessionId === sessionId);
      if (previous) previous.count += count;
      else counts.push({ sessionId, count });
      app.saveLocalStorage(storageKey(sender), counts);
    } catch { /* Storage failure must not prevent the discard notice or shutdown. */ }
  }
}

/** Report once, on the sender's next successful session tool call. */
export function takeUndeliveredMessages(app: App, senderId: string): UndeliveredMessageCount[] {
  try {
    const counts = readCounts(app, senderId);
    if (counts.length) app.saveLocalStorage(storageKey(senderId), null);
    return counts;
  } catch { return []; }
}
