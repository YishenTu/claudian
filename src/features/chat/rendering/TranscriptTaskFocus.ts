import { setIcon } from 'obsidian';

import type { ProviderBackgroundTask, ProviderBackgroundTaskOutput } from '@/core/execution';
import type { TranscriptFollow } from '@/features/chat/rendering/TranscriptFollow';
import { t } from '@/i18n/i18n';

export interface TranscriptTaskFocusOptions {
  readonly messagesEl: HTMLElement;
  /** The back bar goes right above the transcript in this element. */
  readonly barParentEl: HTMLElement;
  readonly follow: TranscriptFollow;
  /** The card the task runs from, already rendered and unfolded. */
  readonly target: HTMLElement;
  /** Finds the task's card again; a card that rerenders (a subagent's often does) is replaced in place. */
  readonly findTarget: () => HTMLElement | null;
  readonly task: ProviderBackgroundTask;
  /** Puts the reader back where they were before entering, captured before the card was opened. */
  readonly restoreReading: () => void;
  /** Reads the task's output tail; absent for tasks without readable output, such as agents. */
  readonly readOutput?: () => Promise<ProviderBackgroundTaskOutput | null>;
  readonly isLive: () => boolean;
  /** `hadFocus`: keyboard focus was in the back bar, so it needs a new home. */
  readonly onExit: (hadFocus: boolean) => void;
}

const PATH_CLASS = 'claudian-task-focus-path';
const TARGET_CLASS = 'claudian-task-focus-target';
const FOCUSED_CLASS = 'claudian-transcript--task-focus';
const OUTPUT_POLL_MS = 1000;

/**
 * Shows one background task on its own: the transcript hides everything but the task's live card
 * (and, for a shell or monitor, its output tail) until the reader goes back, which restores the
 * reading position and follow intent they left. Folds opened to reach the card stay open, as
 * after locating it.
 */
export class TranscriptTaskFocus {
  readonly #options: TranscriptTaskFocusOptions;
  #target: HTMLElement;
  #pathEls: HTMLElement[] = [];
  readonly #barEl: HTMLElement;
  readonly #observer: MutationObserver | null;
  #expandedHeader: HTMLElement | null = null;
  #outputEl: HTMLElement | null = null;
  #poll: { readonly view: Window; readonly id: number } | null = null;
  #exited = false;

  constructor(options: TranscriptTaskFocusOptions) {
    this.#options = options;
    const { messagesEl, target, follow, task } = options;
    this.#target = target;
    this.#mark(target);
    messagesEl.addClass(FOCUSED_CLASS);

    this.#barEl = this.#renderBar(options.barParentEl, task);
    options.barParentEl.insertBefore(this.#barEl, messagesEl);
    if (options.readOutput) this.#startOutput(options.readOutput);

    follow.showStart();
    this.#barEl.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });

    // A replaced card takes over; a transcript that rerenders without it (new chat, rewind) ends the focus.
    const Observer = messagesEl.ownerDocument.defaultView?.MutationObserver;
    this.#observer = Observer ? new Observer(() => {
      if (this.#target.isConnected) return;
      const replacement = options.findTarget();
      if (replacement) this.#retarget(replacement);
      else this.exit();
    }) : null;
    this.#observer?.observe(messagesEl, { childList: true, subtree: true });
  }

