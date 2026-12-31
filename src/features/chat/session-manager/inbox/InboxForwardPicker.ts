import { TFolder } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import { t } from '@/i18n/i18n';

import { button, contextLabels, showContext } from './inboxControls';

export function renderForwardPicker(
  parent: HTMLElement,
  host: ChatFeatureHost,
  chats: ReadonlyMap<string, ConversationMeta>,
  destination: InboxDestination,
  choose: (next: InboxDestination) => void,
) {
  const current = destination.kind === 'existing' ? chats.get(destination.sessionId) : undefined;
  const label = current?.title ?? t(destination.kind === 'quick_chat' ? 'chat.context.quickChat' : 'chat.inbox.newChat');
  const picker = parent.createEl('details', { cls: 'claudian-inbox-picker' });
  const summary = picker.createEl('summary', { attr: { 'aria-label': t('chat.inbox.recipient') + ' · ' + label } });
  summary.createSpan({ text: label });
  if (current) showContext(summary, host, current);
  const panel = picker.createDiv({ cls: 'claudian-inbox-options' });
  const search = panel.createEl('input', {
    attr: { type: 'search', 'aria-label': t('chat.inbox.search'), placeholder: t('chat.inbox.search') },
  });
  const rows = panel.createDiv();
  const render = () => {
    rows.empty();
    const query = search.value.trim().toLocaleLowerCase();
    if (!query) {
      const projectId = destination.kind !== 'existing' ? destination.projectId : undefined;
      button(rows, t('chat.inbox.newChat'), () => choose({ kind: 'new_chat', projectId }));
      if (host.settings.enableExperimentalChat) {
        button(rows, t('chat.context.quickChat'), () => choose({ kind: 'quick_chat', projectId }));
      }
    }
    for (const chat of chats.values()) {
      const { project, task } = contextLabels(host, chat);
      if (![chat.title, project, task].join(' ').toLocaleLowerCase().includes(query)) continue;
      const state = chat.isArchived ? t('chat.inbox.archived') : '';
      const row = button(rows, [chat.title, project, task, state].filter(Boolean).join(', '),
        () => choose({ kind: 'existing', sessionId: chat.id }));
      row.empty();
      row.createSpan({ text: chat.title });
      showContext(row, host, chat);
      if (state) row.createSpan({ text: state });
    }
  };
  picker.addEventListener('toggle', () => {
    if (picker.open) {
      render();
      search.focus();
    }
  });
  picker.addEventListener('focusout', event => {
    if (event.relatedTarget && !picker.contains(event.relatedTarget as Node)) picker.open = false;
  });
  search.addEventListener('input', render);
  search.addEventListener('keydown', event => {
    if (!event.isComposing && event.key === 'Enter') {
      event.preventDefault();
      rows.querySelector('button')?.click();
    }
  });
  if (destination.kind === 'existing') return;
  const projects = host.projects.list().filter(p => !p.isArchived);
  const options = [{ id: '', name: t('chat.inbox.none') }, ...projects];
  const choices: InboxDestination[] = [];
  const place = parent.createEl('select', { attr: { 'aria-label': t('chat.inbox.place') } });
  for (const project of options) {
    const projectId = project.id || undefined;
    const folders = new Set<string>();
    if (destination.kind === 'new_chat' && host.settings.enableExperimentalChat) {
      for (const chat of chats.values()) {
        const folder = chat.chatMembership?.taskFolderPath;
        if (folder && chat.projectId === projectId && host.app.vault.getAbstractFileByPath(folder) instanceof TFolder) {
          folders.add(folder);
        }
      }
    }
    for (const taskFolderPath of [undefined, ...folders]) {
      const text = taskFolderPath ? [project.name, taskFolderPath].join(' / ') : project.name;
      const option = place.createEl('option', { text, value: String(choices.length) });
      option.selected = destination.projectId === projectId && destination.taskFolderPath === taskFolderPath;
      choices.push({ kind: destination.kind, projectId, taskFolderPath });
    }
  }
  if (choices.length === 1) place.remove();
  else place.addEventListener('change', () => choose(choices[place.selectedIndex]));
}
