import { setIcon } from 'obsidian';

import type { InboxQuote } from '@/core/messaging/inboxPrompt';
import { getLocale, t } from '@/i18n/i18n';

export function renderMailQuote(parent: HTMLElement, quote: InboxQuote, render: (el: HTMLElement, text: string) => void) {
  const details = parent.createEl('details', { cls: 'claudian-mail-quote' });
  const summary = details.createEl('summary');
  setIcon(summary.createSpan({ attr: { 'aria-hidden': 'true' } }), 'mail');
  summary.createSpan({ cls: 'claudian-mail-quote-subject', text: quote.subject });
  setIcon(summary.createSpan({ attr: { 'aria-hidden': 'true' } }), 'chevron-right');

  // Render links and embeds only on first expansion, even in a long history.
  details.addEventListener('toggle', () => {
    const date = new Intl.DateTimeFormat(getLocale(), {
      month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    for (const { agentTitle, at, text } of quote.messages) {
      const entry = details.createDiv({ cls: 'claudian-mail-quote-entry' });
      const header = entry.createDiv({ cls: 'claudian-mail-quote-header' });
      header.createSpan({ text: agentTitle ?? t('chat.inbox.you') });
      header.createEl('time', {
        text: date.format(at),
        attr: { datetime: at.toISOString() },
      });
      render(entry.createDiv({ cls: 'claudian-text-block' }), text);
    }
  }, { once: true });
}
