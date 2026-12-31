import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import type { ZenModeSlots } from '@/features/chat/zen/types';

const STACKED_CLASS = 'claudian-zen-composer--stacked';
// Shows the Mail button and keeps room for it beside history.
const MAIL_CLASS = 'claudian-zen-sessions-slot--mail';
// Room the stylesheet keeps at the input row's leading edge for the session controls.
const LEAD_PROPERTY = '--claudian-zen-composer-lead';
// Distance from the frame's bottom edge to the controls row's vertical center.
const SESSIONS_CENTER_PROPERTY = '--claudian-zen-sessions-center';
// Leading offset of the inner input wrapper inside the frame (e.g. expanded side chat border + padding).
const SESSIONS_START_PROPERTY = '--claudian-zen-sessions-start';
// Room kept between the typed text and the controls before they move to their own row.
const CONTROL_CLEARANCE = 16;

interface MeasuredLine {
  readonly width: number;
  readonly height: number;
  readonly lineHeight: number;
  readonly inset: number;
}

/**
 * Keeps the zen composer's controls on the input row until the typed text would
 * reach them, then gives the text the whole row and the controls a row below.
 * ClaudianView owns this layout while zen hosts the composer. The view reports
 * when a prompt replaces the input row so the layout can hide history and close its menu.
 * Mail shows beside history only while some is unread or its list is open.
 */
export class ZenComposerLayout {
  #state:
    | { phase: 'idle' | 'destroyed' }
    | { phase: 'scheduled'; frame: ScheduledAnimationFrame } = { phase: 'idle' };
  // The two observer APIs are available independently in the host window.
  #resizeObserver: ResizeObserver | null = null;
  #mutationObserver: MutationObserver | null = null;

