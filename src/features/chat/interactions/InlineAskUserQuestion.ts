import { setIcon } from 'obsidian';

import type { ProviderInteractionTimeout } from '@/core/execution';
import type { AskUserAnswers, AskUserQuestionItem, AskUserQuestionOption } from '@/core/types/tools';
import { askOptionValue, parseAskUserQuestions } from '@/features/chat/interactions/askUserQuestions';
import { mountInteractionTimeout } from '@/features/chat/interactions/interactionTimeout';
import { QuestionInteractionState } from '@/features/chat/interactions/QuestionInteractionState';
import { playEntrance } from '@/features/chat/rendering/contentMotion';
import { scheduleAnimationFrame, type ScheduledAnimationFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';

const CHECK_GLYPH = '\u2713';
/** `focusedItemIndex` value while no item is active; arrow keys then start at the first item. */
const NO_FOCUSED_ITEM = -1;
let descriptionSequence = 0;

export type QuestionAnswerHandler = (answers: AskUserAnswers) => Promise<void>;

/** Display parts of one picker row; the option's label remains its accessible name. */
export interface InlineActionRow {
  readonly icon: string;
  readonly subject: string;
  readonly location?: string;
}

/** Single-choice action list: icon title with a close button, icon rows, and key hints. */
export interface InlineActionPicker {
  readonly icon: string;
  rowFor(value: string): InlineActionRow | undefined;
  readonly chooseHint: string;
}

export interface InlineAskQuestionConfig {
  state?: QuestionInteractionState;
  timeout?: ProviderInteractionTimeout;
  onSubmit?: QuestionAnswerHandler;
  title?: string;
  headerEl?: HTMLElement;
  showCustomInput?: boolean;
  immediateSelect?: boolean;
  actionPicker?: InlineActionPicker;
}

type QuestionPresentation =
  | { phase: 'pending'; container: HTMLElement }
  | {
    phase: 'mounted';
    rootEl: HTMLElement;
    focusFrame: ScheduledAnimationFrame;
    timeout?: ReturnType<typeof mountInteractionTimeout>;
    tabBar: HTMLElement | null;
    contentArea: HTMLElement;
    tabElements: HTMLElement[];
    currentItems: HTMLElement[];
  }
  | { phase: 'detached' };

export class InlineAskUserQuestion {
  private presentation: QuestionPresentation;
  // Submission and the answer draft belong to the request and survive detaching this widget.
  private readonly state: QuestionInteractionState;
  private readonly questions: AskUserQuestionItem[];
  private readonly onAbort = () => this.#handleResolve(null);
  private readonly boundKeyDown = (event: KeyboardEvent) => this.#handleKeyDown(event);
  private readonly config: InlineAskQuestionConfig & Required<Pick<InlineAskQuestionConfig, 'title' | 'showCustomInput' | 'immediateSelect'>>;

  private focusedItemIndex = 0;

  constructor(
    containerEl: HTMLElement,
    input: Record<string, unknown>,
    private readonly resolveCallback: (result: Record<string, string | string[]> | null) => void,
    private readonly signal?: AbortSignal,
    config?: InlineAskQuestionConfig,
  ) {
    this.presentation = { phase: 'pending', container: containerEl };
    this.state = config?.state ?? new QuestionInteractionState();
    this.questions = parseAskUserQuestions(input);
    this.config = {
      timeout: config?.timeout,
      onSubmit: config?.onSubmit,
      title: config?.title ?? t('chat.questions.title'),
      headerEl: config?.headerEl,
      actionPicker: config?.actionPicker,
      showCustomInput: config?.showCustomInput ?? true,
      immediateSelect: !!config?.immediateSelect && this.questions.length === 1,
    };
  }

  private get rootEl(): HTMLElement | null {
    return this.presentation.phase === 'mounted' ? this.presentation.rootEl : null;
  }

  render(): void {
    if (this.presentation.phase !== 'pending' || this.state.resolved) return;
    if (this.signal?.aborted || !this.questions.length) {
      this.#handleResolve(null);
      return;
    }
    const rootEl = this.presentation.container.createDiv({
      cls: 'claudian-ask-question-inline', attr: { role: 'region', 'aria-label': this.config.title },
    });
    const titleEl = rootEl.createDiv({ cls: 'claudian-ask-inline-title' });
    const picker = this.config.actionPicker;
    if (picker) {
      rootEl.addClass('claudian-ask-question-inline--picker');
      setIcon(titleEl.createSpan({ cls: 'claudian-ask-picker-icon', attr: { 'aria-hidden': 'true' } }), picker.icon);
      const headingEl = titleEl.createDiv({ cls: 'claudian-ask-picker-heading' });
      headingEl.createDiv({ cls: 'claudian-ask-picker-title', text: this.config.title });
      // The single question is the picker's subtitle, shown beside the icon rather than above the list.
      const question = this.questions[0].question;
      if (question) headingEl.createDiv({ cls: 'claudian-ask-picker-subtitle', text: question });
      const closeEl = titleEl.createEl('button', { cls: 'claudian-ask-picker-close', attr: { type: 'button', 'aria-label': t('common.cancel') } });
      setIcon(closeEl, 'x');
      closeEl.addEventListener('click', () => this.#handleResolve(null));
    } else {
      titleEl.setText(this.config.title);
    }

    rootEl.toggleClass('claudian-ask-question-inline--actions', this.config.immediateSelect && !picker);

    if (this.config.headerEl) {
      rootEl.appendChild(this.config.headerEl);
    }

    // Immediate-select (approval) options keep the provider's native order, often allow-first, so
    // nothing is active until the user picks one; a stray Enter after the panel takes focus does nothing.
    if (this.config.immediateSelect) this.focusedItemIndex = NO_FOCUSED_ITEM;

    for (let i = 0; i < this.questions.length; i++) {
      if (!this.state.answers.has(i)) this.state.answers.set(i, new Set());
      if (!this.state.customInputs.has(i)) this.state.customInputs.set(i, '');
    }

    this.presentation = {
      phase: 'mounted',
      rootEl,
      focusFrame: scheduleAnimationFrame(() => {
        if (this.state.resolved || this.rootEl !== rootEl || rootEl.hidden) return;
        rootEl.focus();
        rootEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }, rootEl.ownerDocument.defaultView),
      tabBar: this.config.immediateSelect ? null : rootEl.createDiv({ cls: 'claudian-ask-tab-bar' }),
      contentArea: rootEl.createDiv({ cls: 'claudian-ask-content' }),
      tabElements: [],
      currentItems: [],
    };
    if (this.config.timeout) this.presentation.timeout = mountInteractionTimeout(this.config.timeout, rootEl, titleEl);
    this.#renderTabBar();
    this.#renderTabContent();
    if (picker) this.#renderKeyHints(picker);

    rootEl.setAttribute('tabindex', '0');
    rootEl.addEventListener('keydown', this.boundKeyDown);
    this.signal?.addEventListener('abort', this.onAbort, { once: true });
    playEntrance(rootEl, 6);
  }

  holdTimeout(): void {
    if (this.presentation.phase === 'mounted') this.presentation.timeout?.hold();
  }

  setVisible(visible: boolean): void {
    if (this.rootEl) this.rootEl.hidden = !visible;
  }

  /** Drops only this view. The request, drafts and submission continue in session state. */
  disposePresentation(): void {
    const previous = this.presentation;
    this.presentation = { phase: 'detached' };
    if (previous.phase !== 'mounted') return;
    previous.timeout?.dispose();
    previous.focusFrame.cancel();
    previous.rootEl.removeEventListener('keydown', this.boundKeyDown);
    this.signal?.removeEventListener('abort', this.onAbort);
    previous.rootEl.remove();
  }

  refresh(): void {
    if (!this.rootEl || this.state.resolved) return;
    this.rootEl.setAttribute('aria-busy', String(this.state.submitting));
    this.#renderTabBar();
    this.#renderTabContent();
  }

  destroy(): void {
    this.#handleResolve(null);
  }

  #renderTabBar(): void {
    if (this.presentation.phase !== 'mounted') return;
    const { tabBar, tabElements } = this.presentation;
    if (!tabBar) return;
    tabBar.empty();
    tabElements.length = 0;

    for (let idx = 0; idx < this.questions.length; idx++) {
      const answered = this.#isQuestionAnswered(idx);
      const tab = tabBar.createEl('button', { cls: 'claudian-ask-tab', attr: { type: 'button', 'aria-label': this.questions[idx].header ?? `Q${idx + 1}` } });
      tab.disabled = this.state.submitting;
      tab.createSpan({ text: answered ? CHECK_GLYPH : '', cls: 'claudian-ask-tab-step', attr: { 'aria-hidden': 'true' } });
      tab.createSpan({ text: this.questions[idx].header, cls: 'claudian-ask-tab-label' });

      if (idx === this.state.activeTabIndex) tab.addClass('is-active');
      if (answered) tab.addClass('is-answered');
      tab.addEventListener('click', () => this.#switchTab(idx));
      tabElements.push(tab);
    }

    const allAnswered = this.questions.every((_, i) => this.#isQuestionAnswered(i));
    const submitTab = tabBar.createEl('button', { cls: 'claudian-ask-tab claudian-ask-tab--submit', attr: { type: 'button', 'aria-label': t('chat.questions.submit') } });
    submitTab.disabled = this.state.submitting;
    submitTab.createSpan({ text: t('chat.questions.submit'), cls: 'claudian-ask-tab-label' });
    if (allAnswered) submitTab.addClass('is-ready');
    if (this.state.activeTabIndex === this.questions.length) submitTab.addClass('is-active');
    submitTab.addEventListener('click', () => this.#switchTab(this.questions.length));
    tabElements.push(submitTab);
  }

  #isQuestionAnswered(idx: number): boolean {
    return this.state.answers.get(idx)!.size > 0 || this.state.customInputs.get(idx)!.trim().length > 0;
  }

  #switchTab(index: number): void {
    if (!this.state.acceptsAnswer) return;
    const clamped = Math.max(0, Math.min(index, this.questions.length));
    if (clamped === this.state.activeTabIndex) return;
    this.state.activeTabIndex = clamped;
    this.focusedItemIndex = 0;
    if (!this.config.immediateSelect) {
      this.#renderTabBar();
    }
    this.#renderTabContent();
    this.rootEl?.focus();
  }

  #renderTabContent(): void {
    if (this.presentation.phase !== 'mounted') return;
    const { contentArea, currentItems } = this.presentation;
    contentArea.empty();
    currentItems.length = 0;

    if (this.state.activeTabIndex < this.questions.length) {
      this.#renderQuestionTab(this.state.activeTabIndex);
    } else {
      this.#renderSubmitTab();
    }
    currentItems.forEach((item, index) => {
      item.addEventListener('focusin', () => {
        this.focusedItemIndex = index;
        this.#updateFocusIndicator();
      });
    });
  }

  #renderQuestionTab(idx: number): void {
    if (this.presentation.phase !== 'mounted') return;
    const { contentArea, currentItems } = this.presentation;
    const q = this.questions[idx];
    const isMulti = q.multiSelect;
    const selected = this.state.answers.get(idx)!;

    if (!this.config.actionPicker) {
      contentArea.createDiv({
        text: q.question,
        cls: 'claudian-ask-question-text',
      });
    }

    const detailId = q.detail ? `claudian-ask-detail-${++descriptionSequence}` : undefined;
    if (detailId) contentArea.createDiv({ cls: 'claudian-ask-question-detail', text: q.detail, attr: { id: detailId } });

    const listEl = contentArea.createDiv({ cls: 'claudian-ask-list' });

    for (let optIdx = 0; optIdx < q.options.length; optIdx++) {
      const option = q.options[optIdx];
      const isFocused = optIdx === this.focusedItemIndex;
      const optionValue = askOptionValue(option);
      const isSelected = selected.has(optionValue);

      const row = listEl.createEl('button', { cls: 'claudian-ask-item', attr: { type: 'button', 'aria-label': option.label, 'aria-pressed': String(isSelected) } });
      if (isFocused) row.addClass('is-focused');
      if (isSelected) row.addClass('is-selected');

      const actionRow = this.config.actionPicker?.rowFor(optionValue);
      if (this.config.actionPicker) {
        setIcon(row.createSpan({ cls: 'claudian-ask-action-icon', attr: { 'aria-hidden': 'true' } }), actionRow?.icon ?? 'circle');
      } else if (!this.config.immediateSelect) {
        this.#renderIndicator(row, isMulti, isSelected);
      }

      const labelBlock = row.createSpan({ cls: 'claudian-ask-item-content' });
      const labelRow = labelBlock.createSpan({ cls: 'claudian-ask-label-row' });
      labelRow.createSpan({ text: actionRow?.subject ?? option.label, cls: 'claudian-ask-item-label' });
      if (actionRow?.location) {
        // Keeps the path's tail visible when it is cut: the outer span ellipsizes from the start.
        labelRow.createSpan({ cls: 'claudian-ask-action-location', text: actionRow.location });
      }

      if (option.description) {
        // The label replaces the button's content as its name, so the description must be linked to be announced.
        const descriptionId = `claudian-ask-item-desc-${++descriptionSequence}`;
        labelBlock.createSpan({ text: option.description, cls: 'claudian-ask-item-desc', attr: { id: descriptionId } });
        row.setAttribute('aria-describedby', descriptionId);
      }

      row.addEventListener('click', () => {
        this.focusedItemIndex = optIdx;
        this.#updateFocusIndicator();
        this.selectOption(idx, option);
      });

      currentItems.push(row);
    }

    if (this.#canShowCustomInputForQuestion(q)) {
      const customIdx = q.options.length;
      const customFocused = customIdx === this.focusedItemIndex;
      const customText = this.state.customInputs.get(idx) ?? '';
      const hasCustomText = customText.trim().length > 0;

      const customRow = listEl.createDiv({ cls: 'claudian-ask-item claudian-ask-custom-item' });
      if (customFocused) customRow.addClass('is-focused');

      if (hasCustomText) customRow.addClass('is-selected');
      this.#renderIndicator(customRow, isMulti, hasCustomText);

      const inputEl = customRow.createEl('input', {
        cls: 'claudian-ask-custom-text',
        value: customText,
      });
      inputEl.value = customText;
      inputEl.setAttribute('type', q.isSecret ? 'password' : 'text');
      inputEl.setAttribute('aria-label', q.question);
      if (detailId) inputEl.setAttribute('aria-describedby', detailId);
      inputEl.setAttribute('placeholder', q.isSecret ? t('chat.questions.secret') : t('chat.questions.customAnswer'));

      inputEl.addEventListener('input', () => {
        this.state.customInputs.set(idx, inputEl.value);
        const hasText = inputEl.value.trim().length > 0;
        customRow.toggleClass('is-selected', hasText);
        this.#setIndicator(customRow, isMulti, hasText);
        if (!isMulti && inputEl.value.trim()) {
          selected.clear();
          this.#updateOptionVisuals(idx);
        }
        this.#updateTabIndicators();
      });
      customRow.addEventListener('click', () => {
        this.focusedItemIndex = customIdx;
        this.#updateFocusIndicator();
        inputEl.focus();
      });

      currentItems.push(customRow);
    }
  }

  #renderSubmitTab(): void {
    if (this.presentation.phase !== 'mounted') return;
    const { contentArea, currentItems } = this.presentation;
    contentArea.createDiv({
      text: t('chat.questions.review'),
      cls: 'claudian-ask-review-title',
    });

    const reviewEl = contentArea.createDiv({ cls: 'claudian-ask-review' });

    for (let idx = 0; idx < this.questions.length; idx++) {
      const q = this.questions[idx];
      const answerText = this.#getAnswerText(idx);

      const pairEl = reviewEl.createEl('button', { cls: 'claudian-ask-review-pair', attr: { type: 'button', 'aria-label': t('chat.questions.editAnswer', { question: q.question }) } });
      pairEl.disabled = this.state.submitting;
      const bodyEl = pairEl.createSpan({ cls: 'claudian-ask-review-body' });
      bodyEl.createSpan({ text: q.question, cls: 'claudian-ask-review-q-text' });
      bodyEl.createSpan({
        text: answerText || t('chat.questions.notAnswered'),
        cls: answerText ? 'claudian-ask-review-a-text' : 'claudian-ask-review-empty',
      });
      pairEl.addEventListener('click', () => this.#switchTab(idx));
    }

    contentArea.createDiv({
      text: t('chat.questions.ready'),
      cls: 'claudian-ask-review-prompt',
    });

    const actionsEl = contentArea.createDiv({ cls: 'claudian-ask-actions' });
    const allAnswered = this.questions.every((_, i) => this.#isQuestionAnswered(i));

    const submitRow = actionsEl.createEl('button', { cls: 'claudian-ask-item claudian-ask-action claudian-ask-action--primary', attr: { type: 'button', 'aria-label': this.state.submitting ? t('chat.questions.sending') : t('chat.questions.submitAnswers') } });
    submitRow.disabled = this.state.submitting || !allAnswered;
    if (this.focusedItemIndex === 0) submitRow.addClass('is-focused');
    if (!allAnswered) submitRow.addClass('is-disabled');
    submitRow.createSpan({ text: this.state.submitting ? t('chat.questions.sending') : t('chat.questions.submitAnswers'), cls: 'claudian-ask-item-label' });
    submitRow.addEventListener('click', () => {
      this.focusedItemIndex = 0;
      this.#updateFocusIndicator();
      this.handleSubmit();
    });
    currentItems.push(submitRow);

    const cancelRow = actionsEl.createEl('button', { cls: 'claudian-ask-item claudian-ask-action', attr: { type: 'button', 'aria-label': t('common.cancel') } });
    cancelRow.disabled = this.state.submitting;
    if (this.focusedItemIndex === 1) cancelRow.addClass('is-focused');
    cancelRow.createSpan({ text: t('common.cancel'), cls: 'claudian-ask-item-label' });
    cancelRow.addEventListener('click', () => {
      if (this.state.submitting) return;
      this.focusedItemIndex = 1;
      this.#handleResolve(null);
    });
    currentItems.push(cancelRow);
    const { phase } = this.state;
    if (phase.kind === 'failed') {
      contentArea.createDiv({ text: phase.error, cls: 'claudian-ask-error', attr: { role: 'alert' } });
    }
  }

  #getAnswerText(idx: number): string {
    if (this.questions[idx].isSecret && this.#isQuestionAnswered(idx)) return '••••••••';
    const selected = this.#getSelectedLabels(idx);
    const custom = this.state.customInputs.get(idx)!;
    const parts: string[] = [];
    if (selected.length > 0) parts.push(selected.join(', '));
    if (custom.trim()) parts.push(custom.trim());
    return parts.join(', ');
  }

  private selectOption(qIdx: number, option: AskUserQuestionOption): void {
    if (!this.state.acceptsAnswer) return;
    const q = this.questions[qIdx];
    const selected = this.state.answers.get(qIdx)!;
    const isMulti = q.multiSelect;
    const optionValue = askOptionValue(option);

    if (isMulti) {
      if (selected.has(optionValue)) {
        selected.delete(optionValue);
      } else {
        selected.add(optionValue);
      }
    } else {
      selected.clear();
      selected.add(optionValue);
      this.state.customInputs.set(qIdx, '');
    }

    this.#updateOptionVisuals(qIdx);

    if (this.config.immediateSelect) {
      const key = q.id ?? q.question;
      const result: Record<string, string> = {};
      Object.defineProperty(result, key, { value: optionValue, enumerable: true, writable: true, configurable: true });
      this.#handleResolve(result);
      return;
    }

    this.#updateTabIndicators();

    if (!isMulti) {
      this.#switchTab(this.state.activeTabIndex + 1);
    }
  }

  /** Static hints; the rows and close button are the accessible controls. */
  #renderKeyHints(picker: InlineActionPicker): void {
    if (this.presentation.phase !== 'mounted') return;
    const footerEl = this.presentation.rootEl.createDiv({ cls: 'claudian-ask-picker-hints', attr: { 'aria-hidden': 'true' } });
    for (const [keys, label] of [[['↑', '↓'], t('chat.approval.review.selectHint')], [['↵'], picker.chooseHint], [['esc'], t('chat.approval.review.cancelHint')]] as const) {
      const hint = footerEl.createSpan({ cls: 'claudian-ask-picker-hint' });
      for (const key of keys) hint.createEl('kbd', { text: key });
      hint.createSpan({ text: label });
    }
  }

  /** Leading marker: a radio for single-select, a checkbox for multi-select. */
  #renderIndicator(parent: HTMLElement, isMulti: boolean, checked: boolean): void {
    parent.createSpan({
      cls: `${isMulti ? 'claudian-ask-check' : 'claudian-ask-radio'}${checked ? ' is-checked' : ''}`,
      attr: { 'aria-hidden': 'true' },
    });
  }

  #setIndicator(parent: HTMLElement, isMulti: boolean, checked: boolean): void {
    const indicator = parent.querySelector(isMulti ? '.claudian-ask-check' : '.claudian-ask-radio');
    if (!indicator) return;
    indicator.toggleClass('is-checked', checked);
  }

  #updateOptionVisuals(qIdx: number): void {
    if (this.presentation.phase !== 'mounted') return;
    const { currentItems } = this.presentation;
    const q = this.questions[qIdx];
    const selected = this.state.answers.get(qIdx)!;
    const isMulti = q.multiSelect;

    for (let i = 0; i < q.options.length; i++) {
      const item = currentItems[i];
      const isSelected = selected.has(askOptionValue(q.options[i]));

      item.toggleClass('is-selected', isSelected);
      item.setAttribute('aria-pressed', String(isSelected));
      this.#setIndicator(item, isMulti, isSelected);
    }

    if (!isMulti && this.#canShowCustomInputForQuestion(q)) {
      const customRow = currentItems[q.options.length];
      const hasCustomText = this.state.customInputs.get(qIdx)!.trim().length > 0;
      if (customRow) {
        customRow.toggleClass('is-selected', hasCustomText);
        this.#setIndicator(customRow, false, hasCustomText);
      }
    }
  }

  #updateFocusIndicator(): void {
    if (this.presentation.phase !== 'mounted') return;
    const { currentItems } = this.presentation;
    for (let i = 0; i < currentItems.length; i++) {
      const item = currentItems[i];
      if (i === this.focusedItemIndex) {
        item.addClass('is-focused');
        item.scrollIntoView({ block: 'nearest' });
      } else {
        item.removeClass('is-focused');
      }
    }
  }

  #updateTabIndicators(): void {
    if (this.presentation.phase !== 'mounted') return;
    const { tabElements } = this.presentation;
    for (let idx = 0; idx < this.questions.length; idx++) {
      const tab = tabElements[idx];
      const step = tab.querySelector('.claudian-ask-tab-step');
      const answered = this.#isQuestionAnswered(idx);
      tab.toggleClass('is-answered', answered);
      if (step) step.textContent = answered ? CHECK_GLYPH : '';
    }
    const submitTab = tabElements[this.questions.length];
    if (submitTab) {
      submitTab.toggleClass('is-ready', this.questions.every((_, i) => this.#isQuestionAnswered(i)));
    }
  }

  #handleNavigationKey(e: KeyboardEvent, maxFocusIndex: number): boolean {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        this.focusedItemIndex = Math.min(this.focusedItemIndex + 1, maxFocusIndex);
        this.#updateFocusIndicator();
        this.rootEl?.focus();
        return true;
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        this.focusedItemIndex = Math.max(this.focusedItemIndex - 1, 0);
        this.#updateFocusIndicator();
        this.rootEl?.focus();
        return true;
      case 'ArrowLeft':
        if (this.config.immediateSelect) return false;
        e.preventDefault();
        e.stopPropagation();
        this.#switchTab(this.state.activeTabIndex - 1);
        return true;
      case 'Tab':
        if (this.config.immediateSelect) return false;
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          this.#switchTab(this.state.activeTabIndex - 1);
        } else {
          this.#switchTab(this.state.activeTabIndex + 1);
        }
        return true;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        this.#handleResolve(null);
        return true;
      default:
        return false;
    }
  }

  #handleKeyDown(e: KeyboardEvent): void {
    if (e.isComposing || this.presentation.phase !== 'mounted') return;
    const { rootEl, currentItems } = this.presentation;
    if (this.state.submitting) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // Native buttons own Enter/Space; the panel owns its arrow-key selection.
    if ((e.key === 'Enter' || e.key === ' ') && (e.target as HTMLElement | null)?.closest?.('button')) return;

    const focused = rootEl.ownerDocument.activeElement;
    if (focused?.matches('.claudian-ask-custom-text') && rootEl.contains(focused)) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        (focused as HTMLElement).blur();
        this.rootEl?.focus();
        return;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        (focused as HTMLElement).blur();
        if (e.key === 'Tab' && e.shiftKey) {
          this.#switchTab(this.state.activeTabIndex - 1);
        } else {
          this.#switchTab(this.state.activeTabIndex + 1);
        }
        return;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        (focused as HTMLElement).blur();
        const q = this.questions[this.state.activeTabIndex];
        const maxIdx = this.#canShowCustomInputForQuestion(q) ? q.options.length : q.options.length - 1;
        if (e.key === 'ArrowUp') {
          this.focusedItemIndex = Math.max(this.focusedItemIndex - 1, 0);
        } else {
          this.focusedItemIndex = Math.min(this.focusedItemIndex + 1, maxIdx);
        }
        this.#updateFocusIndicator();
        this.rootEl?.focus();
        return;
      }
      return;
    }

    if (this.config.immediateSelect) {
      const q = this.questions[this.state.activeTabIndex];
      const maxIdx = q.options.length - 1;
      if (this.#handleNavigationKey(e, maxIdx)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (this.focusedItemIndex !== NO_FOCUSED_ITEM && this.focusedItemIndex <= maxIdx) {
          this.selectOption(this.state.activeTabIndex, q.options[this.focusedItemIndex]);
        }
      }
      return;
    }

    const isSubmitTab = this.state.activeTabIndex === this.questions.length;
    const q = this.questions[this.state.activeTabIndex];
    const maxFocusIndex = isSubmitTab
      ? 1
      : (this.#canShowCustomInputForQuestion(q) ? q.options.length : q.options.length - 1);

    if (this.#handleNavigationKey(e, maxFocusIndex)) return;

    if (isSubmitTab) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (this.focusedItemIndex === 0) this.handleSubmit();
        else this.#handleResolve(null);
      }
      return;
    }

    // Question tab: ArrowRight and Enter
    switch (e.key) {
      case 'ArrowRight':
        e.preventDefault();
        e.stopPropagation();
        this.#switchTab(this.state.activeTabIndex + 1);
        break;
      case 'Enter':
        e.preventDefault();
        e.stopPropagation();
        if (this.focusedItemIndex < q.options.length) {
          this.selectOption(this.state.activeTabIndex, q.options[this.focusedItemIndex]);
        } else if (this.#canShowCustomInputForQuestion(q)) {
          const customRow = currentItems[this.focusedItemIndex];
          const input = customRow?.querySelector('.claudian-ask-custom-text') as HTMLInputElement;
          input?.focus();
        }
        break;
    }
  }

  private handleSubmit(): void {
    if (!this.state.acceptsAnswer) return;
    const allAnswered = this.questions.every((_, i) => this.#isQuestionAnswered(i));
    if (!allAnswered) return;

    const result: Record<string, string | string[]> = {};
    for (let i = 0; i < this.questions.length; i++) {
      const question = this.questions[i];
      const key = question.id ?? question.question;
      const selectedValues = [...this.state.answers.get(i)!];
      const customInput = this.state.customInputs.get(i)!.trim();

      if (question.multiSelect) {
        const answers = [...selectedValues];
        if (customInput) {
          answers.push(customInput);
        }
        Object.defineProperty(result, key, { value: answers, enumerable: true, writable: true, configurable: true });
        continue;
      }

      Object.defineProperty(result, key, { value: customInput || selectedValues[0] || '', enumerable: true, writable: true, configurable: true });
    }
    if (this.config.onSubmit) {
      void this.#submitAsync(result);
    } else {
      this.#handleResolve(result);
    }
  }

  async #submitAsync(result: AskUserAnswers): Promise<void> {
    if (!this.state.beginSubmit()) return;
    this.#notifyChange();
    try {
      await this.config.onSubmit!(result);
      this.#handleResolve(result);
    } catch (error) {
      if (this.state.failSubmit(error instanceof Error ? error.message : t('chat.questions.sendFailed'))) this.#notifyChange();
    }
  }

  #notifyChange(): void {
    if (this.state.onChange) this.state.onChange();
    else this.refresh();
  }

  #canShowCustomInputForQuestion(question: AskUserQuestionItem): boolean {
    return this.config.showCustomInput && question.isOther === true;
  }


  #getSelectedLabels(idx: number): string[] {
    const selected = this.state.answers.get(idx)!;
    const question = this.questions[idx];
    return question.options
      .filter(option => selected.has(askOptionValue(option)))
      .map(option => option.label);
  }

  #handleResolve(result: Record<string, string | string[]> | null): void {
    if (this.state.resolve()) {
      this.disposePresentation();
      this.resolveCallback(result);
    }
  }
}
