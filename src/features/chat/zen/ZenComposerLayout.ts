import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';

const STACKED_CLASS = 'claudian-zen-composer--stacked';
const NO_INPUT_ROW_CLASS = 'claudian-zen-composer-frame--no-input-row';
// Room the stylesheet keeps at the input row's leading edge for the session history control.
const LEAD_PROPERTY = '--claudian-zen-composer-lead';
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
 * It also marks the frame while a prompt replaces the input row, so controls laid
 * over that row step aside. It only toggles classes on zen-owned elements; the
 * moved composer is untouched.
 */
export class ZenComposerLayout {
  #state:
    | { phase: 'idle' | 'destroyed' }
    | { phase: 'scheduled'; frame: ScheduledAnimationFrame } = { phase: 'idle' };
  // The two observer APIs are available independently in the host window.
  #resizeObserver: ResizeObserver | null = null;
  #mutationObserver: MutationObserver | null = null;

  constructor(private readonly slotEl: HTMLElement, private readonly frameEl: HTMLElement) {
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
        if (records.some(record => record.target !== slotEl)) this.#schedule();
      });
      this.#mutationObserver.observe(slotEl, {
        attributes: true,
        attributeFilter: ['class'],
        characterData: true,
        childList: true,
        subtree: true,
      });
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
    this.slotEl.removeClass(STACKED_CLASS);
    this.frameEl.removeClass(NO_INPUT_ROW_CLASS);
  }

  #schedule(): void {
    if (this.#state.phase !== 'idle') return;
    const frame = scheduleAnimationFrame(() => this.#refresh(), this.slotEl.ownerDocument.defaultView);
    this.#state = { phase: 'scheduled', frame };
  }

  #refresh(): void {
    if (this.#state.phase === 'destroyed') return;
    this.#state = { phase: 'idle' };
    // Main prompts hide the composer's input container; an expanded side chat's prompts mark the composer.
    const composerEl = this.slotEl.querySelector<HTMLElement>('.claudian-input-composer');
    const inputContainerEl = composerEl?.querySelector<HTMLElement>(':scope > .claudian-input-container');
    this.frameEl.toggleClass(NO_INPUT_ROW_CLASS, !composerEl || !inputContainerEl
      || inputContainerEl.hasClass('claudian-hidden') || composerEl.hasClass('claudian-side-chat-prompt'));
    const stacked = this.#shouldStack();
    if (stacked !== null) this.slotEl.toggleClass(STACKED_CLASS, stacked);
  }

  /** Null keeps the current layout when there is nothing laid out to measure. */
  #shouldStack(): boolean | null {
    const wrapperEl = this.slotEl.querySelector<HTMLElement>('.claudian-input-wrapper');
    const editorEl = wrapperEl?.querySelector<HTMLElement>(':scope > .claudian-composer-editor');
    const toolbarEl = wrapperEl?.querySelector<HTMLElement>(':scope > .claudian-input-toolbar');
    if (!wrapperEl || !editorEl || !toolbarEl) return false;
    // Attachments share the controls' row, which then sits below the input.
    if (wrapperEl.querySelector(':scope > .claudian-context-row.has-content')) return true;

    const view = this.slotEl.ownerDocument.defaultView;
    const style = view?.getComputedStyle(wrapperEl);
    // The leading room applies only beside the controls, so both layouts measure against it alike.
    const lead = pixels(view?.getComputedStyle(this.slotEl).getPropertyValue(LEAD_PROPERTY));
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
    const view = this.slotEl.ownerDocument.defaultView;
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
