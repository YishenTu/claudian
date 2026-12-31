import { setIcon } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getLocale } from '@/i18n/i18n';

export function button(parent: HTMLElement, label: string, action: () => void, icon?: string) {
  const control = parent.createEl('button', {
    cls: 'claudian-inbox-action', attr: { type: 'button', 'aria-label': label },
  });
  if (icon) setIcon(control, icon);
  else control.setText(label);
  control.addEventListener('click', action);
  return control;
}

export function timeLabel(at: number, date = false) {
  return new Date(at).toLocaleString(getLocale(), date
    ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
}

export function contextLabels(host: ChatFeatureHost, chat: ConversationMeta) {
  return { project: host.projects.get(chat.projectId)?.name, task: chat.chatMembership?.taskFolderPath };
}

export function showContext(parent: HTMLElement, host: ChatFeatureHost, chat: ConversationMeta) {
  const { project, task } = contextLabels(host, chat);
  for (const [icon, label] of [['folder', project], ['list-checks', task]] as const) {
    if (!label) continue;
    const el = parent.createSpan({ cls: 'claudian-inbox-context' });
    setIcon(el.createSpan(), icon);
    el.createSpan({ text: label });
  }
}