  constructor(
    private readonly slots: Pick<ZenModeSlots, 'composerEl' | 'sessionsEl'>,
    private readonly controls: { hasInputRow(): boolean; closeHistoryMenu(): void },
  ) {
    const slotEl = slots.composerEl;
    const ownerWindow = slotEl.ownerDocument.defaultView;
    const ResizeObserverConstructor = ownerWindow?.ResizeObserver;
    if (typeof ResizeObserverConstructor === 'function') {
      this.#resizeObserver = new ResizeObserverConstructor(() => this.#schedule());
      this.#resizeObserver.observe(slotEl);
    }
    const MutationObserverConstructor = ownerWindow?.MutationObserver;
    if (typeof MutationObserverConstructor === 'function') {
      // Typing, draft replacement, editor mounting and control label changes all mutate the slot's subtree.
      this.#mutationObserver = new MutationObserverConstructor((records) => {
        // A tab switch can replace the composer with one already showing a prompt.
        if (records.some(record => record.target !== slotEl || record.type === 'childList')) this.#schedule();
      });
      this.#mutationObserver.observe(slotEl, {
        attributes: true,
        attributeFilter: ['class'],
        characterData: true,
        childList: true,
        subtree: true,
      });
      const mailEl = this.#mailEl;
      if (mailEl) this.#mutationObserver.observe(mailEl, { attributes: true, attributeFilter: ['class', 'aria-expanded'] });
    }
    this.#schedule();
  }

  destroy(): void {
    if (this.#state.phase === 'destroyed') return;
    if (this.#state.phase === 'scheduled') cancelScheduledAnimationFrame(this.#state.frame);
    this.#state = { phase: 'destroyed' };
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    this.#mutationObserver?.disconnect();
    this.#mutationObserver = null;
    this.slots.composerEl.removeClass(STACKED_CLASS);
    this.slots.sessionsEl.hidden = false;
    this.slots.sessionsEl.removeClass(MAIL_CLASS);
    this.slots.sessionsEl.style.removeProperty(SESSIONS_CENTER_PROPERTY);
    this.slots.sessionsEl.style.removeProperty(SESSIONS_START_PROPERTY);
  }

  #schedule(): void {
    if (this.#state.phase !== 'idle') return;
    const frame = scheduleAnimationFrame(() => this.#refresh(), this.slots.composerEl.ownerDocument.defaultView);
    this.#state = { phase: 'scheduled', frame };
  }

  #refresh(): void {
    if (this.#state.phase === 'destroyed') return;
    this.#state = { phase: 'idle' };
    const { sessionsEl } = this.slots;
    const hideHistory = !this.controls.hasInputRow();
    if (hideHistory !== sessionsEl.hidden) {
      if (hideHistory) this.controls.closeHistoryMenu();
      sessionsEl.hidden = hideHistory;
    }
    // Before measuring, since Mail takes room from the text.
    this.#presentMail();
    const stacked = this.#shouldStack();
    if (stacked !== null) this.slots.composerEl.toggleClass(STACKED_CLASS, stacked);
    this.#alignSessions();
  }

  get #mailEl(): HTMLElement | null {
    return this.slots.sessionsEl.querySelector<HTMLElement>('.claudian-inbox-btn');
  }

  #presentMail(): void {
    const { sessionsEl } = this.slots;
    const mailEl = this.#mailEl;
    const shown = !!mailEl && (mailEl.hasClass('claudian-inbox-unread') || mailEl.getAttribute('aria-expanded') === 'true');
    // Closing the list returns focus to its button, which must not vanish with it.
    if (!shown && mailEl && mailEl === mailEl.ownerDocument.activeElement) {
      sessionsEl.querySelector<HTMLElement>('.claudian-history-btn')?.focus();
    }
    sessionsEl.toggleClass(MAIL_CLASS, shown);
  }

  /** Aligns the lent buttons with the controls row's vertical center and the input wrapper's leading edge. */
  #alignSessions(): void {
    const { composerEl, sessionsEl } = this.slots;
    if (sessionsEl.hidden) return;
    const frameEl = composerEl.parentElement;
    const wrapperEl = composerEl.querySelector<HTMLElement>('.claudian-input-wrapper');
    const toolbarEl = wrapperEl?.querySelector<HTMLElement>(':scope > .claudian-input-toolbar');
    const frameRect = frameEl?.getBoundingClientRect();
    const toolbarRect = toolbarEl?.getBoundingClientRect();
    const center = frameRect && toolbarRect && frameRect.height > 0 && toolbarRect.height > 0
      ? frameRect.bottom - (toolbarRect.top + toolbarRect.height / 2)
      : Number.NaN;
    if (Number.isFinite(center)) sessionsEl.style.setProperty(SESSIONS_CENTER_PROPERTY, `${Math.max(0, center)}px`);
    else sessionsEl.style.removeProperty(SESSIONS_CENTER_PROPERTY);

    const wrapperRect = wrapperEl?.getBoundingClientRect();
    const isRtl = frameEl ? frameEl.ownerDocument.defaultView?.getComputedStyle(frameEl).direction === 'rtl' : false;
    const start = frameRect && wrapperRect && frameRect.width > 0 && wrapperRect.width > 0
      ? (isRtl ? frameRect.right - wrapperRect.right : wrapperRect.left - frameRect.left)
      : Number.NaN;
    if (Number.isFinite(start) && start > 0) sessionsEl.style.setProperty(SESSIONS_START_PROPERTY, `${start}px`);
    else sessionsEl.style.removeProperty(SESSIONS_START_PROPERTY);
  }

  /** Null keeps the current layout when there is nothing laid out to measure. */
  #shouldStack(): boolean | null {
    const wrapperEl = this.slots.composerEl.querySelector<HTMLElement>('.claudian-input-wrapper');
    const editorEl = wrapperEl?.querySelector<HTMLElement>(':scope > .claudian-composer-editor');
    const toolbarEl = wrapperEl?.querySelector<HTMLElement>(':scope > .claudian-input-toolbar');
    if (!wrapperEl || !editorEl || !toolbarEl) return false;
    // Attachments share the controls' row, which then sits below the input.
    if (wrapperEl.querySelector(':scope > .claudian-context-row.has-content')) return true;

    const view = this.slots.composerEl.ownerDocument.defaultView;
    const style = view?.getComputedStyle(wrapperEl);
    // The leading room applies only beside the controls, so both layouts measure against it alike.
    const lead = pixels(view?.getComputedStyle(this.slots.composerEl).getPropertyValue(LEAD_PROPERTY));
    const innerWidth = wrapperEl.clientWidth - pixels(style?.paddingLeft) - pixels(style?.paddingRight) - lead;
    if (innerWidth <= 0) return null;

    const line = this.#measureLine(editorEl);
    if (line === 'multiple') return true;
    if (line === null) return false;
    // Text that already wraps beside the controls needs the whole row.
    if (Number.isFinite(line.lineHeight) && line.height > line.lineHeight * 1.5) return true;
    // Measured against the single-row width, so both layouts reach the same decision.
    const available = innerWidth - toolbarEl.getBoundingClientRect().width - line.inset - CONTROL_CLEARANCE;
    return line.width > available;
  }

  #measureLine(editorEl: HTMLElement): MeasuredLine | 'multiple' | null {
    const view = this.slots.composerEl.ownerDocument.defaultView;
    const contentEl = editorEl.querySelector<HTMLElement>('.cm-content');
    // Before its first focus, the composer shows the draft as plain text.
    if (!contentEl) {
      const text = editorEl.textContent ?? '';
      if (!text) return null;
      if (text.includes('\n')) return 'multiple';
      return { ...this.#measureContents(editorEl), lineHeight: lineHeightOf(view?.getComputedStyle(editorEl)), inset: 0 };
    }

    const lines = contentEl.querySelectorAll<HTMLElement>(':scope > .cm-line');
    if (lines.length > 1) return 'multiple';
    const lineEl = lines[0];
    // The placeholder is truncated in place and never moves the controls.
    if (!lineEl || lineEl.querySelector('.cm-placeholder')) return null;
    const style = view?.getComputedStyle(lineEl);
    return {
      ...this.#measureContents(lineEl),
      lineHeight: lineHeightOf(style),
      inset: pixels(style?.paddingLeft) + pixels(style?.paddingRight),
    };
  }

  #measureContents(el: HTMLElement): { width: number; height: number } {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }
}

export function pixels(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function lineHeightOf(style: CSSStyleDeclaration | undefined): number {
  return Number.parseFloat(style?.lineHeight ?? '');
}