  get taskId(): string { return this.#options.task.id; }

  /** Goes back to the conversation where the reader left it. */
  exit(): void {
    if (this.#exited) return;
    const hadFocus = this.#teardown();
    if (this.#target.isConnected) this.#options.restoreReading();
    this.#options.onExit(hadFocus);
  }

  /** Ends this focus for another task's, which takes over going back to where the reader was. */
  handOff(): () => void {
    if (!this.#exited) {
      this.#teardown();
      this.#options.onExit(false);
    }
    return this.#options.restoreReading;
  }

  #teardown(): boolean {
    this.#exited = true;
    const { messagesEl } = this.#options;
    const hadFocus = this.#barEl.contains(messagesEl.ownerDocument.activeElement);
    this.#observer?.disconnect();
    if (this.#poll) this.#poll.view.clearTimeout(this.#poll.id);
    this.#outputEl?.remove();
    this.#barEl.remove();
    messagesEl.removeClass(FOCUSED_CLASS);
    this.#unmark();
    return hadFocus;
  }

  /** Shows only this card: marks its path, and opens an agent's card to show its steps. */
  #mark(target: HTMLElement): void {
    const header = target.querySelector<HTMLElement>(':scope > .claudian-subagent-header');
    if (header?.getAttribute('aria-expanded') === 'false') {
      header.click();
      this.#expandedHeader = header;
    }
    this.#pathEls = [];
    for (let el = target.parentElement; el && el !== this.#options.messagesEl; el = el.parentElement) {
      el.addClass(PATH_CLASS);
      this.#pathEls.push(el);
    }
    target.addClass(TARGET_CLASS);
  }

  /** Undoes #mark, closing a card it opened. */
  #unmark(): void {
    this.#target.removeClass(TARGET_CLASS);
    for (const el of this.#pathEls) el.removeClass(PATH_CLASS);
    if (this.#expandedHeader?.isConnected && this.#expandedHeader.getAttribute('aria-expanded') === 'true') {
      this.#expandedHeader.click();
    }
    this.#expandedHeader = null;
  }

  #retarget(target: HTMLElement): void {
    this.#unmark();
    this.#target = target;
    this.#mark(target);
    if (this.#outputEl) target.after(this.#outputEl);
  }

  #renderBar(parentEl: HTMLElement, task: ProviderBackgroundTask): HTMLElement {
    const barEl = parentEl.createDiv({ cls: 'claudian-task-focus-bar' });
    const back = barEl.createEl('button', { cls: 'claudian-task-focus-back', attr: { type: 'button' } });
    setIcon(back.createSpan({ cls: 'claudian-task-focus-back-icon', attr: { 'aria-hidden': 'true' } }), 'arrow-left');
    back.createSpan({ text: t('chat.backgroundTasks.back') });
    back.addEventListener('click', () => this.exit());
    barEl.createSpan({ cls: 'claudian-task-focus-title', text: task.description, attr: { title: task.description } });
    if (task.agentType) barEl.createSpan({ cls: 'claudian-tasks-strip-item-tag', text: task.agentType });
    return barEl;
  }

  #startOutput(readOutput: NonNullable<TranscriptTaskFocusOptions['readOutput']>): void {
    const target = this.#target;
    const outputEl = (target.parentElement ?? target).createDiv({ cls: ['claudian-task-focus-output', TARGET_CLASS] });
    outputEl.createDiv({ cls: 'claudian-task-focus-output-title', text: t('chat.backgroundTasks.output') });
    const noteEl = outputEl.createDiv({ cls: 'claudian-task-focus-output-note' });
    const preEl = outputEl.createEl('pre', { cls: 'claudian-task-focus-output-text', attr: { tabindex: '0' } });
    preEl.setText(t('chat.backgroundTasks.outputLoading'));
    target.after(outputEl);
    this.#outputEl = outputEl;

    const view = this.#options.messagesEl.ownerDocument.defaultView;
    let shown = false;
    const schedule = (): void => {
      if (view) this.#poll = { view, id: view.setTimeout(() => { void read(); }, OUTPUT_POLL_MS) };
    };
    const read = async (): Promise<void> => {
      this.#poll = null;
      // A hidden transcript has no layout: wait for it to show instead of asking the provider.
      if (this.#options.messagesEl.clientHeight === 0) {
        schedule();
        return;
      }
      const live = this.#options.isLive();
      const result = await readOutput().catch(() => null);
      if (this.#exited) return;
      if (result) {
        const stick = preEl.scrollHeight - preEl.scrollTop - preEl.clientHeight <= 4;
        preEl.setText(result.output || t('chat.backgroundTasks.outputEmpty'));
        if (stick) preEl.scrollTop = preEl.scrollHeight;
        noteEl.setText(result.truncated ? t('chat.backgroundTasks.outputTruncated') : '');
        shown = true;
      } else if (!shown) {
        // A failed read keeps the last output it showed; only a task never read says it has none.
        preEl.setText(t('chat.backgroundTasks.outputUnavailable'));
      }
      // One read after the task ends shows how it finished; then the output no longer changes.
      if (live) schedule();
    };
    void read();
  }
}
