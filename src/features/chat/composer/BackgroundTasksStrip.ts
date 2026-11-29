import { Notice, setIcon } from 'obsidian';

import type { ProviderBackgroundTask, ProviderBackgroundTaskKind } from '@/core/execution';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';

export interface BackgroundTasksStripSource {
  /** The live set the provider session owns; read on every refresh, never copied into state. */
  getTasks(): readonly ProviderBackgroundTask[];
  stop(taskId: string): Promise<void>;
  /** Brings the launching tool call into view; false when this presentation cannot show it. */
  reveal(toolCallId: string): boolean;
  /** Shows the task on its own in the transcript; false when this presentation cannot show it. */
  enter(task: ProviderBackgroundTask): boolean;
}

const KIND_ORDER: readonly ProviderBackgroundTaskKind[] = ['agent', 'shell', 'monitor', 'workflow', 'other'];

const KIND_ICONS: Record<ProviderBackgroundTaskKind, string> = {
  agent: 'bot',
  shell: 'square-terminal',
  monitor: 'activity',
  workflow: 'workflow',
  other: 'circle-dashed',
};

const KIND_COUNT_KEYS: Record<ProviderBackgroundTaskKind, readonly [TranslationKey, TranslationKey]> = {
  agent: ['chat.backgroundTasks.agent', 'chat.backgroundTasks.agents'],
  shell: ['chat.backgroundTasks.shell', 'chat.backgroundTasks.shells'],
  monitor: ['chat.backgroundTasks.monitor', 'chat.backgroundTasks.monitors'],
  workflow: ['chat.backgroundTasks.workflow', 'chat.backgroundTasks.workflows'],
  other: ['chat.backgroundTasks.task', 'chat.backgroundTasks.tasks'],
};

interface TaskNode {
  readonly task: ProviderBackgroundTask;
  readonly children: TaskNode[];
}

let nextListId = 0;

/**
 * The strip on top of the composer box that shows where native background work is running:
 * a one-line summary that opens a list of agents, shells and monitors, each nested under the
 * agent that launched it, with its running time, a way to find its tool call and Stop.
 */
export class BackgroundTasksStrip {
  readonly #el: HTMLElement;
  readonly #summaryEl: HTMLButtonElement;
  readonly #countsEl: HTMLElement;
  readonly #listEl: HTMLElement;
  #open = false;
  #destroyed = false;
  /** Stop requests in flight; an id leaves once the provider drops the task or the request fails. */
  readonly #stopping = new Set<string>();
  #timer: { readonly view: Window; readonly id: number } | null = null;
  #tasks: readonly ProviderBackgroundTask[] = [];
  /** What the DOM last showed; unrelated session changes must not rebuild rows under the pointer. */
  #rendered: string | null = null;

