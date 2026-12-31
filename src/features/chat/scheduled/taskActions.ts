import { Notice, setIcon } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { ScheduledMessageGoneError } from '@/features/chat/session-messaging/ScheduledMessages';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';
import { t } from '@/i18n/i18n';
import { equalPlainData } from '@/utils/plainData';

// A manual letter, including an extra copy of a series, can restore its chat. A task prompt cannot.
export function canSendNow(host: ChatFeatureHost, task: ListedTask): boolean {
  return !!task.mail || !('recipientId' in task) || !host.getConversationSummary(task.recipientId)?.isArchived;
}

/** Run an action only on the version shown in this list or editor. */
export function runTaskAction(host: ChatFeatureHost, task: ListedTask, action: () => void): void {
  try {
    const current = host.scheduledPrompts.list().find(item => item.id === task.id);
    if (!current) throw new ScheduledMessageGoneError();
    if (!equalPlainData(task, current)) {
      new Notice(t('chat.scheduled.changed'));
      return;
    }
    action();
  } catch (error) {
    new Notice(t(error instanceof ScheduledMessageGoneError ? 'chat.scheduled.gone' : 'chat.scheduled.unreadable'));
  }
}

/** What can be done with a saved task as it is. An edited letter offers to save it instead. */
export function taskActions(parent: HTMLElement, host: ChatFeatureHost, task: ListedTask, close: () => void): HTMLElement {
  const actions = parent.createDiv({ cls: 'claudian-mail-actions' });
  const add = (label: string, action: () => void) => {
    const button = actions.createEl('button', { cls: 'claudian-inbox-action', text: label, attr: { type: 'button' } });
    button.addEventListener('click', () => runTaskAction(host, task, () => {
      action();
      close();
    }));
    return button;
  };
  const tasks = host.scheduledPrompts;
  if (task.repeat) {
    add(t(task.at ? 'chat.scheduled.pause' : 'chat.scheduled.resume'), () => tasks.setPaused(task.id, !!task.at));
  }
  const remove = add('', () => tasks.remove(task.id));
  remove.addClass('claudian-mail-icon');
  remove.setAttribute('aria-label', t('common.delete'));
  setIcon(remove, 'trash-2');
  const sendNow = add(t('chat.scheduled.sendNow'), () => tasks.sendNow(task.id));
  sendNow.addClass('claudian-inbox-send');
  sendNow.disabled = !canSendNow(host, task);
  return actions;
}
