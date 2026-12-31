import { TOOL_CLAUDIAN_INBOX } from '@/core/tools/toolNames';

import type { InboxMessage } from './InboxFiles';

const CALLOUT = '> [!quote]- ';
const THREAD = 'Inbox threadId: ';
const SEND = `use ${TOOL_CLAUDIAN_INBOX} with action "send" and this threadId.`;
const LETTER_HINT = '. For an inbox follow-up, ' + SEND;
const QUOTE_HINT = ". If a follow-up merits the user's attention, " + SEND;

export function formatInboxLetter(text: string, threadId: string, subject?: string): string {
  const heading = subject ? subject.replace(/[\r\n]+/g, ' ') + '\n> ' : '';
  return `${text}\n\n${CALLOUT}${heading}${THREAD}${threadId}${LETTER_HINT}`;
}

export function formatInboxQuote(threadId: string, subject: string, messages: readonly InboxMessage[]): string {
  const history = messages.map(({ author, at, text }) => {
    const from = author.kind === 'user' ? 'From user' : 'From agent: ' + author.title.replace(/[\r\n]+/g, ' ');
    // Prefix every body line so even a pasted transcript cannot introduce a new author.
    return `${from} · ${new Date(at).toISOString()}\n> ${text.replace(/\r\n?|\n/g, '\n> ')}`;
  }).join('\n\n');
  const body = `${subject}\n${THREAD}${threadId}${QUOTE_HINT}\n\n${history}`;
  return CALLOUT + body.replace(/\r\n?|\n/g, '\n> ');
}

export interface InboxQuote {
  subject: string;
  messages: { agentTitle?: string; at: Date; text: string }[];
}

/** Recover the snapshot from the delivered prompt, even if the thread has changed or disappeared. */
export function readInboxPrompt(prompt: string): { text: string; subject?: string; quote?: InboxQuote } | null {
  const start = prompt.lastIndexOf('\n\n' + CALLOUT);
  if (start < 0) return null;
  const text = prompt.slice(0, start);
  const lines = prompt.slice(start + 2 + CALLOUT.length).split('\n> ');
  // Leave ordinary callouts and text following a quote alone.
  if (lines.some(line => line.includes('\n'))) return null;
  const last = lines.at(-1)!;
  if (lines.length <= 2 && last.startsWith(THREAD) && last.endsWith(LETTER_HINT)) {
    return { text, subject: lines.length === 2 ? lines[0] : undefined };
  }

  const hint = lines.findIndex(line => line.startsWith(THREAD) && line.endsWith(QUOTE_HINT));
  if (hint < 1 || lines[hint + 1] !== '') return null;
  const subject = lines.slice(0, hint).join(' ');
  const history = lines.slice(hint + 2).join('\n');
  const messages: InboxQuote['messages'] = [];
  const headers = /(?:^|\n\n)([^\n]+) · (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\n/g;
  // Older prompts used bare names and unescaped bodies.
  const framed = history.startsWith('From user · ') || history.startsWith('From agent: ');
  const body = (end?: number) => {
    const value = history.slice(bodyStart, end);
    return framed ? value.replace(/^> /gm, '') : value;
  };
  let bodyStart = 0;
  for (const match of history.matchAll(headers)) {
    const at = new Date(match[2]);
    if (!Number.isFinite(at.getTime())) continue;
    const previous = messages.at(-1);
    if (previous) previous.text = body(match.index);
    else if (match.index !== 0) break;
    const from = match[1];
    const agentTitle = framed
      ? from === 'From user' ? undefined : from.slice('From agent: '.length)
      : from === 'User' ? undefined : from;
    messages.push({ agentTitle, at, text: '' });
    bodyStart = match.index + match[0].length;
  }
  if (!messages.length) return null;
  messages[messages.length - 1].text = body();
  return { text, quote: { subject, messages } };
}