  constructor(el: HTMLElement, private readonly source: BackgroundTasksStripSource) {
    this.#el = el;
    el.addClass('claudian-tasks-strip');
    const listId = `claudian-tasks-strip-list-${++nextListId}`;
    this.#summaryEl = el.createEl('button', {
      cls: 'claudian-tasks-strip-summary',
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': listId },
    });
    this.#summaryEl.createSpan({ cls: 'claudian-tasks-strip-pulse', attr: { 'aria-hidden': 'true' } });
    this.#summaryEl.createSpan({ cls: 'claudian-tasks-strip-title', text: t('chat.backgroundTasks.title') });
    this.#countsEl = this.#summaryEl.createSpan({ cls: 'claudian-tasks-strip-counts' });
    const chevronEl = this.#summaryEl.createSpan({ cls: 'claudian-tasks-strip-chevron', attr: { 'aria-hidden': 'true' } });
    setIcon(chevronEl, 'chevron-down');
    this.#summaryEl.addEventListener('click', () => this.#setOpen(!this.#open));
    this.#listEl = el.createEl('ul', {
      cls: 'claudian-tasks-strip-list',
      attr: { id: listId, 'aria-label': t('chat.backgroundTasks.listLabel') },
    });
    this.refresh();
  }

  refresh(): void {
    if (this.#destroyed) return;
    this.#tasks = this.source.getTasks();
    const live = new Set(this.#tasks.map(task => task.id));
    for (const id of this.#stopping) if (!live.has(id)) this.#stopping.delete(id);
    const visible = this.#tasks.length > 0;
    this.#el.toggleClass('claudian-hidden', !visible);
    this.#el.toggleClass('claudian-tasks-strip--open', visible && this.#open);
    const rendered = JSON.stringify([this.#open, [...this.#stopping], this.#tasks]);
    if (rendered !== this.#rendered) {
      this.#rendered = rendered;
      this.#renderSummary();
      this.#renderList();
    }
    this.#syncTimer();
  }

  /**
   * Moves keyboard focus to a task's name, or to the summary when the task is no longer listed.
   * False when the strip is not shown and cannot take it.
   */
  focusTask(taskId: string): boolean {
    if (this.#destroyed || this.#el.hasClass('claudian-hidden')) return false;
    const open = Array.from(this.#listEl.querySelectorAll<HTMLElement>('[data-task-action="open"]'))
      .find(button => button.closest<HTMLElement>('[data-task-id]')?.dataset.taskId === taskId);
    (open ?? this.#summaryEl).focus({ preventScroll: true });
    return true;
  }

  destroy(): void {
    this.#destroyed = true;
    this.#stopTimer();
    this.#el.empty();
  }

  #setOpen(open: boolean): void {
    this.#open = open;
    this.refresh();
  }

  #renderSummary(): void {
    const counts = new Map<ProviderBackgroundTaskKind, number>();
    for (const task of this.#tasks) counts.set(task.kind, (counts.get(task.kind) ?? 0) + 1);
    this.#countsEl.empty();
    for (const kind of KIND_ORDER) {
      const count = counts.get(kind);
      if (!count) continue;
      const countEl = this.#countsEl.createSpan({ cls: `claudian-tasks-strip-count claudian-tasks-strip-count--${kind}` });
      const iconEl = countEl.createSpan({ cls: 'claudian-tasks-strip-count-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(iconEl, KIND_ICONS[kind]);
      countEl.createSpan({ text: t(KIND_COUNT_KEYS[kind][count === 1 ? 0 : 1], { count: String(count) }) });
    }
    this.#summaryEl.setAttribute('aria-expanded', String(this.#open));
  }

  #renderList(): void {
    const active = this.#el.ownerDocument.activeElement;
    const focused = active instanceof HTMLElement && this.#listEl.contains(active)
      ? { id: active.closest<HTMLElement>('[data-task-id]')?.dataset.taskId, action: active.dataset.taskAction }
      : null;
    this.#listEl.empty();
    if (this.#open) {
      const now = Date.now();
      for (const node of buildTaskTree(this.#tasks)) this.#renderNode(this.#listEl, node, now);
    }
    if (!focused) return;
    const restored = Array.from(this.#listEl.querySelectorAll<HTMLElement>('[data-task-action]'))
      .find(button => button.dataset.taskAction === focused.action
        && button.closest<HTMLElement>('[data-task-id]')?.dataset.taskId === focused.id);
    // A row that left with its task hands focus back to the summary rather than the document.
    (restored ?? this.#summaryEl).focus({ preventScroll: true });
  }

  #renderNode(parentEl: HTMLElement, { task, children }: TaskNode, now: number): void {
    const itemEl = parentEl.createEl('li', { cls: `claudian-tasks-strip-item claudian-tasks-strip-item--${task.kind}` });
    itemEl.dataset.taskId = task.id;
    const rowEl = itemEl.createDiv({ cls: 'claudian-tasks-strip-row' });
    const iconEl = rowEl.createSpan({ cls: 'claudian-tasks-strip-item-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(iconEl, KIND_ICONS[task.kind]);
    const openEl = rowEl.createEl('button', {
      cls: 'claudian-tasks-strip-item-label',
      text: task.description,
      attr: { type: 'button', title: t('chat.backgroundTasks.open', { description: task.description }) },
    });
    openEl.dataset.taskAction = 'open';
    openEl.addEventListener('click', () => {
      if (!this.source.enter(task)) new Notice(t('chat.backgroundTasks.notInView'));
    });
    if (task.agentType) rowEl.createSpan({ cls: 'claudian-tasks-strip-item-tag', text: task.agentType });
    rowEl.createSpan({ cls: 'claudian-tasks-strip-item-time', text: formatElapsed(now - task.since) });
    const actionsEl = rowEl.createDiv({ cls: 'claudian-tasks-strip-item-actions' });
    const toolCallId = task.toolCallId;
    if (toolCallId) {
      this.#createAction(actionsEl, 'locate', t('chat.backgroundTasks.show', { description: task.description }), 'show')
        .addEventListener('click', () => {
          if (!this.source.reveal(toolCallId)) new Notice(t('chat.backgroundTasks.notInView'));
        });
    }
    const stopping = this.#stopping.has(task.id);
    const stopEl = this.#createAction(
      actionsEl,
      stopping ? 'loader' : 'square',
      t(stopping ? 'chat.backgroundTasks.stopping' : 'chat.backgroundTasks.stop', { description: task.description }),
      'stop',
    );
    // aria-disabled keeps the pressed control focusable while the request is in flight.
    if (stopping) {
      stopEl.setAttribute('aria-disabled', 'true');
      stopEl.addClass('claudian-tasks-strip-action--busy');
    }
    stopEl.addEventListener('click', () => { void this.#stop(task); });
    if (children.length > 0) {
      const childrenEl = itemEl.createEl('ul', { cls: 'claudian-tasks-strip-children' });
      for (const child of children) this.#renderNode(childrenEl, child, now);
    }
  }

  #createAction(parentEl: HTMLElement, icon: string, label: string, action: string): HTMLButtonElement {
    const button = parentEl.createEl('button', {
      cls: 'claudian-tasks-strip-action',
      attr: { type: 'button', 'aria-label': label, title: label },
    });
    button.dataset.taskAction = action;
    setIcon(button, icon);
    return button;
  }

  async #stop(task: ProviderBackgroundTask): Promise<void> {
    if (this.#stopping.has(task.id)) return;
    this.#stopping.add(task.id);
    this.refresh();
    try {
      await this.source.stop(task.id);
    } catch {
      this.#stopping.delete(task.id);
      this.refresh();
      // A task that ended while Stop was on its way needs no report.
      if (!this.#destroyed && this.#tasks.some(live => live.id === task.id)) {
        new Notice(t('chat.backgroundTasks.stopFailed', { description: task.description }));
      }
    }
  }

  /** Ticks running times only while the list shows them. */
  #syncTimer(): void {
    const view = this.#el.ownerDocument.defaultView;
    if (this.#destroyed || !this.#open || this.#tasks.length === 0 || !view) {
      this.#stopTimer();
      return;
    }
    if (this.#timer) return;
    this.#timer = { view, id: view.setInterval(() => this.#tick(), 1000) };
  }

  #stopTimer(): void {
    if (!this.#timer) return;
    this.#timer.view.clearInterval(this.#timer.id);
    this.#timer = null;
  }

  #tick(): void {
    // A strip in a hidden tab has no layout; its times catch up on the next tick once it shows.
    if (this.#el.clientHeight === 0) return;
    const now = Date.now();
    const since = new Map(this.#tasks.map(task => [task.id, task.since]));
    for (const timeEl of Array.from(this.#listEl.querySelectorAll<HTMLElement>('.claudian-tasks-strip-item-time'))) {
      const started = since.get(timeEl.closest<HTMLElement>('[data-task-id]')?.dataset.taskId ?? '');
      if (started !== undefined) timeEl.textContent = formatElapsed(now - started);
    }
  }
}

/** Oldest first, each task under the live task that launched it; an unknown launcher means the main thread. */
function buildTaskTree(tasks: readonly ProviderBackgroundTask[]): TaskNode[] {
  const nodes = new Map(tasks.map(task => [task.id, { task, children: [] as TaskNode[] }]));
  const roots: TaskNode[] = [];
  for (const node of [...nodes.values()].sort((a, b) => a.task.since - b.task.since)) {
    const parent = node.task.parentId ? nodes.get(node.task.parentId) : undefined;
    (parent && parent !== node ? parent.children : roots).push(node);
  }
  return roots;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}
