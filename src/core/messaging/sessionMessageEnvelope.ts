import { formatInboxLetter } from '@/core/messaging/inboxPrompt';
import { escapePromptXMLAttribute, formatPromptXMLCdata } from '@/core/prompt/promptXML';
import { TOOL_CLAUDIAN_SEND_MESSAGE } from '@/core/tools/toolNames';
import type { ChatMessage, SessionMessageSender } from '@/core/types/chat';

/** A message delivered from another Claudian session, as carried in the recipient's native prompt. */
export interface SessionMessage extends SessionMessageSender {
  readonly text: string;
}

export interface InboxSender {
  readonly kind: 'user';
  readonly inboxThreadId: string;
  /** Older queued letters carry only the thread id. Quotes already include the subject and routing hint. */
  readonly mail?: { readonly kind: 'letter'; readonly subject: string; readonly seriesId?: string } | { readonly kind: 'quote' };
}

/** Who a message is from: another session, which the recipient can message back, or the user. */
export type MessageSender =
  | { readonly kind: 'user'; readonly inboxThreadId?: never }
  | InboxSender
  | { readonly kind: 'session'; readonly session: SessionMessageSender };

/** One-way mail for a session. Its delivery is a prompt; the recipient's reply is never routed back. */
export interface MailboxMessage {
  readonly sender: MessageSender;
  readonly text: string;
}

const REPLY_HINT = `Replying is optional. If a response is needed, call ${TOOL_CLAUDIAN_SEND_MESSAGE} with this session_id.`;

/**
 * The body is CDATA-wrapped, so a body containing `]]>` cannot end it early; every
 * `]]>` inside the escaped body is followed by `<![CDATA[`, never by the closing tag.
 */
const ENVELOPE_PATTERN = /^\s*<session_message from="([^"]*)" session_id="([^"]*)">\r?\n<!\[CDATA\[([\s\S]*?)\]\]>\r?\n<\/session_message>/;
/** Prompt context appended after the envelope uses the shared `\n\n<tag` or `\n[label` separators. */
const TRAILING_CONTEXT_PATTERN = /^(?:\s*$|\r?\n\r?\n<|\r?\n\[)/;
const SPLIT_CDATA_END = /\]\]\]\]><!\[CDATA\[>/g;
const XML_ATTRIBUTE_ENTITY = /&(amp|quot|lt|gt|#9|#10|#13);/g;
const XML_ATTRIBUTE_ENTITIES: Record<string, string> = {
  amp: '&', quot: '"', lt: '<', gt: '>', '#9': '\t', '#10': '\n', '#13': '\r',
};

/** The native prompt for a message: the user's own words as they are, a session's in an envelope. */
export function formatMessagePrompt({ sender, text }: MailboxMessage, recipientId: string | null): string {
  if (sender.kind === 'user') {
    if (!sender.inboxThreadId || sender.mail?.kind === 'quote') return text;
    return formatInboxLetter(text, sender.inboxThreadId, sender.mail?.subject);
  }
  const message = { ...sender.session, text };
  // A session's own message, sent for later, needs no answer.
  return message.sessionId === recipientId ? encodeEnvelope(message) : encodeSessionMessage(message);
}

export function encodeSessionMessage(message: SessionMessage): string {
  return `${encodeEnvelope(message)}\n${REPLY_HINT}`;
}

function encodeEnvelope(message: SessionMessage): string {
  const from = escapePromptXMLAttribute(message.from);
  const sessionId = escapePromptXMLAttribute(message.sessionId);
  return `<session_message from="${from}" session_id="${sessionId}">\n${formatPromptXMLCdata(message.text)}\n</session_message>`;
}

/** Decodes a prompt that starts with a session message envelope, ignoring appended prompt context. */
export function decodeSessionMessage(prompt: string): SessionMessage | null {
  if (!prompt) return null;
  const match = ENVELOPE_PATTERN.exec(prompt);
  if (!match) return null;

  let rest = prompt.slice(match[0].length);
  const hint = /^\r?\n/.exec(rest);
  if (hint && rest.startsWith(REPLY_HINT, hint[0].length)) {
    rest = rest.slice(hint[0].length + REPLY_HINT.length);
  }
  if (!TRAILING_CONTEXT_PATTERN.test(rest)) return null;

  return {
    from: unescapeXMLAttribute(match[1]),
    sessionId: unescapeXMLAttribute(match[2]),
    text: match[3].replace(SPLIT_CDATA_END, ']]>'),
  };
}

/** The sender of a received prompt, to spread into its transcript message; empty for the user's own prompts. */
export function sessionMessageSender(prompt: string): Pick<ChatMessage, 'sessionMessage'> {
  const message = decodeSessionMessage(prompt);
  return message ? { sessionMessage: { from: message.from, sessionId: message.sessionId } } : {};
}

function unescapeXMLAttribute(value: string): string {
  return value.replace(XML_ATTRIBUTE_ENTITY, (_, entity: string) => XML_ATTRIBUTE_ENTITIES[entity]);
}
