const GAP_PX = 6;
const VIEWPORT_MARGIN_PX = 8;
/** Below this, a popover opens on whichever side of its anchor has more room. */
const MIN_COMFORTABLE_HEIGHT_PX = 160;

export interface ContextPopoverOptions {
  readonly role: 'menu' | 'dialog';
  readonly label: string;
  readonly cls: string;
  /** Wide drafts and artifact lists leave the whole composer visible. Compact pickers sit by their buttons. */
  readonly aboveComposer?: boolean;
  /** Looked up when needed: choosing something can re-render the control that opened the popover. */
  anchor(): HTMLElement | null;
}

/** A panel on the document body, beside the control that opened it. It closes on Escape, a press or focus elsewhere, and resizing. */
export class ContextPopover {
  readonly el: HTMLElement;
  readonly #view: Window;
  #stopFollowing: (() => void) | null;

  constructor(
    anchorEl: HTMLElement,
    private readonly options: ContextPopoverOptions,
    private readonly onClose: () => void,
  ) {
    const doc = anchorEl.ownerDocument;
    this.#view = doc.defaultView ?? window;
    this.el = doc.body.createDiv({
      cls: `claudian-context-popover ${options.cls}`,
      attr: { role: options.role, 'aria-label': options.label, tabindex: '-1' },
    });
    anchorEl.setAttribute('aria-expanded', 'true');
    doc.addEventListener('pointerdown', this.#onOutside, true);
    doc.addEventListener('focusin', this.#onOutside, true);
    // Window capture runs ahead of Obsidian's keymap, whose view scope cancels a running turn on Escape.
    this.#view.addEventListener('keydown', this.#onKeydown, true);
    this.#view.addEventListener('resize', this.#onResize);
    this.#stopFollowing = anchorEl.onWindowMigrated(() => this.close(false));
  }

  get anchor(): HTMLElement | null {
    return this.options.anchor();
  }

  /** Menus move focus among buttons. A searchable dialog keeps focus in its input instead. */
  showMenu(items: readonly HTMLButtonElement[], initial = items[0]): void {
    this.el.addEventListener('keydown', event => {
      const visible = items.filter(item => !item.hidden);
      const index = visible.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
        : event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      visible[(next + visible.length) % visible.length].focus();
    });
    this.position();
    initial?.focus();
  }

  /** Call once the content is in place. Anchored by its near edge, so filtering a list never detaches it from the control. */
  position(): void {
    const anchorEl = this.anchor;
    if (!anchorEl) return;
    const { innerWidth, innerHeight } = this.#view;
    const anchor = anchorEl.getBoundingClientRect();
    const footer = anchorEl.closest('.claudian-input-footer');
    const aboveEdge = (footer && this.options.aboveComposer ? footer.getBoundingClientRect() : anchor).top - GAP_PX;
    const belowEdge = anchor.bottom + GAP_PX;
    const above = aboveEdge - VIEWPORT_MARGIN_PX;
    const below = innerHeight - belowEdge - VIEWPORT_MARGIN_PX;
    const opensAbove = footer ? above >= MIN_COMFORTABLE_HEIGHT_PX || above > below
      : below < MIN_COMFORTABLE_HEIGHT_PX && above > below;
    const { width } = this.el.getBoundingClientRect();
    // A docked chat can occupy just one side of the window. Align and constrain both pickers to its row.
    const row = anchorEl.closest('.claudian-chat-context, .claudian-input-nav-content')?.getBoundingClientRect();
    const start = Math.max(0, row?.left ?? 0) + VIEWPORT_MARGIN_PX;
    const end = Math.min(innerWidth, row?.right ?? innerWidth) - VIEWPORT_MARGIN_PX;
    const preferred = anchor.left + anchor.width / 2 > (start + end) / 2 ? anchor.right - width : anchor.left;
    const left = Math.max(start, Math.min(preferred, end - width));
    this.el.setCssProps({
      '--claudian-context-popover-width': `${Math.max(0, end - start)}px`,
      '--claudian-context-popover-left': `${Math.round(left)}px`,
      '--claudian-context-popover-top': opensAbove ? 'auto' : `${Math.round(belowEdge)}px`,
      '--claudian-context-popover-bottom': opensAbove ? `${Math.round(innerHeight - aboveEdge)}px` : 'auto',
      '--claudian-context-popover-room': `${Math.max(0, Math.round(opensAbove ? above : below))}px`,
    });
  }

  close(restoreFocus: boolean): void {
    if (!this.#stopFollowing) return;
    this.#stopFollowing();
    this.#stopFollowing = null;
    this.el.ownerDocument.removeEventListener('pointerdown', this.#onOutside, true);
    this.el.ownerDocument.removeEventListener('focusin', this.#onOutside, true);
    this.#view.removeEventListener('keydown', this.#onKeydown, true);
    this.#view.removeEventListener('resize', this.#onResize);
    const anchorEl = this.anchor;
    anchorEl?.setAttribute('aria-expanded', 'false');
    this.el.remove();
    this.onClose();
    if (restoreFocus) anchorEl?.focus({ preventScroll: true });
  }

  readonly #onOutside = (event: Event): void => {
    const target = event.target as Node;
    // Pressing the trigger can focus it before the click toggles this popover.
    if (!this.el.contains(target) && !this.anchor?.contains(target)) this.close(false);
  };

  readonly #onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    this.close(true);
  };

  readonly #onResize = (): void => this.close(false);
}
