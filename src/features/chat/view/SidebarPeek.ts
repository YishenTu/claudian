import { bindToOwnerDocument } from '@/features/chat/utils/ownerDocument';

/** The pointer rests on the edge this long before the sidebar opens, so crossing it does nothing. */
const OPEN_DELAY_MS = 150;
/** Time to come back after the pointer or focus leaves; also how often a held sidebar is checked again. */
const CLOSE_DELAY_MS = 300;
/** How far the pointer moves from the edge, after dismissing the sidebar beside it, before the edge responds. */
const REARM_DISTANCE = 48;

export interface SidebarPeekElements {
  containerEl: HTMLElement;
  sidebarEl: HTMLElement;
  edgeEl: HTMLElement;
}

export interface SidebarPeekHooks {
  /** The sidebar now covers the chat and must show its current state. */
  onOpen(): void;
  /** A drag that started in the sidebar is still in progress, wherever the pointer is. */
  isDragging(): boolean;
}

type PeekState =
  | { phase: 'closed' }
  /** Just dismissed with the pointer possibly at the edge; it must move away first. */
  | { phase: 'disarmed'; stopWatching: () => void }
  | { phase: 'opening'; cancel: () => void }
  | { phase: 'open'; stopWatching: () => void; cancelClose: (() => void) | null };

/**
 * Shows a hidden session sidebar over the chat, from its creation until `dispose`: hovering the edge or pressing
 * it opens the sidebar, and leaving, pressing elsewhere or Escape closes it.
 */
export class SidebarPeek {
  #state: PeekState = { phase: 'closed' };
  readonly #listeners = new AbortController();

  constructor(
    private readonly elements: SidebarPeekElements,
    private readonly hooks: SidebarPeekHooks,
    options: { armed: boolean },
  ) {
    const { edgeEl, sidebarEl } = elements;
    const { signal } = this.#listeners;
    edgeEl.setAttribute('aria-expanded', 'false');
    edgeEl.addEventListener('pointerenter', event => this.#handleEdgeEnter(event), { signal });
    edgeEl.addEventListener('pointerleave', () => this.#handleLeave(), { signal });
    edgeEl.addEventListener('pointerdown', () => this.#cancelOpening(), { signal });
    edgeEl.addEventListener('click', (event) => {
      this.#open();
      // A key press moves on into the sidebar; the pointer is already over it.
      if (event.detail === 0) sidebarEl.querySelector<HTMLElement>('button, input, [tabindex="0"]')?.focus();
    }, { signal });
    sidebarEl.addEventListener('pointerenter', () => this.#cancelClose(), { signal });
    sidebarEl.addEventListener('pointerleave', () => this.#handleLeave(), { signal });
    sidebarEl.addEventListener('focusout', (event) => {
      if (!sidebarEl.contains(event.relatedTarget as Node | null)) this.#scheduleClose();
    }, { signal });
    if (!options.armed) this.#disarm();
  }

  get isOpen(): boolean {
    return this.#state.phase === 'open';
  }

  /** Closes an open sidebar for Escape, wherever the pointer is; returns whether there was one. */
  dismiss(): boolean {
    if (!this.isOpen) return false;
    this.#close();
    this.#disarm();
    return true;
  }

  dispose(): void {
    this.#listeners.abort();
    this.#reset();
  }

  #close(): void {
    this.#reset();
    const { edgeEl, sidebarEl } = this.elements;
    // The closed sidebar cannot hold focus.
    if (sidebarEl.contains(sidebarEl.ownerDocument.activeElement)) edgeEl.focus({ preventScroll: true });
  }

  #reset(): void {
    const state = this.#state;
    this.#state = { phase: 'closed' };
    if (state.phase === 'opening') state.cancel();
    if (state.phase === 'disarmed') state.stopWatching();
    if (state.phase !== 'open') return;
    state.stopWatching();
    state.cancelClose?.();
    this.elements.containerEl.removeClass('claudian-session-sidebar-peeking');
    this.elements.edgeEl.setAttribute('aria-expanded', 'false');
  }

  #disarm(): void {
    const { edgeEl } = this.elements;
    this.#state = {
      phase: 'disarmed',
      stopWatching: this.#watchDocument('pointermove', (event) => {
        const { left, right } = edgeEl.getBoundingClientRect();
        if (Math.max(left - event.clientX, event.clientX - right) >= REARM_DISTANCE) this.#reset();
      }),
    };
  }

  #open(): void {
    if (this.#state.phase === 'open') return;
    this.#reset();
    this.#state = {
      phase: 'open',
      stopWatching: this.#watchDocument('pointerdown', event => this.#handlePress(event)),
      cancelClose: null,
    };
    this.elements.containerEl.addClass('claudian-session-sidebar-peeking');
    this.elements.edgeEl.setAttribute('aria-expanded', 'true');
    this.hooks.onOpen();
  }

  #handleEdgeEnter(event: PointerEvent): void {
    this.#cancelClose();
    // Touch opens with its press. A held button is selecting text or resizing panes.
    if (this.#state.phase !== 'closed' || event.pointerType === 'touch' || event.buttons) return;
    this.#state = { phase: 'opening', cancel: this.#schedule(() => this.#open(), OPEN_DELAY_MS) };
  }

  #handleLeave(): void {
    this.#cancelOpening();
    this.#scheduleClose();
  }

  #handlePress(event: PointerEvent): void {
    const target = event.target as Node | null;
    if (this.elements.sidebarEl.contains(target) || this.elements.edgeEl.contains(target)) return;
    // A press in the sidebar's own menu lands outside it.
    if (this.#hasOpenMenu()) this.#scheduleClose();
    else this.#close();
  }

  #cancelOpening(): void {
    if (this.#state.phase === 'opening') this.#reset();
  }

  #cancelClose(): void {
    if (this.#state.phase !== 'open') return;
    this.#state.cancelClose?.();
    this.#state.cancelClose = null;
  }

  #scheduleClose(): void {
    if (this.#state.phase !== 'open') return;
    this.#cancelClose();
    this.#state.cancelClose = this.#schedule(() => {
      if (this.#isHeld()) this.#scheduleClose();
      else this.#close();
    }, CLOSE_DELAY_MS);
  }

  #isHeld(): boolean {
    const { sidebarEl } = this.elements;
    const { activeElement } = sidebarEl.ownerDocument;
    return sidebarEl.matches(':hover')
      // Typing or keyboard navigation, but not the row a click left focused.
      || (sidebarEl.contains(activeElement) && activeElement!.matches(':focus-visible'))
      || this.#hasOpenMenu()
      || this.hooks.isDragging();
  }

  #hasOpenMenu(): boolean {
    const { sidebarEl } = this.elements;
    // Obsidian's menus, and the sidebar's own popovers, open outside it.
    return sidebarEl.ownerDocument.querySelector('.menu') !== null
      || sidebarEl.querySelector('[aria-haspopup="dialog"][aria-expanded="true"]') !== null;
  }

  #schedule(run: () => void, delay: number): () => void {
    const win = this.elements.edgeEl.ownerDocument.defaultView ?? window;
    const timer = win.setTimeout(run, delay);
    return () => win.clearTimeout(timer);
  }

  /** Follows the view between windows, through the container because a hidden edge would miss the move. */
  #watchDocument(type: 'pointermove' | 'pointerdown', listener: (event: PointerEvent) => void): () => void {
    return bindToOwnerDocument(this.elements.containerEl, (doc) => {
      doc.addEventListener(type, listener, true);
      return () => doc.removeEventListener(type, listener, true);
    });
  }
}
