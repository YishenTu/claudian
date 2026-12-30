import { type DisplayOption, type DisplayValue, drawDisplayState } from '@/features/settings/displayPictures';

export interface TrackedDisplayOption {
  readonly option: DisplayOption;
  readonly name: string;
  readonly rowEl: HTMLElement;
  /** The states to compare, in order, and which one is in effect; each refresh reads them anew. */
  getStates(): { states: ReadonlyArray<readonly [value: DisplayValue, label: string]>; current: DisplayValue };
}

/**
 * Compares the states of the display option that is pointed at or focused, in pictures above the options. Otherwise it
 * takes no space. Hidden from assistive tech, which has the choices in the rows.
 */
export class DisplayPreview {
  readonly #el: HTMLElement;
  /** What is pictured; none while hidden. The pane's scroll position before and after opening undoes that move. */
  #shown: {
    readonly tracked: TrackedDisplayOption;
    readonly scroll: { readonly before: number; readonly opened: number };
  } | null = null;
  /**
   * What chooses the option. Keyboard focus scrolls rows under a pointer at rest, which then enters and leaves them, so
   * the keyboard keeps the choice until the pointer really moves, even after focus has left the options.
   */
  #driver: 'pointer' | 'focus' = 'pointer';

  /** `paneEl` is the pane that scrolls `parent`. */
  constructor(parent: HTMLElement, private readonly paneEl: HTMLElement) {
    this.#el = parent.createDiv({ cls: 'claudian-display-preview', attr: { 'aria-hidden': 'true' } });
    this.#el.hidden = true;
    this.#el.addEventListener('mousemove', event => this.#noticeMovement(event));
  }

  track(tracked: TrackedDisplayOption): void {
    const { rowEl } = tracked;
    rowEl.addClass('claudian-display-option');
    const point = (): void => { if (this.#driver === 'pointer') this.#show(tracked); };
    rowEl.addEventListener('mouseenter', point);
    rowEl.addEventListener('mousemove', (event) => {
      this.#noticeMovement(event);
      point();
    });
    rowEl.addEventListener('focusin', (event) => {
      this.#driver = (event.target as Element).matches(':focus-visible') ? 'focus' : 'pointer';
      this.#show(tracked);
    });
    rowEl.addEventListener('focusout', event => {
      if ((event.relatedTarget as Element | null)?.closest('.claudian-display-option')) return;
      if (this.#driver === 'focus' || !this.#el.parentElement?.matches(':hover')) this.#hide(true);
    });
  }

  refresh(): void {
    if (this.#shown) this.#draw(this.#shown.tracked);
  }

  /** Stops picturing an option in `containerEl`, which is about to be hidden. */
  dismiss(containerEl: HTMLElement): void {
    if (this.#shown && containerEl.contains(this.#shown.tracked.rowEl)) this.#hide(true);
  }

  #draw(tracked: TrackedDisplayOption): void {
    const { states, current } = tracked.getStates();
    this.#el.empty();
    this.#el.createDiv({ cls: 'claudian-display-preview-name', text: tracked.name });
    const statesEl = this.#el.createDiv({ cls: 'claudian-display-preview-states' });
    for (const [value, label] of states) {
      const stateEl = statesEl.createDiv({ cls: 'claudian-display-preview-state' });
      if (value === current) stateEl.setAttribute('aria-current', 'true');
      drawDisplayState(stateEl, tracked.option, value, value === current);
      stateEl.createDiv({ cls: 'claudian-display-preview-label', text: label });
    }
  }

  #show(tracked: TrackedDisplayOption): void {
    const previous = this.#shown;
    if (previous?.tracked === tracked) return;
    if (!this.#hasRoom()) {
      this.#hide(false);
      return;
    }
    previous?.tracked.rowEl.removeClass('claudian-display-option--active');
    tracked.rowEl.addClass('claudian-display-option--active');
    this.#draw(tracked);
    // Opening measures the pictures, so they are drawn first.
    this.#shown = { tracked, scroll: previous?.scroll ?? this.#open(tracked.rowEl) };
  }

  /** The stylesheet leaves the pictures out of a pane too short for them. */
  #hasRoom(): boolean {
    const { hidden } = this.#el;
    this.#el.hidden = false;
    const hasRoom = this.#el.ownerDocument.defaultView?.getComputedStyle(this.#el).display !== 'none';
    this.#el.hidden = hidden;
    return hasRoom;
  }

  /** Makes room for the pictures. The row stays under the pointer, unless they would cover it. */
  #open(rowEl: HTMLElement): { before: number; opened: number } {
    // The card is framed around the options after they render, and has space of its own that the pointer leaves through.
    this.#el.parentElement?.addEventListener('mouseleave', this.#onMouseLeave);
    const before = this.paneEl.scrollTop;
    const rowTop = rowEl.getBoundingClientRect().top;
    this.#el.hidden = false;
    const uncovered = this.paneEl.getBoundingClientRect().top + this.#el.offsetHeight;
    this.paneEl.scrollTop += rowEl.getBoundingClientRect().top - Math.max(rowTop, uncovered);
    return { before, opened: this.paneEl.scrollTop };
  }

  /** Closes the space. The options return to where they were, or stay in place if the pane was scrolled since. */
  #hide(keepsBelow: boolean): void {
    if (!this.#shown) return;
    const { tracked, scroll } = this.#shown;
    this.#shown = null;
    tracked.rowEl.removeClass('claudian-display-option--active');
    const height = this.#el.offsetHeight;
    const { scrollTop } = this.paneEl;
    this.#el.hidden = true;
    // No height: the window has become too short for the pictures, and the options have already moved.
    if (keepsBelow && height) this.paneEl.scrollTop = scrollTop === scroll.opened ? scroll.before : scrollTop - height;
  }

  #noticeMovement(event: MouseEvent): void {
    if (event.movementX || event.movementY) this.#driver = 'pointer';
  }

  readonly #onMouseLeave = (event: MouseEvent): void => {
    if (this.#driver === 'focus') return;
    // Only what still shows above the pictures can be what the pointer moved on to; it stays under it.
    const { top } = this.#el.getBoundingClientRect();
    this.#hide(event.clientY >= top || top <= this.paneEl.getBoundingClientRect().top);
  };
}
