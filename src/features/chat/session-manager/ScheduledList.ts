import { setIcon } from 'obsidian';

import { nextRun } from '@/core/messaging/RepeatRule';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { formatDayHeading, formatRepeat, formatTime, localDay } from '@/features/chat/scheduled/scheduleDates';
import { canSendNow, runTaskAction } from '@/features/chat/scheduled/taskActions';
import { createSessionHeaderAction } from '@/features/chat/session-manager/sessionControls';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';
import { t } from '@/i18n/i18n';

import { startLabel } from './inbox/InboxForwardPicker';
import { startKind } from './inbox/mailDelivery';
import { fillMailRow } from './inbox/mailRow';

let nextLabelId = 0;

export interface ScheduledListOptions {
  readonly host: ChatFeatureHost;
  readonly signal: AbortSignal;
  readonly open: (task: ListedTask) => void;
}

/** The control holding focus, by a key that survives a re-render, and its row's position. */
interface HeldFocus {
  readonly key: string;
  readonly row: number;
}

/**
 * Lists the tasks by the day they run next, then the paused ones. Every view renders anew when they change. The list keeps its
 * scroll position, and focus inside it stays on the same control or moves to the row that took its place.
 */
export function renderScheduledList(container: HTMLElement, options: ScheduledListOptions): void {
  const held = findHeldFocus(container);
  const scrollTop = container.querySelector('.claudian-scheduled-body')?.scrollTop ?? 0;
  container.empty();
  const { host } = options;
  const section = container.createDiv({ cls: 'claudian-scheduled-list', attr: { role: 'region' } });
  // The chosen tab already shows this name.
  const label = section.createSpan({
    cls: 'claudian-hidden', text: t('chat.scheduled.title'), attr: { id: `claudian-scheduled-label-${nextLabelId++}` },
  });
  section.setAttribute('aria-labelledby', label.id);
  const body = section.createDiv({ cls: 'claudian-scheduled-body' });

  let tasks: ListedTask[];
  try {
    tasks = host.scheduledPrompts.list();
  } catch {
    body.createDiv({ cls: 'claudian-scheduled-empty', text: t('chat.scheduled.unreadable') });
    return;
  }
  if (tasks.length) renderDays(body, tasks, options);
  else {
    const empty = body.createDiv({ cls: 'claudian-scheduled-empty', text: t('chat.scheduled.empty') });
    empty.createDiv({ cls: 'claudian-scheduled-empty-hint', text: t('chat.scheduled.emptyHint') });
  }
  body.scrollTop = scrollTop;
  if (held) restoreFocus(container, held);
}

function renderDays(body: HTMLElement, tasks: readonly ListedTask[], options: ScheduledListOptions): void {
  let list = body;
  let day: number | 'paused' | undefined;
  for (const task of tasks) {
    const at = task.at === null ? null : new Date(task.at);
    const next = at ? localDay(at).getTime() : 'paused';
    if (day !== next) {
      day = next;
      const id = `claudian-scheduled-day-${nextLabelId++}`;
      body.createDiv({ cls: 'claudian-mail-day', text: at ? formatDayHeading(at) : t('chat.scheduled.paused'), attr: { id } });
      list = body.createDiv({ attr: { role: 'list', 'aria-labelledby': id } });
    }
    renderRow(list, task, options);
  }
}

function renderRow(list: HTMLElement, task: ListedTask, options: ScheduledListOptions): void {
  const { host, signal } = options;
  const { id, title, repeat } = task;
  const isPaused = task.at === null;
  const at = task.at === null ? nextRun(task.repeat) : new Date(task.at);
  const row = list.createDiv({ cls: 'claudian-scheduled-item', attr: { role: 'listitem' } });
  row.toggleClass('claudian-scheduled-item--repeating', repeat !== undefined);
  row.toggleClass('claudian-scheduled-item--paused', isPaused);
  const open = row.createEl('button', { cls: 'claudian-scheduled-open', attr: { type: 'button' } });
  // A paused task says when it repeats instead of who it goes to.
  const when = fillMailRow(open, {
    title, name: isPaused ? undefined : recipientName(host, task), at, stamp: isPaused ? 'paused' : 'fresh',
  });
  when.addClass('claudian-mail-row-when--plain');
  when.createSpan({ text: isPaused && repeat ? formatRepeat(repeat) : formatTime(at) });
  if (repeat) {
    // Names the schedule, unless the row already spells it out.
    const label: Record<string, string> = isPaused ? { 'aria-hidden': 'true' } : { role: 'img', 'aria-label': formatRepeat(repeat) };
    setIcon(when.createSpan({ cls: 'claudian-scheduled-repeat', attr: label }), 'repeat');
  }
  const actions = row.createDiv({ cls: 'claudian-scheduled-actions' });
  const createAction = (key: string, icon: string, label: string, action: () => void) => {
    const button = createSessionHeaderAction(actions, icon, label, () => runTaskAction(host, task, action));
    button.dataset.focusKey = `${key}:${id}`;
    return button;
  };
  open.dataset.focusKey = `open:${id}`;
  // A list being replaced can still show a prompt that has changed.
  open.addEventListener('click', () => options.open(task), { signal });
  createAction('send', 'send', t('chat.scheduled.sendNow'), () => host.scheduledPrompts.sendNow(id))
    .toggleAttribute('disabled', !canSendNow(host, task));
  if (repeat) {
    createAction('pause', isPaused ? 'play' : 'pause', t(isPaused ? 'chat.scheduled.resume' : 'chat.scheduled.pause'),
      () => host.scheduledPrompts.setPaused(id, !isPaused));
  }
  createAction('remove', 'trash-2', t('common.delete'), () => host.scheduledPrompts.remove(id)).addClass('claudian-scheduled-delete');
}

function recipientName(host: ChatFeatureHost, task: ListedTask): string {
  if ('recipientId' in task) {
    return host.getConversationSummary(task.recipientId)?.title ?? t('chat.inbox.deleted');
  }
  return startLabel(startKind(host, task.newSession.chat, !!task.mail));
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
    // Nothing is left here, so the way to add something is next.
    ?? container.closest('.claudian-inbox-list')?.querySelector<HTMLElement>('[data-focus-key="compose"]');
  target?.focus();
}
