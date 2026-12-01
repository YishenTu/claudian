/** The surfaces that open in the lower part of a tab's chat panel. */
export type LowerSurface = 'side-chat' | 'agent-detail';

const HOST_CLASSES: Record<LowerSurface, string> = {
  'side-chat': 'claudian-chat-panel--side-chat-full-height',
  'agent-detail': 'claudian-chat-panel--agent-detail-full-height',
};

/** The agent's view stands in for the chip row and the composer, so it marks the host while open. */
const AGENT_VIEW_CLASS = 'claudian-chat-panel--agent-detail-open';

export interface LowerSurfaceRegistration {
  /** Another surface opened; this one must close, reporting it through `setOpen(…, false)`. */
  yield(): void;
  /** The full-height choice or its host changed. */
  changed(): void;
}

/**
 * One tab's lower surfaces share the composer's neighborhood: only one is open at a time, and only
 * one holds full height, which gives it the main transcript's space through the chat panel the view
 * lends. A surface's full-height choice survives it closing but applies only while it is open.
 */
export class FullHeightLease {
  #host: HTMLElement | null = null;
  #holder: LowerSurface | null = null;
  #open: LowerSurface | null = null;
  readonly #surfaces = new Map<LowerSurface, LowerSurfaceRegistration>();

  register(surface: LowerSurface, registration: LowerSurfaceRegistration): () => void {
    this.#surfaces.set(surface, registration);
    return () => {
      if (this.#surfaces.get(surface) !== registration) return;
      this.#surfaces.delete(surface);
      if (this.#open === surface) this.#open = null;
      if (this.#holder === surface) this.#holder = null;
      this.#apply();
    };
  }

  /** The chat panel while the view can give the transcript's space away; null in zen or while hidden. */
  setHost(host: HTMLElement | null): void {
    if (host === this.#host) return;
    for (const cls of [AGENT_VIEW_CLASS, ...Object.values(HOST_CLASSES)]) this.#host?.removeClass(cls);
    this.#host = host;
    this.#apply();
    this.#notify();
  }

  get hasHost(): boolean {
    return this.#host !== null;
  }

  isFullHeight(surface: LowerSurface): boolean {
    return this.#holder === surface;
  }

  /** Whether the surface is open, holds full height, and a host lends it the space. */
  isApplied(surface: LowerSurface): boolean {
    return this.#host !== null && this.#holder === surface && this.#open === surface;
  }

  setFullHeight(surface: LowerSurface, fullHeight: boolean): void {
    const holder = fullHeight ? surface : this.#holder === surface ? null : this.#holder;
    if (holder === this.#holder) return;
    this.#holder = holder;
    this.#apply();
    this.#notify();
  }

  /** Reports a surface opening or closing; opening one closes the other. */
  setOpen(surface: LowerSurface, open: boolean): void {
    if (open) {
      const other = this.#open;
      if (other === surface) return;
      this.#open = surface;
      if (other) this.#surfaces.get(other)?.yield();
    } else if (this.#open === surface) {
      this.#open = null;
    } else {
      return;
    }
    this.#apply();
    this.#notify();
  }

  #apply(): void {
    this.#host?.toggleClass(AGENT_VIEW_CLASS, this.#open === 'agent-detail');
    for (const [surface, cls] of Object.entries(HOST_CLASSES) as [LowerSurface, string][]) {
      this.#host?.toggleClass(cls, this.isApplied(surface));
    }
  }

  #notify(): void {
    for (const registration of this.#surfaces.values()) registration.changed();
  }
}
