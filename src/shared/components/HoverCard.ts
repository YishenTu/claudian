type RenderCard = (cardEl: HTMLElement) => void;

interface OpenCard {
  readonly target: HTMLElement;
  readonly dispose: () => void;
  cancelClose?: () => void;
}

const OPEN_DELAY_MS = 250;
const CLOSE_DELAY_MS = 150;
const GAP_PX = 6;
const VIEWPORT_MARGIN_PX = 8;

let sequence = 0;

/** One preview card at a time, describing whichever attached target is hovered or keyboard-focused. */
export class HoverCard {
  #open: OpenCard | null = null;
  #cancelPending: (() => void) | null = null;

  /**
   * The listeners live as long as `target`. Whoever removes it or moves it to another window closes
   * the card, and so does the owner of Escape, which Obsidian's keymap sees before `target` does.
   */
  attach(target: HTMLElement, render: RenderCard): void {
    const open = (): void => {
      this.#cancelPending?.();
      const view = target.ownerDocument.defaultView;
      if (!view) return;
      const timer = view.setTimeout(() => this.#show(target, render), OPEN_DELAY_MS);
      this.#cancelPending = () => {
        view.clearTimeout(timer);
        this.#cancelPending = null;
      };
    };
    target.addEventListener('mouseenter', () => {
      if (this.#open?.target === target) this.#keepOpen();
      // The browser also reports an enter when a closing dialog uncovers the target under a resting pointer.
      else target.addEventListener('mousemove', open, { once: true });
    });
    target.addEventListener('mouseleave', () => {
      target.removeEventListener('mousemove', open);
      this.#cancelPending?.();
      this.#scheduleClose(target);
    });
    target.addEventListener('focus', event => {
      // Focus handed back by a closed dialog or a reactivated window comes from no other control.
      if (event.relatedTarget && target.matches(':focus-visible')) this.#show(target, render);
    });
    target.addEventListener('blur', () => this.#scheduleClose(target));
  }

  #show(target: HTMLElement, render: RenderCard): void {
    if (this.#open?.target === target) {
      this.#keepOpen();
      return;
    }
    this.close();
    const doc = target.ownerDocument;
    const view = doc.defaultView;
    if (!view || !target.isConnected) return;

    const el = doc.body.createDiv({ cls: 'claudian-hover-card', attr: { id: `claudian-hover-card-${++sequence}`, role: 'tooltip' } });
    target.setAttribute('aria-describedby', el.id);
    render(el);
    this.#position(target, el, view);

    const closeOnOutsideChange = (event: Event): void => {
      if (!(event.target instanceof view.Node && el.contains(event.target))) this.close();
    };
    el.addEventListener('mouseenter', () => this.#keepOpen());
    el.addEventListener('mouseleave', () => this.#scheduleClose(target));
    doc.addEventListener('scroll', closeOnOutsideChange, true);
    view.addEventListener('resize', closeOnOutsideChange);
    this.#open = {
      target,
      dispose: () => {
        doc.removeEventListener('scroll', closeOnOutsideChange, true);
        view.removeEventListener('resize', closeOnOutsideChange);
        target.removeAttribute('aria-describedby');
        el.remove();
      },
    };
  }

  /** Returns whether a card was showing. */
  close(): boolean {
    this.#cancelPending?.();
    return this.#removeCard();
  }

  #removeCard(): boolean {
    this.#keepOpen();
    const open = this.#open;
    this.#open = null;
    open?.dispose();
    return open !== null;
  }

  /** Anchored by its near edge, so content that grows while loading extends away from the target. */
  #position(target: HTMLElement, el: HTMLElement, view: Window): void {
    const rect = target.getBoundingClientRect();
    const card = el.getBoundingClientRect();
    const left = Math.max(VIEWPORT_MARGIN_PX, Math.min(rect.left, view.innerWidth - card.width - VIEWPORT_MARGIN_PX));
    el.style.left = `${Math.round(left)}px`;
    if (rect.top >= view.innerHeight - rect.bottom) el.style.bottom = `${Math.round(view.innerHeight - rect.top + GAP_PX)}px`;
    else el.style.top = `${Math.round(rect.bottom + GAP_PX)}px`;
  }

  #scheduleClose(target: HTMLElement): void {
    const open = this.#open;
    const view = target.ownerDocument.defaultView;
    if (open?.target !== target || !view) return;
    this.#keepOpen();
    // The pointer may already be waiting on the next target, so its pending card stays.
    const timer = view.setTimeout(() => this.#removeCard(), CLOSE_DELAY_MS);
    open.cancelClose = () => view.clearTimeout(timer);
  }

  #keepOpen(): void {
    this.#open?.cancelClose?.();
  }
}
