import { Notice, setIcon } from 'obsidian';

import type { ProviderBackgroundTaskKind } from '@/core/execution';
import { type ChatBackgroundTask, countBackgroundTasks } from '@/features/chat/background-tasks/ChatBackgroundTask';
import { t } from '@/i18n/i18n';

export interface BackgroundTasksControlSource {
  /** The session's live list; each refresh reads it anew. */
  getTasks(): readonly ChatBackgroundTask[];
  stop(task: ChatBackgroundTask): Promise<void>;
  /** Brings the launching tool card into view; false when this transcript cannot show it. */
  locate(toolCallId: string): boolean;
  /** Gives keyboard focus a home when the control it was in disappears. */
  returnFocus(): void;
}

const KIND_ICONS: Record<ProviderBackgroundTaskKind, string> = {
  agent: 'bot',
  shell: 'square-terminal',
  monitor: 'activity',
  workflow: 'workflow',
  other: 'circle-dashed',
};

let nextPanelId = 0;

interface Timer { readonly view: Window; readonly id: number }

/**
 * The composer's view of a session's background work: a pill beside the side-chat chip that
 * counts live tasks, and a panel that opens upward above it listing each task, nested under
 * the task that launched it, with its running time, a way to find its tool card, and Stop.
 */
export class BackgroundTasksControl {
  readonly #pillEl: HTMLButtonElement;
  readonly #pillTextEl: HTMLElement;
  readonly #pillChevronEl: HTMLElement;
  readonly #panelEl: HTMLElement;
  readonly #listEl: HTMLElement;
  readonly #headingEl: HTMLElement;
  #chipHost: HTMLElement | null = null;
  #panelHost: HTMLElement | null = null;
  /** The panel's stage; an open panel ticks running times while its window lives. */
  #panel: { readonly phase: 'closed' } | { readonly phase: 'open'; readonly timer: Timer | null } | { readonly phase: 'destroyed' } = { phase: 'closed' };
  /** The list as the last refresh read it. */
  #tasks: readonly ChatBackgroundTask[] = [];
  #count = 0;
  /** Stop requests in flight; a key leaves once its task does or the request fails. */
  readonly #stopping = new Set<string>();
  /** What the list last showed; unrelated session changes must not rebuild rows under the pointer. */
  #rendered: string | null = null;

