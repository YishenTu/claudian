import { setIcon } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { formatPastDay, formatTime } from '@/features/chat/scheduled/scheduleDates';
import { t } from '@/i18n/i18n';

/** Only an icon needs a label: Obsidian shows it on hover, which would repeat visible text. */
export function button(parent: HTMLElement, label: string, action: () => void, icon?: string) {
  const control = parent.createEl('button', { cls: 'claudian-inbox-action', attr: { type: 'button' } });
  if (icon) {
    control.addClass('claudian-mail-icon');
    control.setAttribute('aria-label', label);
    setIcon(control, icon);
  } else control.setText(label);
  control.addEventListener('click', action);
  return control;
}

/** A button that names itself in text beside its icon. */
export function iconButton(parent: HTMLElement, icon: string, label: string, action: () => void) {
  const control = button(parent, '', action);
  setIcon(control.createSpan({ cls: 'claudian-mail-tab-icon', attr: { 'aria-hidden': 'true' } }), icon);
  control.createSpan({ cls: 'claudian-mail-tab-name', text: label });
  return control;
}

/** "Yesterday · 08:52". */
export function sentAt(at: number) {
  const date = new Date(at);
  return formatPastDay(date) + ' · ' + formatTime(date);
}

export function contextLabels(host: ChatFeatureHost, chat: Pick<ConversationMeta, 'projectId' | 'chatMembership'>) {
  return { project: host.projects.get(chat.projectId)?.name, task: chat.chatMembership?.taskFolderPath };
}

export function showContext(parent: HTMLElement, host: ChatFeatureHost, chat: Pick<ConversationMeta, 'projectId' | 'chatMembership'>) {
  const { project, task } = contextLabels(host, chat);
  for (const [icon, label] of [['folder', project], ['list-checks', task]] as const) {
    if (!label) continue;
    const el = parent.createSpan({ cls: 'claudian-inbox-context' });
    setIcon(el.createSpan({ attr: { 'aria-hidden': 'true' } }), icon);
    el.createSpan({ text: label });
  }
}

/** The caller supplies only eligible chats. Mail can restore archived chats, scheduled prompts cannot. */
export function renderRecipientRows(
  rows: HTMLElement, host: ChatFeatureHost, chats: Iterable<ConversationMeta>, query: string, choose: (id: string) => void,
) {
  for (const chat of chats) {
    const { project, task } = contextLabels(host, chat);
    if (![chat.title, project, task].join(' ').toLocaleLowerCase().includes(query)) continue;
    const row = button(rows, '', () => choose(chat.id));
    row.dataset.conversationId = chat.id;
    row.createSpan({ text: chat.title });
    showContext(row, host, chat);
    if (chat.isArchived) row.createSpan({ text: t('chat.inbox.archived') });
  }
}
