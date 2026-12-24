import type { MailboxMessage, SessionMessage } from '@/core/messaging/sessionMessageEnvelope';

/** Mail from another session. */
export function sessionMail({ text, ...session }: SessionMessage): MailboxMessage {
  return { sender: { kind: 'session', session }, text };
}