  constructor(private readonly defaultHostEl: HTMLElement, private readonly source: BackgroundTasksControlSource) {
    const panelId = `claudian-background-tasks-panel-${++nextPanelId}`;
    this.#pillEl = defaultHostEl.createEl('button', {
      cls: 'claudian-background-tasks-pill',
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': panelId },
    });
    const spinnerEl = this.#pillEl.createSpan({ cls: 'claudian-background-tasks-pill-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(spinnerEl, 'loader-circle');
    this.#pillTextEl = this.#pillEl.createSpan({ cls: 'claudian-background-tasks-pill-text' });
    this.#pillChevronEl = this.#pillEl.createSpan({ cls: 'claudian-background-tasks-pill-chevron', attr: { 'aria-hidden': 'true' } });
    this.#pillEl.addEventListener('click', () => this.#setOpen(this.#panel.phase !== 'open'));

    this.#panelEl = defaultHostEl.createDiv({
      cls: 'claudian-background-tasks-panel',
      attr: { id: panelId, role: 'region', 'aria-label': t('chat.backgroundTasks.title'), hidden: '' },
    });
    const headerEl = this.#panelEl.createDiv({ cls: 'claudian-background-tasks-header' });
    this.#headingEl = headerEl.createDiv({ cls: 'claudian-background-tasks-heading' });
    const collapseEl = headerEl.createEl('button', {
      cls: 'claudian-background-tasks-action',
      attr: { type: 'button', 'aria-label': t('chat.backgroundTasks.collapse'), 'aria-controls': panelId, 'aria-expanded': 'true' },
    });
    setIcon(collapseEl, 'minimize-2');
    collapseEl.addEventListener('click', () => this.#setOpen(false, true));
    this.#listEl = this.#panelEl.createEl('ul', { cls: 'claudian-background-tasks-list' });
    this.#panelEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      this.#setOpen(false, true);
    });
    this.refresh();
  }

  /** The chip row the view lends for the active layout; null keeps the pill on top of the composer. */
  setChipHost(hostEl: HTMLElement | null): void {
    this.#chipHost = hostEl;
    this.#place();
  }

  /** The full-width slot above the chip row; null puts the panel right above the pill. */
  setPanelHost(hostEl: HTMLElement | null): void {
    this.#panelHost = hostEl;
    this.#place();
  }

  /** Escape from the focused list puts the panel away; the view's keymap sees Escape before the panel does. */
  handleEscape(): boolean {
    if (this.#panel.phase !== 'open' || !this.#containsFocus()) return false;
    this.#setOpen(false, true);
    return true;
  }

  refresh(): void {
    if (this.#panel.phase === 'destroyed') return;
    const hadFocus = this.#containsFocus();
    this.#tasks = this.source.getTasks();
    const live = new Set(keys(this.#tasks));
    for (const key of this.#stopping) if (!live.has(key)) this.#stopping.delete(key);
    const count = this.#count = countBackgroundTasks(this.#tasks);
    if (count === 0) this.#transition(false);
    const open = this.#panel.phase === 'open';
    this.#place();
    this.#panelEl.hidden = !open;
    this.#pillEl.setAttribute('aria-expanded', String(open));
    setIcon(this.#pillChevronEl, open ? 'chevron-down' : 'chevron-up');
    const label = t('chat.backgroundTasks.running', { count: String(count) });
    this.#pillTextEl.setText(label);
    this.#headingEl.setText(`${t('chat.backgroundTasks.title')} · ${label}`);
    const rendered = JSON.stringify([open, [...this.#stopping], this.#tasks]);
    if (rendered !== this.#rendered) {
      this.#rendered = rendered;
      this.#renderList();
    }
    if (hadFocus && !this.#containsFocus()) {
      if (count > 0) this.#pillEl.focus({ preventScroll: true });
      else this.source.returnFocus();
    }
  }

  destroy(): void {
    this.#transition(false);
    this.#panel = { phase: 'destroyed' };
    this.#pillEl.remove();
    this.#panelEl.remove();
  }

  #setOpen(open: boolean, focusPill = false): void {
    this.#transition(open);
    this.refresh();
    if (focusPill) this.#pillEl.focus({ preventScroll: true });
  }

  /** Hidden, the control leaves the DOM, so a lent chip slot still collapses while empty. */
  #place(): void {
    if (this.#panel.phase === 'destroyed') return;
    if (this.#count === 0) {
      this.#pillEl.remove();
      this.#panelEl.remove();
      return;
    }
    const chipParent = this.#chipHost ?? this.defaultHostEl;
    // The pill follows the side-chat chip, which puts itself first in the row.
    if (this.#pillEl.parentElement !== chipParent) chipParent.appendChild(this.#pillEl);
    if (this.#panelHost) {
      if (this.#panelEl.parentElement !== this.#panelHost) this.#panelHost.appendChild(this.#panelEl);
    } else if (this.#panelEl.nextElementSibling !== this.#pillEl) {
      chipParent.insertBefore(this.#panelEl, this.#pillEl);
    }
  }

  #containsFocus(): boolean {
    const active = this.#pillEl.ownerDocument.activeElement;
    return !!active && (this.#pillEl === active || this.#panelEl.contains(active));
  }

  #renderList(): void {
    const active = this.#pillEl.ownerDocument.activeElement;
    // `contains` is enough: an `instanceof HTMLElement` check fails for a pop-out window's elements.
    const focused = active && this.#listEl.contains(active)
      ? { key: active.closest('[data-task-key]')?.getAttribute('data-task-key'), action: active.getAttribute('data-task-action') }
      : null;
    this.#listEl.empty();
    if (this.#panel.phase !== 'open') return;
    const now = Date.now();
    for (const task of this.#tasks) this.#renderTask(this.#listEl, task, now);
    if (!focused) return;
    const restored = Array.from(this.#listEl.querySelectorAll<HTMLElement>('[data-task-action]'))
      .find(el => el.dataset.taskAction === focused.action && el.closest<HTMLElement>('[data-task-key]')?.dataset.taskKey === focused.key);
    restored?.focus({ preventScroll: true });
  }

  #renderTask(parentEl: HTMLElement, task: ChatBackgroundTask, now: number): void {
    const itemEl = parentEl.createEl('li', { cls: 'claudian-background-task' });
    itemEl.dataset.taskKey = task.key;
    itemEl.dataset.taskKind = task.kind;
    const rowEl = itemEl.createDiv({ cls: 'claudian-background-task-row' });
    const toolCallId = task.toolCallId;
    const mainEl = toolCallId
      ? rowEl.createEl('button', {
        cls: 'claudian-background-task-main',
        attr: { type: 'button', title: t('chat.backgroundTasks.locate', { description: task.description }) },
      })
      : rowEl.createDiv({ cls: 'claudian-background-task-main' });
    if (toolCallId) {
      mainEl.dataset.taskAction = 'locate';
      mainEl.addEventListener('click', () => {
        if (!this.source.locate(toolCallId)) new Notice(t('chat.backgroundTasks.notInView'));
      });
    }
    const iconEl = mainEl.createSpan({ cls: 'claudian-background-task-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(iconEl, KIND_ICONS[task.kind]);
    mainEl.createSpan({ cls: 'claudian-background-task-label', text: task.description });
    if (task.agentType) mainEl.createSpan({ cls: 'claudian-background-task-meta', text: task.agentType });
    const timeEl = mainEl.createSpan({ cls: 'claudian-background-task-time', text: formatElapsed(now - task.since) });
    timeEl.dataset.since = String(task.since);
    const stopping = this.#stopping.has(task.key);
    const stopEl = rowEl.createEl('button', {
      cls: 'claudian-background-tasks-action claudian-background-task-stop',
      attr: {
        type: 'button',
        'aria-label': t(stopping ? 'chat.backgroundTasks.stopping' : 'chat.backgroundTasks.stop', { description: task.description }),
      },
    });
    stopEl.dataset.taskAction = 'stop';
    setIcon(stopEl, stopping ? 'loader-circle' : 'square');
    // aria-disabled keeps the pressed control focusable while the request is in flight.
    if (stopping) stopEl.setAttribute('aria-disabled', 'true');
    stopEl.addEventListener('click', () => { void this.#stop(task); });
    if (task.children.length > 0) {
      const childrenEl = itemEl.createEl('ul', { cls: 'claudian-background-task-children' });
      for (const child of task.children) this.#renderTask(childrenEl, child, now);
    }
  }

  async #stop(task: ChatBackgroundTask): Promise<void> {
    if (this.#stopping.has(task.key)) return;
    this.#stopping.add(task.key);
    this.refresh();
    try {
      await this.source.stop(task);
    } catch {
      this.#stopping.delete(task.key);
      this.refresh();
      // A task that ended while Stop was on its way needs no report.
      if (this.#panel.phase !== 'destroyed' && keys(this.#tasks).includes(task.key)) {
        new Notice(t('chat.backgroundTasks.stopFailed', { description: task.description }));
      }
    }
  }

  /** Opens or closes a live panel; running times tick only while it shows them. */
  #transition(open: boolean): void {
    const panel = this.#panel;
    if (panel.phase === 'destroyed' || (panel.phase === 'open') === open) return;
    if (panel.phase === 'open') {
      if (panel.timer) panel.timer.view.clearInterval(panel.timer.id);
      this.#panel = { phase: 'closed' };
      return;
    }
    const view = this.#panelEl.ownerDocument.defaultView;
    this.#panel = { phase: 'open', timer: view && { view, id: view.setInterval(() => this.#tick(), 1000) } };
  }

  #tick(): void {
    const now = Date.now();
    for (const timeEl of Array.from(this.#listEl.querySelectorAll<HTMLElement>('.claudian-background-task-time'))) {
      timeEl.setText(formatElapsed(now - Number(timeEl.dataset.since)));
    }
  }
}

function keys(tasks: readonly ChatBackgroundTask[]): string[] {
  return tasks.flatMap(task => [task.key, ...keys(task.children)]);
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
}
