import type { ChatMessage } from '@/core/types';

/**
 * A full-session fork copies the whole native session, so it may start only from a finished reply. A stopped reply
 * holds the native stop, and nothing marks where its output ends.
 */
export function isFullSessionForkReply(message: ChatMessage | undefined): message is ChatMessage {
  return message?.role === 'assistant' && !message.isInterrupt;
}

/**
 * The reply a full-session fork copies the session through: the transcript's last message, when it is a finished reply
 * and no requested or automatic turn still writes after it (`settledEnd` covers both).
 */
export function findFullSessionForkPoint(messages: readonly ChatMessage[], settledEnd: number | null): string | null {
  const latest = messages.at(-1);
  return settledEnd === messages.length && isFullSessionForkReply(latest) ? latest.id : null;
}
