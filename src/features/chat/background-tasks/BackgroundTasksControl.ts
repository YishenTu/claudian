import { Notice, setIcon } from 'obsidian';

import type { SubagentInfo, SubagentProgress, ToolCallInfo } from '@/core/types';
import { AgentDetailView } from '@/features/chat/background-tasks/AgentDetailView';
import {
  type BackgroundTaskList, type ChatBackgroundTask, EMPTY_BACKGROUND_TASK_LIST,
} from '@/features/chat/background-tasks/ChatBackgroundTask';
import type { ContentSurface } from '@/features/chat/rendering/MessageRenderer';
import type { TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';
import { FullHeightLease } from '@/features/chat/state/FullHeightLease';
import { SESSION_STATUS_ICONS, type SessionStatusKind } from '@/features/chat/state/sessionStatus';
import { t } from '@/i18n/i18n';
import { equalPlainData } from '@/utils/plainData';

export interface BackgroundTasksControlSource {
  /** The session's running work, finished agents and linked sessions; each refresh reads it anew. */
  getTasks(): BackgroundTaskList;
  /** Stops a running provider task or linked session. */
  stop(task: ChatBackgroundTask): Promise<void>;
  /** Shows a linked session in place of this one, as a session link does. */
  openSession(sessionId: string): void;
  /** The transcript's record of an agent, by its identity or any of its calls; null once it is gone. */
  getAgent(idOrCall: string): TranscriptAgent | null;
  /** An agent that `parent` started, by the call that started it; null when no run of it holds the call. */
  getNestedAgent(parent: TranscriptAgent, toolCallId: string): TranscriptAgent | null;
  /** The agent a call an agent made started, or null when the call is not an agent's. */
  resolveAgentCall(toolCall: ToolCallInfo, siblings: readonly ToolCallInfo[]): SubagentInfo | null;
  /** Renders content in a surface outside the transcript as the transcript does. */
  attachContent(rootEl: HTMLElement): ContentSurface;
  /** The latest progress a run reported while it works. */
  getProgress(toolCallId: string): SubagentProgress | null;
  /** Leaves the finished agents and resting sessions out of the list until one runs again or is opened. */
  clearFinished(): void;
  /** Lists a cleared agent again. */
  restoreAgent(identity: string): void;
  /** Gives keyboard focus a home when the control it was in disappears. */
  returnFocus(): void;
}

const KIND_ICONS: Record<ChatBackgroundTask['kind'], string> = {
  agent: 'bot',
  shell: 'square-terminal',
  monitor: 'activity',
  workflow: 'workflow',
  other: 'circle-dashed',
  session: 'message-square',
};

let nextPanelId = 0;

interface Timer { readonly view: Window; readonly id: number }

/**
 * The history the panel shows: a listed agent by identity and, when the user opened agents it
 * started, the calls that lead from it to the one in view, outermost first.
 */
interface OpenDetail { readonly identity: string; readonly path: readonly string[]; readonly view: AgentDetailView }

/** What the list shows: whether it is open, the agent open below it, the stops in flight, and the rows. */
interface RenderedList {
  readonly open: boolean;
  readonly detail: string | null;
  readonly stopping: readonly string[];
  readonly tasks: BackgroundTaskList;
}

/**
 * The composer's view of a session's background work: a pill beside the side-chat chip that
 * counts live tasks, and a panel that opens upward above it listing each task with its running
 * time, a way to find its tool card, and Stop.
 */
export class BackgroundTasksControl {
  readonly #pillEl: HTMLButtonElement;
  readonly #pillIconEl: HTMLElement;
  readonly #pillTextEl: HTMLElement;
  readonly #panelEl: HTMLElement;
  /** The header and both lists; an open agent's view takes their place. */
  readonly #menuEl: HTMLElement;
  /** One list: the session that created this one, what needs the user, running work, then what ended. */
  readonly #listEl: HTMLElement;
  readonly #clearEl: HTMLButtonElement;
  readonly #headingEl: HTMLElement;
  #chipHost: HTMLElement | null = null;
  /** Whether the layout shows the control at all; zen leaves it out. */
  #presented = true;
  #panelHost: HTMLElement | null = null;
  /**
   * The panel's stage. An open panel ticks running times while its window lives, and may show one
   * agent's history below its lists.
   */
  #panel:
    | { readonly phase: 'closed' }
    | { readonly phase: 'open'; readonly timer: Timer | null; readonly detail: OpenDetail | null }
    | { readonly phase: 'destroyed' } = { phase: 'closed' };
  /** The list as the last refresh read it. */
  #tasks: BackgroundTaskList = EMPTY_BACKGROUND_TASK_LIST;
  /** Stop requests in flight; a key leaves once its task does or the request fails. */
  readonly #stopping = new Set<string>();
  /** What the list last showed; unrelated session changes must not rebuild rows under the pointer. */
  #rendered: RenderedList | null = null;

  readonly #unregister: () => void;

  /**
   * `lease` is the tab's; without one the agent history stays at its default height. In the default
   * host the pill and panel sit right above `inputEl`, the composer's input, when one is given.
   */
  constructor(
    private readonly defaultHostEl: HTMLElement,
    private readonly source: BackgroundTasksControlSource,
    private readonly lease: FullHeightLease = new FullHeightLease(),
    private readonly inputEl: HTMLElement | null = null,
  ) {
    const panelId = `claudian-background-tasks-panel-${++nextPanelId}`;
    this.#pillEl = defaultHostEl.createEl('button', {
      cls: 'claudian-background-tasks-pill',
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': panelId },
    });
    this.#pillIconEl = this.#pillEl.createSpan({ cls: 'claudian-background-tasks-pill-icon', attr: { 'aria-hidden': 'true' } });
    this.#pillTextEl = this.#pillEl.createSpan({ cls: 'claudian-background-tasks-pill-text' });
    this.#pillEl.addEventListener('click', () => this.#setOpen(this.#panel.phase !== 'open'));

    this.#panelEl = defaultHostEl.createDiv({
      cls: 'claudian-background-tasks-panel',
      // Named by its heading: Obsidian shows an aria-label as a hover tooltip.
      attr: { id: panelId, role: 'region', 'aria-labelledby': `${panelId}-title`, hidden: '' },
    });
    this.#menuEl = this.#panelEl.createDiv({ cls: 'claudian-background-tasks-menu' });
    const headerEl = this.#menuEl.createDiv({ cls: 'claudian-background-tasks-header' });
    const headingEl = headerEl.createDiv({ cls: 'claudian-background-tasks-heading' });
    headingEl.createSpan({ text: t('chat.backgroundTasks.title'), attr: { id: `${panelId}-title` } });
    this.#headingEl = headingEl.createSpan();
    const collapseEl = headerEl.createEl('button', {
      cls: 'claudian-background-tasks-action',
      attr: { type: 'button', 'aria-label': t('chat.backgroundTasks.collapse'), 'aria-controls': panelId, 'aria-expanded': 'true' },
    });
    setIcon(collapseEl, 'minimize-2');
    collapseEl.addEventListener('click', () => this.#setOpen(false, true));
    this.#clearEl = headerEl.createEl('button', {
      cls: 'claudian-background-tasks-action',
      attr: { type: 'button', 'aria-label': t('chat.backgroundTasks.clearFinished') },
    });
    setIcon(this.#clearEl, 'archive');
    this.#clearEl.addEventListener('click', () => this.source.clearFinished());
    // Clearing sits before collapsing, which stays at the corner.
    headerEl.insertBefore(this.#clearEl, collapseEl);
    this.#listEl = this.#menuEl.createEl('ul', { cls: 'claudian-background-tasks-list' });
    // Without a host keymap that routes Escape here first, the panel takes it itself.
    this.#panelEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !this.#escape(true)) return;
      event.preventDefault();
      event.stopPropagation();
    });
    // Another lower surface opening closes the agent's history.
    this.#unregister = lease.register('agent-detail', { yield: () => this.#closeDetail(false), changed: () => this.#renderFullHeight() });
    this.refresh();
  }

  /** The chip row the view lends for the active layout; null keeps the pill on top of the composer. */
  setChipHost(hostEl: HTMLElement | null): void {
    this.#chipHost = hostEl;
    this.#place();
  }

  /** Off, the control leaves the layout as if nothing ran, closing an open panel or agent. */
  setPresented(presented: boolean): void {
    if (this.#presented === presented) return;
    this.#presented = presented;
    this.refresh();
  }

  /** The full-width slot above the chip row; null puts the panel right above the pill. */
  setPanelHost(hostEl: HTMLElement | null): void {
    this.#panelHost = hostEl;
    this.#place();
  }

  /**
   * Backs out one level for Escape: a nested agent to the one that started it, an agent to the list,
   * then a focused list to the pill. An open agent takes Escape wherever focus is, since it stands in
   * for the composer. Returns whether Escape was used.
   */
  handleEscape(): boolean {
    return this.#escape(this.#containsFocus());
  }

  #escape(inPanel: boolean): boolean {
    if (this.#panel.phase !== 'open') return false;
    if (this.#panel.detail) {
      this.#back();
      return true;
    }
    if (!inPanel) return false;
    this.#setOpen(false, true);
    return true;
  }

  /**
   * An agent's work changed without changing any row; only its open history can show it. It shows
   * on the next frame, so a burst of progress reads and draws the agent once.
   */
  refreshActivity(): void {
    if (this.#panel.phase === 'open') this.#panel.detail?.view.updateOnNextFrame(() => this.#refreshDetail());
  }

  refresh(): void {
    if (this.#panel.phase === 'destroyed') return;
    const hadFocus = this.#containsFocus();
    this.#tasks = this.source.getTasks();
    // A session can keep running after its stopped work ended, so its next work starts with a fresh Stop.
    const live = new Set(this.#stoppable);
    for (const key of this.#stopping) if (!live.has(key)) this.#stopping.delete(key);
    if (!this.#shown) this.#transition(false);
    // Settle the open agent first: one that left the transcript must not keep the lower part covered.
    this.#refreshDetail();
    const open = this.#panel.phase === 'open';
    this.#place();
    this.#panelEl.hidden = !open;
    this.#pillEl.setAttribute('aria-expanded', String(open));
    const label = this.#renderPill();
    this.#headingEl.setText(` · ${label}`);
    // An open agent's view covers the lower part: the list, the pill, and the composer give way to it.
    const agentView = open && this.#panel.phase === 'open' && this.#panel.detail !== null;
    this.#menuEl.hidden = agentView;
    this.#pillEl.hidden = agentView;
    this.defaultHostEl.toggleClass('claudian-input-composer--agent-view', agentView);
    this.#clearEl.hidden = this.#tasks.finished.length === 0;
    const detail = this.#panel.phase === 'open' ? this.#panel.detail?.identity ?? null : null;
    // Each read projects new rows, so they compare by content; the walk stops at the first difference.
    const rendered: RenderedList = { open, detail, stopping: [...this.#stopping], tasks: this.#tasks };
    if (!equalPlainData(rendered, this.#rendered)) {
      this.#rendered = rendered;
      this.#renderList();
    }
    if (hadFocus && !this.#containsFocus()) {
      if (this.#shown) this.#pillEl.focus({ preventScroll: true });
      else this.source.returnFocus();
    }
  }

  /** The pill counts what needs the user and what runs; with neither, the agents and sessions it lists. */
  #renderPill(): string {
    const { parent, waiting, running, finished } = this.#tasks;
    const runningLabel = running.length > 0 ? t('chat.backgroundTasks.running', { count: String(running.length) }) : null;
    const [kind, icon, label] = waiting.length > 0
      ? ['waiting', 'alert-circle', [t('chat.backgroundTasks.waiting', { count: String(waiting.length) }), runningLabel].filter(Boolean).join(' · ')]
      : runningLabel !== null ? ['running', 'loader-circle', runningLabel]
        : ['idle', 'bot', t('chat.backgroundTasks.agents', { count: String(finished.length + (parent ? 1 : 0)) })];
    if (this.#pillTextEl.textContent !== label) {
      this.#pillEl.dataset.state = kind;
      setIcon(this.#pillIconEl, icon);
      this.#pillTextEl.setText(label);
    }
    return label;
  }

  destroy(): void {
    this.#transition(false);
    this.#unregister();
    this.#panel = { phase: 'destroyed' };
    this.#pillEl.remove();
    this.#panelEl.remove();
    this.defaultHostEl.removeClass('claudian-input-composer--agent-view');
  }

  #setOpen(open: boolean, focusPill = false): void {
    this.#transition(open);
    this.refresh();
    if (focusPill) this.#pillEl.focus({ preventScroll: true });
  }

  /** Whether the pill shows: the layout presents it, and there is something to list. */
  get #shown(): boolean {
    return this.#presented && rows(this.#tasks).length > 0;
  }

  /** Keys of the running work that offers Stop. */
  get #stoppable(): string[] {
    return this.#tasks.running.filter(canStop).map(task => task.key);
  }

  /** Hidden, the control leaves the DOM, so a lent chip slot still collapses while empty. */
  #place(): void {
    if (this.#panel.phase === 'destroyed') return;
    if (!this.#shown) {
      this.#pillEl.remove();
      this.#panelEl.remove();
      return;
    }
    const chipParent = this.#chipHost ?? this.defaultHostEl;
    if (!this.#chipHost) {
      // The composer holds the pill above its input, below a side chat that puts itself first.
      const before = this.inputEl?.parentElement === chipParent ? this.inputEl : null;
      if (this.#pillEl.parentElement !== chipParent || this.#pillEl.nextElementSibling !== before) {
        chipParent.insertBefore(this.#pillEl, before);
      }
    } else if (this.#pillEl.parentElement !== chipParent) {
      // The pill follows the side-chat chip, which puts itself first in the row.
      chipParent.appendChild(this.#pillEl);
    }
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
    for (const task of rows(this.#tasks)) this.#renderTask(this.#listEl, task, now);
    if (!focused) return;
    const restored = Array.from(this.#panelEl.querySelectorAll<HTMLElement>('[data-task-action]'))
      .find(el => el.dataset.taskAction === focused.action && el.closest<HTMLElement>('[data-task-key]')?.dataset.taskKey === focused.key);
    restored?.focus({ preventScroll: true });
  }

  #renderTask(parentEl: HTMLElement, task: ChatBackgroundTask, now: number): void {
    const itemEl = parentEl.createEl('li', { cls: 'claudian-background-task' });
    itemEl.dataset.taskKey = task.key;
    itemEl.dataset.taskKind = task.kind;
    if (task.agent !== null) itemEl.dataset.taskAgent = task.agent;
    const rowEl = itemEl.createDiv({ cls: 'claudian-background-task-row' });
    const mainEl = this.#renderMain(rowEl, task);
    const state = task.state;
    const session = task.origin.kind === 'session' ? task.origin : null;
    // Every row keeps a gutter at its start, so icons align; running work shows a spinner there, and a
    // session that wants the user its indicator from the session list. The row's text names the state.
    const gutterEl = mainEl.createSpan({ cls: 'claudian-background-task-gutter', attr: { 'aria-hidden': 'true' } });
    if (state.phase === 'running') {
      gutterEl.addClass('claudian-background-task-spinner');
      setIcon(gutterEl, 'loader-circle');
      if (state.since === null) {
        // No running time tells that it runs, so the spinner does.
        gutterEl.removeAttribute('aria-hidden');
        gutterEl.setAttribute('role', 'img');
        gutterEl.setAttribute('aria-label', t('chat.subagentUI.running'));
      }
    } else {
      const indicator = session ? sessionIndicator(state) : null;
      const icon = indicator && SESSION_STATUS_ICONS[indicator];
      if (indicator) gutterEl.addClass('claudian-session-status-indicator', `claudian-session-status-indicator--${indicator}`);
      if (icon) setIcon(gutterEl, icon);
    }
    const iconEl = mainEl.createSpan({ cls: 'claudian-background-task-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(iconEl, KIND_ICONS[task.kind]);
    // The task names the row; the facts sit below it so neither truncates the other.
    const textEl = mainEl.createSpan({ cls: 'claudian-background-task-text' });
    textEl.createSpan({ cls: 'claudian-background-task-label', text: task.description });
    const facts = session?.relation === 'parent' ? [t('chat.backgroundTasks.parent'), ...task.facts] : task.facts;
    if (facts.length > 0) textEl.createSpan({ cls: 'claudian-background-task-facts', text: facts.join(' · ') });
    if (state.phase !== 'running') {
      const statusEl = mainEl.createSpan({ cls: 'claudian-background-task-status', text: statusText(state) });
      if (state.phase === 'waiting') statusEl.addClass('claudian-background-task-status--waiting');
    } else if (state.since !== null) {
      const timeEl = mainEl.createSpan({ cls: 'claudian-background-task-time', text: formatElapsed(now - state.since) });
      timeEl.dataset.since = String(state.since);
    }
    if (state.phase !== 'running' || !canStop(task)) return;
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
  }

  /** An agent row opens its history and a session row its session; other rows only show their work. */
  #renderMain(rowEl: HTMLElement, task: ChatBackgroundTask): HTMLElement {
    const { agent, origin, description } = task;
    const open = agent !== null ? () => this.openAgent(agent)
      : origin.kind === 'session' ? () => this.source.openSession(origin.sessionId) : null;
    if (open) {
      const mainEl = rowEl.createEl('button', {
        cls: 'claudian-background-task-main',
        attr: { type: 'button', title: t('chat.backgroundTasks.open', { description }) },
      });
      mainEl.dataset.taskAction = 'open';
      mainEl.addEventListener('click', open);
      return mainEl;
    }
    // Other work shows its state here; the panel does not send the reader back to the transcript.
    return rowEl.createDiv({ cls: 'claudian-background-task-main' });
  }

  /** Opens the panel on the history of the agent that made a call, or has an identity, and focuses it; an open one stays. */
  openAgent(idOrCall: string): void {
    const identity = this.#panel.phase === 'destroyed' || !this.#presented ? undefined : this.source.getAgent(idOrCall)?.identity;
    if (!identity) return;
    // An agent opened from its card after the list was cleared shows in the list again.
    this.source.restoreAgent(identity);
    if (this.#panel.phase === 'closed') this.#transition(true);
    const panel = this.#panel;
    if (panel.phase !== 'open') return;
    if (panel.detail?.identity === identity && panel.detail.path.length === 0) {
      this.refresh();
      panel.detail.view.el.focus({ preventScroll: true });
      return;
    }
    panel.detail?.view.destroy();
    const view = new AgentDetailView(this.#panelEl, {
      toggleFullHeight: () => this.lease.setFullHeight('agent-detail', !this.lease.isFullHeight('agent-detail')),
      back: () => this.#back(),
      openNested: toolCallId => {
        const detail = this.#panel.phase === 'open' ? this.#panel.detail : null;
        if (detail) this.#setPath([...detail.path, toolCallId]);
      },
      attachContent: rootEl => this.source.attachContent(rootEl),
      resolveAgentCall: (toolCall, siblings) => this.source.resolveAgentCall(toolCall, siblings),
    });
    view.el.id = `${this.#panelEl.id}-agent`;
    view.fullHeightEl.setAttribute('aria-controls', view.el.id);
    this.#panel = { ...panel, detail: { identity, path: [], view } };
    this.lease.setOpen('agent-detail', true);
    this.refresh();
    this.#renderFullHeight();
    // The view stands in for the composer, so it takes focus; Escape then goes back from it.
    if (this.#panel.phase === 'open') this.#panel.detail?.view.el.focus({ preventScroll: true });
  }

  /** Goes back one level: a nested agent to the one that started it, a listed agent to the list. */
  #back(): void {
    const detail = this.#panel.phase === 'open' ? this.#panel.detail : null;
    if (detail?.path.length) this.#setPath(detail.path.slice(0, -1));
    else this.#closeDetail(true);
  }

  /** Closes the agent's view for the list; focus goes to the agent's row when asked or when the view held it. */
  #closeDetail(focusRow: boolean): void {
    const panel = this.#panel;
    if (panel.phase !== 'open' || !panel.detail) return;
    const { identity, view } = panel.detail;
    const hadFocus = focusRow || view.el.contains(view.el.ownerDocument.activeElement);
    view.destroy();
    this.#panel = { ...panel, detail: null };
    this.lease.setOpen('agent-detail', false);
    this.refresh();
    this.#renderFullHeight();
    if (!hadFocus) return;
    const row = Array.from(this.#panelEl.querySelectorAll<HTMLElement>('[data-task-action="open"]'))
      .find(el => el.closest<HTMLElement>('[data-task-agent]')?.dataset.taskAgent === identity);
    (row ?? this.#pillEl).focus({ preventScroll: true });
  }

  #setPath(path: readonly string[]): void {
    const panel = this.#panel;
    if (panel.phase !== 'open' || !panel.detail) return;
    this.#panel = { ...panel, detail: { ...panel.detail, path } };
    this.#refreshDetail();
    if (this.#panel.phase === 'open') this.#panel.detail?.view.el.focus({ preventScroll: true });
  }

  /**
   * Shows the open agent's latest record. An agent the transcript no longer has closes its history;
   * a nested agent its parent no longer holds gives way to the deepest one still held.
   */
  #refreshDetail(): void {
    const panel = this.#panel;
    if (panel.phase !== 'open' || !panel.detail) return;
    const root = this.source.getAgent(panel.detail.identity);
    if (!root) {
      panel.detail.view.destroy();
      this.#panel = { ...panel, detail: null };
      this.lease.setOpen('agent-detail', false);
      this.#renderFullHeight();
      return;
    }
    const rootRunning = agents(this.#tasks.running).includes(root.identity);
    const trail: string[] = [];
    let agent = root;
    let depth = 0;
    for (const toolCallId of panel.detail.path) {
      const nested = this.source.getNestedAgent(agent, toolCallId);
      if (!nested) break;
      trail.push(agent.runs[agent.runs.length - 1].info.description);
      agent = nested;
      depth++;
    }
    if (depth < panel.detail.path.length) this.#panel = { ...panel, detail: { ...panel.detail, path: panel.detail.path.slice(0, depth) } };
    const latest = agent.runs[agent.runs.length - 1];
    // A nested agent works while the agent that started it does and its own record says so.
    const running = rootRunning && (agent === root || latest.info.status === 'running');
    panel.detail.view.update({
      agent, running, trail,
      progress: running && agent === root ? this.source.getProgress(latest.toolCallId) : null,
    });
  }

  /** The history's full-height toggle shows only where the view can lend the transcript's space. */
  #renderFullHeight(): void {
    const applied = this.lease.isApplied('agent-detail');
    this.#panelEl.toggleClass('claudian-background-tasks-panel--full-height', applied);
    const panel = this.#panel;
    if (panel.phase !== 'open' || !panel.detail) return;
    const { fullHeightEl } = panel.detail.view;
    const fullHeight = this.lease.isFullHeight('agent-detail');
    fullHeightEl.hidden = !this.lease.hasHost;
    if (fullHeightEl.getAttribute('aria-pressed') === String(fullHeight) && fullHeightEl.firstChild) return;
    fullHeightEl.setAttribute('aria-pressed', String(fullHeight));
    setIcon(fullHeightEl, fullHeight ? 'fold-vertical' : 'unfold-vertical');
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
      if (this.#panel.phase !== 'destroyed' && this.#stoppable.includes(task.key)) {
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
      panel.detail?.view.destroy();
      this.#panel = { phase: 'closed' };
      if (panel.detail) {
        this.lease.setOpen('agent-detail', false);
        this.#renderFullHeight();
      }
      return;
    }
    const view = this.#panelEl.ownerDocument.defaultView;
    this.#panel = { phase: 'open', timer: view && { view, id: view.setInterval(() => this.#tick(), 1000) }, detail: null };
  }

  #tick(): void {
    const now = Date.now();
    for (const timeEl of Array.from(this.#listEl.querySelectorAll<HTMLElement>('.claudian-background-task-time'))) {
      timeEl.setText(formatElapsed(now - Number(timeEl.dataset.since)));
    }
  }
}

/** Every listed row, in order. */
function rows({ parent, waiting, running, finished }: BackgroundTaskList): ChatBackgroundTask[] {
  return [...(parent ? [parent] : []), ...waiting, ...running, ...finished];
}

/** The session that created this one is not this session's to stop. */
function canStop({ origin }: ChatBackgroundTask): boolean {
  return origin.kind === 'provider' || (origin.kind === 'session' && origin.relation === 'child' && origin.canStop);
}

type SettledState = Exclude<ChatBackgroundTask['state'], { readonly phase: 'running' }>;

function sessionIndicator(state: SettledState): SessionStatusKind | null {
  if (state.phase === 'waiting') return 'action-required';
  return state.status === 'error' || state.status === 'unread' ? state.status : null;
}

function statusText(state: SettledState): string {
  if (state.phase === 'waiting') return t('chat.backgroundTasks.needsInput');
  return state.status === 'unread' || state.status === 'idle'
    ? t(`chat.backgroundTasks.${state.status}`)
    : t(`chat.subagentUI.${state.status}`);
}

function agents(tasks: readonly ChatBackgroundTask[]): string[] {
  return tasks.flatMap(task => task.agent !== null ? [task.agent] : []);
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
}
