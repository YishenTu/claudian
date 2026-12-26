import { Notice } from 'obsidian';

import type { ScheduledTask } from '@/core/messaging/MailboxFile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { drawTaskStamp } from '@/features/chat/scheduled/postageStamp';
import { formatDayHeading, formatTime, localDay } from '@/features/chat/scheduled/scheduleDates';
import { ScheduledPromptModal } from '@/features/chat/scheduled/ScheduledPromptModal';
import { createSessionHeaderAction } from '@/features/chat/session-manager/sessionControls';
import { SessionRecipientPicker } from '@/features/chat/session-manager/SessionRecipientPicker';
import { ScheduledMessageGoneError } from '@/features/chat/session-messaging/ScheduledMessages';
import { t } from '@/i18n/i18n';

let nextLabelId = 0;

export interface ScheduledListOptions {
  readonly host: ChatFeatureHost;
  readonly signal: AbortSignal;
}

/** The control holding focus, by a key that survives a re-render, and its row's position. */
interface HeldFocus {
  readonly key: string;
  readonly row: number;
}

/**
 * Lists the prompts waiting for their time, by day. Every view renders anew when they change. The list keeps its
 * scroll position, and focus inside it stays on the same control or moves to the row that took its place.
 */
export function renderScheduledList(container: HTMLElement, options: ScheduledListOptions): void {
  const held = findHeldFocus(container);
  const scrollTop = container.querySelector('.claudian-scheduled-body')?.scrollTop ?? 0;
  container.empty();
  const { host, signal } = options;
  const section = container.createDiv({ cls: 'claudian-scheduled-list', attr: { role: 'region' } });
  const header = section.createDiv({ cls: 'claudian-history-header claudian-session-section-header claudian-scheduled-header' });
  const label = header.createSpan({
    cls: 'claudian-history-section-label', text: t('chat.scheduled.title'), attr: { id: `claudian-scheduled-label-${nextLabelId++}` },
  });
  section.setAttribute('aria-labelledby', label.id);
  const actions = header.createDiv({ cls: 'claudian-session-header-actions' });
  createSessionHeaderAction(actions, 'plus', t('chat.scheduled.add'), () => openLetter(host)).dataset.focusKey = 'add';
  const body = section.createDiv({ cls: 'claudian-scheduled-body' });

  let tasks: ScheduledTask[];
  try {
    tasks = host.scheduledPrompts.list();
  } catch {
    body.createDiv({ cls: 'claudian-scheduled-empty', text: t('chat.scheduled.unreadable') });
    return;
  }
  if (tasks.length) renderDays(body, tasks, host, signal);
  else {
    const empty = body.createDiv({ cls: 'claudian-scheduled-empty', text: t('chat.scheduled.empty') });
    empty.createDiv({ cls: 'claudian-scheduled-empty-hint', text: t('chat.scheduled.emptyHint') });
  }
  body.scrollTop = scrollTop;
  if (held) restoreFocus(container, held);
}

function renderDays(body: HTMLElement, tasks: readonly ScheduledTask[], host: ChatFeatureHost, signal: AbortSignal): void {
  let list = body;
  let day: number | null = null;
  for (const task of tasks) {
    const at = new Date(task.at);
    const time = localDay(at).getTime();
    if (day !== time) {
      day = time;
      const id = `claudian-scheduled-day-${nextLabelId++}`;
      body.createDiv({ cls: 'claudian-scheduled-day', text: formatDayHeading(at), attr: { id } });
      list = body.createDiv({ attr: { role: 'list', 'aria-labelledby': id } });
    }
    renderRow(list, task, at, host, signal);
  }
}

function renderRow(list: HTMLElement, task: ScheduledTask, at: Date, host: ChatFeatureHost, signal: AbortSignal): void {
  const { id, title } = task;
  const row = list.createDiv({ cls: 'claudian-scheduled-item', attr: { role: 'listitem' } });
  const open = row.createEl('button', { cls: 'claudian-scheduled-open', attr: { type: 'button' } });
  drawTaskStamp(open.createSpan({ cls: 'claudian-scheduled-stamp' }), at);
  open.createSpan({ cls: 'claudian-scheduled-title', text: title });
  open.createSpan({ cls: 'claudian-scheduled-time', text: formatTime(at) });
  const actions = row.createDiv({ cls: 'claudian-scheduled-actions' });
  const createAction = (key: string, icon: string, label: string, action: () => void) => {
    const button = createSessionHeaderAction(actions, icon, label, () => runAction(action));
    button.dataset.focusKey = `${key}:${id}`;
    return button;
  };
  open.dataset.focusKey = `open:${id}`;
  // A list being replaced can still show a prompt that has changed.
  open.addEventListener('click', () => openLetter(host, task), { signal });
  createAction('send', 'send', t('chat.scheduled.sendNow'), () => host.scheduledPrompts.sendNow(id));
  createAction('remove', 'trash-2', t('common.delete'), () => host.scheduledPrompts.remove(id)).addClass('claudian-scheduled-delete');
}

function openLetter(host: ChatFeatureHost, task?: ScheduledTask): void {
  new ScheduledPromptModal(host, options => new SessionRecipientPicker(host, options), task).open();
}

function runAction(action: () => void): void {
  try { action(); } catch (error) {
    new Notice(t(error instanceof ScheduledMessageGoneError ? 'chat.scheduled.gone' : 'chat.scheduled.unreadable'));
  }
}

function rowsOf(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.claudian-scheduled-item'));
}

function findHeldFocus(container: HTMLElement): HeldFocus | null {
  const { activeElement } = container.ownerDocument;
  const key = activeElement && container.contains(activeElement) ? (activeElement as HTMLElement).dataset.focusKey : undefined;
  return key ? { key, row: rowsOf(container).findIndex(row => row.contains(activeElement)) } : null;
}

function restoreFocus(container: HTMLElement, { key, row }: HeldFocus): void {
  const controls = Array.from(container.querySelectorAll<HTMLElement>('[data-focus-key]'));
  const rows = rowsOf(container);
  const target = controls.find(control => control.dataset.focusKey === key)
    ?? rows[Math.min(row, rows.length - 1)]?.querySelector<HTMLElement>('.claudian-scheduled-open')
    ?? controls.find(control => control.dataset.focusKey === 'add');
  target?.focus();
}
