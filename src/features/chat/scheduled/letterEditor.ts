import { t } from '@/i18n/i18n';
import type { AccessibleModal } from '@/shared/modals/AccessibleModal';

export const LETTER_PICKER = 'claudian-input-toolbar claudian-inline-menu-layer claudian-letter-picker';

/** The writing surface of a letter: who it goes to, when, and what it says. */
export function createLetterEditor(modal: AccessibleModal, isMail: boolean) {
  const box = modal.contentEl.createEl('fieldset', { cls: 'claudian-inbox-compose claudian-letter' });
  const envelope = box.createDiv({ cls: 'claudian-mail-envelope' });
  const address = envelope.createDiv({ cls: 'claudian-inbox-to claudian-mail-address' });
  // Hidden text, since Obsidian would show an `aria-label` over the field.
  const label = (parent: HTMLElement, text: string, key: string) =>
    parent.createSpan({ cls: 'claudian-hidden', text, attr: { id: `${modal.titleEl.id}-${key}` } }).id;
  const heading = t(isMail ? 'chat.inbox.subject' : 'chat.scheduled.taskTitle');
  const subject = envelope.createEl('input', { cls: 'claudian-mail-subject', attr: {
    type: 'text', 'aria-labelledby': label(envelope, heading, 'subject'), placeholder: heading,
  } });
  subject.required = true;
  const timeRow = envelope.createDiv({ cls: 'claudian-mail-when' });
  if (!isMail) envelope.createDiv({ cls: 'claudian-inbox-note', text: t('chat.scheduled.agentTask') });
  const text = box.createEl('textarea', { attr: {
    'aria-labelledby': label(box, t('chat.inbox.message'), 'message'), placeholder: t('chat.scheduled.placeholder'),
  } });
  const foot = box.createDiv({ cls: 'claudian-inbox-foot' });
  const controls = foot.createDiv({ cls: LETTER_PICKER });
  return { box, envelope, address, subject, timeRow, text, foot, controls };
}
