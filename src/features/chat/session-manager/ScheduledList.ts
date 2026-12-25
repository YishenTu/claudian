import { Notice, setIcon } from 'obsidian';

import { nextRun } from '@/core/messaging/RepeatRule';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { drawTaskStamp } from '@/features/chat/scheduled/postageStamp';
import { formatDayHeading, formatRepeat, formatTime, localDay } from '@/features/chat/scheduled/scheduleDates';
import { ScheduledPromptModal } from '@/features/chat/scheduled/ScheduledPromptModal';
import { createSessionHeaderAction } from '@/features/chat/session-manager/sessionControls';
import { SessionRecipientPicker } from '@/features/chat/session-manager/SessionRecipientPicker';
import { ScheduledMessageGoneError } from '@/features/chat/session-messaging/ScheduledMessages';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';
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
 * Lists the tasks by the day they run next, then the paused ones. Every view renders anew when they change. The list keeps its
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

  let tasks: ListedTask[];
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

function renderDays(body: HTMLElement, tasks: readonly ListedTask[], host: ChatFeatureHost, signal: AbortSignal): void {
  let list = body;
  let day: number | 'paused' | undefined;
  for (const task of tasks) {
    const at = task.at === null ? null : new Date(task.at);
    const next = at ? localDay(at).getTime() : 'paused';
    if (day !== next) {
      day = next;
      const id = `claudian-scheduled-day-${nextLabelId++}`;
      body.createDiv({ cls: 'claudian-scheduled-day', text: at ? formatDayHeading(at) : t('chat.scheduled.paused'), attr: { id } });
      list = body.createDiv({ attr: { role: 'list', 'aria-labelledby': id } });
    }
    renderRow(list, task, host, signal);
  }
}

function renderRow(list: HTMLElement, task: ListedTask, host: ChatFeatureHost, signal: AbortSignal): void {
  const { id, title, repeat } = task;
  const isPaused = task.at === null;
  const at = task.at === null ? nextRun(task.repeat) : new Date(task.at);
  const row = list.createDiv({ cls: 'claudian-scheduled-item', attr: { role: 'listitem' } });
  row.toggleClass('claudian-scheduled-item--repeating', repeat !== undefined);
  row.toggleClass('claudian-scheduled-item--paused', isPaused);
  const open = row.createEl('button', { cls: 'claudian-scheduled-open', attr: { type: 'button' } });
  drawTaskStamp(open.createSpan({ cls: 'claudian-scheduled-stamp' }), at);
  open.createSpan({ cls: 'claudian-scheduled-title', text: title });
  const time = open.createSpan({ cls: 'claudian-scheduled-time', text: isPaused && repeat ? formatRepeat(repeat) : formatTime(at) });
  if (repeat) {
    // Names the schedule, unless the row already spells it out.
    const label: Record<string, string> = isPaused ? { 'aria-hidden': 'true' } : { role: 'img', 'aria-label': formatRepeat(repeat) };
    setIcon(time.createSpan({ cls: 'claudian-scheduled-repeat', attr: label }), 'repeat');
  }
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
  if (repeat) {
    createAction('pause', isPaused ? 'play' : 'pause', t(isPaused ? 'chat.scheduled.resume' : 'chat.scheduled.pause'),
      () => host.scheduledPrompts.setPaused(id, !isPaused));
  }
  createAction('remove', 'trash-2', t('common.delete'), () => host.scheduledPrompts.remove(id)).addClass('claudian-scheduled-delete');
}

function openLetter(host: ChatFeatureHost, task?: ListedTask): void {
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
