import { type Keymap, Scope, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

const DRAGGING_CLASS = 'claudian-zen--new-chat-drag';
const CARD_CLASS = 'claudian-zen-new-chat-card';
const DROP_CLASS = 'claudian-zen-new-chat-drop';
const CARD_X_PROPERTY = '--claudian-zen-card-x';
const CARD_Y_PROPERTY = '--claudian-zen-card-y';
// Shorter travel is a click on the line.
const LIFT_DISTANCE = 5;
// The composer touches the line, so a drop counts only after deliberate travel.
const ARM_DISTANCE = 20;

interface Press {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
}

interface Drag extends Press {
  readonly phase: 'dragging';
  readonly cardEl: HTMLElement;
  /** Covers the composer and names the action for the whole drag. */
  readonly dropEl: HTMLElement;
  readonly scope: Scope;
  armed: boolean;
  overComposer: boolean;
}

export interface ZenNewChatDragElements {
  readonly rootEl: HTMLElement;
  /** The preview line: a click opens the transcript, a drag lifts it. */
  readonly lineEl: HTMLElement;
  readonly previewEl: HTMLElement;
  /** Holds the composer, which takes the drop. */
  readonly composerFrameEl: HTMLElement;
}

export interface ZenNewChatDragOptions {
  readonly keymap: Pick<Keymap, 'pushScope' | 'popScope'> | null;
  readonly parentScope: Scope;
  onDrop(): void;
}

/**
 * Dragging the preview line lifts it as a card, and dropping it into the composer starts a new conversation.
 * It is a pointer shortcut; keyboard users have `/new` and the commands.
 */
export class ZenNewChatDrag {
  #state:
    | { readonly phase: 'idle' | 'destroyed' }
    /** A drag ended; the click the browser may send for its release must not open the transcript. */
    | { readonly phase: 'released' }
    | ({ readonly phase: 'pressed' } & Press)
    | Drag = { phase: 'idle' };

  constructor(
    private readonly elements: ZenNewChatDragElements,
    private readonly options: ZenNewChatDragOptions,
  ) {
    const { lineEl } = elements;
    lineEl.addEventListener('pointerdown', this.#handlePointerDown);
    lineEl.addEventListener('click', this.#handleClick, true);
  }

  /** Puts the line back without starting a conversation. */
  cancel(): void {
    const { phase } = this.#state;
    if (phase === 'pressed' || phase === 'dragging') this.#end();
  }

  destroy(): void {
    this.cancel();
    this.#state = { phase: 'destroyed' };
    const { lineEl } = this.elements;
    lineEl.removeEventListener('pointerdown', this.#handlePointerDown);
    lineEl.removeEventListener('click', this.#handleClick, true);
  }

  readonly #handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || (this.#state.phase !== 'idle' && this.#state.phase !== 'released')) return;
    this.#state = {
      phase: 'pressed', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
    };
    const doc = this.elements.lineEl.ownerDocument;
    doc.addEventListener('pointermove', this.#handlePointerMove);
    doc.addEventListener('pointerup', this.#handlePointerUp);
    doc.addEventListener('pointercancel', this.#handlePointerCancel);
  };

  readonly #handlePointerMove = (event: PointerEvent): void => {
    if (this.#state.phase !== 'pressed' && this.#state.phase !== 'dragging') return;
    if (event.pointerId !== this.#state.pointerId) return;
    if (this.#state.phase === 'pressed') {
      if (travel(this.#state, event) < LIFT_DISTANCE) return;
      this.#lift(this.#state);
    }
    if (this.#state.phase === 'dragging') this.#follow(this.#state, event);
  };

  readonly #handlePointerUp = (event: PointerEvent): void => {
    const state = this.#state;
    if ((state.phase !== 'pressed' && state.phase !== 'dragging') || event.pointerId !== state.pointerId) return;
    // The composer can resize under a still pointer, such as when a queued follow-up starts.
    if (state.phase === 'dragging') this.#follow(state, event);
    this.#end();
    if (state.phase === 'dragging' && state.overComposer) this.options.onDrop();
  };

  readonly #handlePointerCancel = (event: PointerEvent): void => {
    if ('pointerId' in this.#state && event.pointerId === this.#state.pointerId) this.cancel();
  };

  readonly #handleClick = (event: MouseEvent): void => {
    if (this.#state.phase !== 'released') return;
    this.#state = { phase: 'idle' };
    // Keyboard activation reports no click count and is never a drag's release.
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  #lift({ pointerId, startX, startY }: Press): void {
    const { rootEl, lineEl, previewEl, composerFrameEl } = this.elements;
    // Keep receiving moves and the release when the pointer crosses a widget iframe.
    lineEl.setPointerCapture(pointerId);
    const cardEl = rootEl.createDiv({ cls: CARD_CLASS, attr: { 'aria-hidden': 'true' } });
    cardEl.createSpan({ cls: `${CARD_CLASS}-text`, text: previewEl.textContent ?? '' });
    const dropEl = composerFrameEl.createDiv({ cls: DROP_CLASS, attr: { 'aria-hidden': 'true' } });
    setIcon(dropEl.createSpan({ cls: `${DROP_CLASS}-icon` }), 'square-pen');
    dropEl.createSpan({ text: t('chat.tabNavigation.newConversation') });
    rootEl.addClass(DRAGGING_CLASS);
    // The view's Escape would stop the running turn.
    const scope = new Scope(this.options.parentScope);
    scope.register([], 'Escape', () => {
      this.cancel();
      return false;
    });
    this.options.keymap?.pushScope(scope);
    this.#state = {
      phase: 'dragging', pointerId, startX, startY, cardEl, dropEl, scope, armed: false, overComposer: false,
    };
  }

  #follow(drag: Drag, event: PointerEvent): void {
    const { cardEl, dropEl } = drag;
    const rootRect = this.elements.rootEl.getBoundingClientRect();
    cardEl.style.setProperty(CARD_X_PROPERTY, `${Math.round(event.clientX - rootRect.left)}px`);
    cardEl.style.setProperty(CARD_Y_PROPERTY, `${Math.round(event.clientY - rootRect.top)}px`);
    drag.armed ||= travel(drag, event) >= ARM_DISTANCE;
    const rect = this.elements.composerFrameEl.getBoundingClientRect();
    drag.overComposer = drag.armed
      && event.clientX >= rect.left && event.clientX <= rect.right
      && event.clientY >= rect.top && event.clientY <= rect.bottom;
    cardEl.toggleClass(`${CARD_CLASS}--over`, drag.overComposer);
    dropEl.toggleClass(`${DROP_CLASS}--active`, drag.overComposer);
  }

  #end(): void {
    const state = this.#state;
    const doc = this.elements.lineEl.ownerDocument;
    doc.removeEventListener('pointermove', this.#handlePointerMove);
    doc.removeEventListener('pointerup', this.#handlePointerUp);
    doc.removeEventListener('pointercancel', this.#handlePointerCancel);
    this.#state = { phase: state.phase === 'dragging' ? 'released' : 'idle' };
    if (state.phase !== 'dragging') return;
    this.options.keymap?.popScope(state.scope);
    state.cardEl.remove();
    state.dropEl.remove();
    this.elements.rootEl.removeClass(DRAGGING_CLASS);
  }
}

function travel(press: Press, event: PointerEvent): number {
  return Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
}
