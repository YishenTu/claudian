import { Notice } from 'obsidian';

import { setFooterButton } from '@/features/chat/session-manager/sessionControls';
import { SESSION_STATUS_LABELS, type SessionStatusKind } from '@/features/chat/state/sessionStatus';
import { SidebarPeek } from '@/features/chat/view/SidebarPeek';
import { t } from '@/i18n/i18n';

const ENTER_WIDE_MIN_WIDTH = 600;
/** Lower than entering, so resizing around one width does not switch layouts, and rebuild tabs, repeatedly. */
const STAY_WIDE_MIN_WIDTH = 560;
const MIN_CHAT_PANEL_WIDTH = 320;
const MIN_SESSION_SIDEBAR_WIDTH = 180;
const SESSION_RESIZER_WIDTH = 5;
const SESSION_RESIZE_KEYBOARD_STEP = 16;

export interface DualPaneLayoutSettings {
  enableDualPane?: boolean;
  dualPaneSide?: 'left' | 'right';
}

export interface DualPaneLayoutElements {
  containerEl: HTMLElement;
  resizerEl: HTMLElement;
  sidebarEl: HTMLElement;
  /** Opens the hidden sidebar from the side it is on. */
  edgeEl: HTMLElement;
  /** The sidebar's own control that hides and pins it. */
  toggleEl: HTMLElement;
}

export interface DualPaneLayoutHooks {
  getSettings(): DualPaneLayoutSettings | undefined;
  /** The wide flag flipped; presentation that depends on it must follow. */
  onWideChanged(): void;
  /** A wide layout was requested; single-pane surfaces must close. */
  onEnterWide(): void;
  /** The session sidebar should render its current state. */
  renderSidebar(): void;
  /** A compact layout was requested; sidebar interactions must stop before preview cleanup. */
  onLeaveWideRequested(): void;
  /** Releases the viewer slot (retaining what must survive) before compact controls return. */
  releaseViewerSlot(): Promise<void> | void;
  /** The wide sidebar was hidden or pinned. Interactions in a hidden one must stop; the choice outlives the view. */
  onSidebarHiddenChanged(hidden: boolean): void;
  isSidebarDragging(): boolean;
  /** What needs the user among the sessions a hidden sidebar does not show. */
  getHiddenStatus(): SessionStatusKind | null;
}

interface ResizeDrag {
  containerWidth: number;
  readonly cleanup: () => void;
}

interface LayoutMount extends DualPaneLayoutElements {
  readonly unbind: () => void;
  // Observation begins only once this open has restored its tabs.
  observer?: ResizeObserver;
}

type LayoutState =
  | { phase: 'unmounted'; wasWide: boolean }
  | { phase: 'compact' | 'leaving'; mount: LayoutMount }
  | { phase: 'wide'; mount: LayoutMount; drag: ResizeDrag | null; /** Null while pinned. */ peek: SidebarPeek | null };

function maxSidebarWidth(totalWidth: number): number {
  return Math.max(MIN_SESSION_SIDEBAR_WIDTH, totalWidth - MIN_CHAT_PANEL_WIDTH - SESSION_RESIZER_WIDTH);
}

function clampSidebarWidth(width: number, totalWidth: number): number {
  return Math.round(Math.min(Math.max(width, MIN_SESSION_SIDEBAR_WIDTH), maxSidebarWidth(totalWidth)));
}

/**
 * Owns the dual-pane decision for one view: the measured width request, the
 * revisioned compact transition, and the session sidebar's width and whether it
 * is pinned. It is the only writer of `isWide`; a hidden sidebar stays wide.
 */
export class DualPaneLayout {
  private state: LayoutState = { phase: 'unmounted', wasWide: false };
  // Cleanup can fail after re-entering wide. Only the latest request reports a shared failure.
  private compactRequestRevision = 0;
  // The width the user chose, which a narrower view may not fit; it persists across layout changes.
  private sidebarWidth: number | null = null;
  // So does the choice to hide it, which only a wide layout presents.
  private sidebarHidden = false;

  constructor(private readonly hooks: DualPaneLayoutHooks) {}

  get isWide(): boolean {
    // The outgoing workspace still reads its final layout while saving a shutdown snapshot.
    return this.state.phase === 'unmounted' ? this.state.wasWide : this.state.phase !== 'compact';
  }

  get isSidebarHidden(): boolean {
    return this.sidebarHidden;
  }

  /** Whether the session column is on screen, pinned beside the chat or open over it. */
  get isSidebarShown(): boolean {
    if (!this.isWide) return false;
    return !this.sidebarHidden || (this.state.phase === 'wide' && this.state.peek?.isOpen === true);
  }

  get containerEl(): HTMLElement | null {
    return this.state.phase === 'unmounted' ? null : this.state.mount.containerEl;
  }

  /** Adopts this open's DOM and measures it without rendering the sidebar. */
  initialize(elements: DualPaneLayoutElements): void {
    this.dispose();
    const { containerEl, resizerEl, toggleEl } = elements;
    resizerEl.setAttribute('role', 'separator');
    resizerEl.setAttribute('aria-label', t('chat.tabNavigation.resize'));
    resizerEl.setAttribute('aria-orientation', 'vertical');
    resizerEl.setAttribute('tabindex', '0');
    const onPointerDown = (event: PointerEvent) => this.startResize(event);
    const onKeyDown = (event: KeyboardEvent) => this.handleResizeKeydown(event);
    resizerEl.addEventListener('pointerdown', onPointerDown);
    resizerEl.addEventListener('keydown', onKeyDown);
    const onToggle = () => this.setSidebarHidden(!this.sidebarHidden);
    toggleEl.addEventListener('click', onToggle);
    const unbind = () => {
      toggleEl.removeEventListener('click', onToggle);
      resizerEl.removeEventListener('pointerdown', onPointerDown);
      resizerEl.removeEventListener('keydown', onKeyDown);
    };

    this.state = { phase: 'compact', mount: { ...elements, unbind } };
    containerEl.removeClass('claudian-wide-session-layout');
    this.syncSidebarControls();
    this.update(containerEl.getBoundingClientRect().width, { renderSidebar: false });
  }

  /** Follows the container width once the tab workspace is initialized. */
  startObserving(): void {
    if (this.state.phase === 'unmounted') return;
    const { mount } = this.state;
    const { containerEl } = mount;
    const ResizeObserverConstructor = containerEl.ownerDocument.defaultView?.ResizeObserver;
    if (!mount.observer && typeof ResizeObserverConstructor === 'function') {
      mount.observer = new ResizeObserverConstructor((entries) => {
        const entry = entries.at(-1);
        this.update(entry?.contentRect.width ?? containerEl.getBoundingClientRect().width);
      });
      mount.observer.observe(containerEl);
    }

    this.update(containerEl.getBoundingClientRect().width);
  }

  /** Re-applies settings that affect the layout to the current width. */
  refresh(): void {
    const { containerEl } = this;
    if (!containerEl) return;
    this.syncSidebarControls();
    this.update(containerEl.getBoundingClientRect().width);
  }

  /** Hides the session column, leaving its edge to open it over the chat, or pins it beside the chat again. */
  setSidebarHidden(hidden: boolean): void {
    if (this.sidebarHidden === hidden) return;
    this.applySidebarHidden(hidden, { armed: false });
    this.hooks.onSidebarHiddenChanged(hidden);
    if (!hidden || this.state.phase !== 'wide') return;
    const { edgeEl, sidebarEl } = this.state.mount;
    if (sidebarEl.contains(sidebarEl.ownerDocument.activeElement)) edgeEl.focus({ preventScroll: true });
  }

  /** Hides the column as the saved view had it; nothing was just dismissed, so the edge responds at once. */
  restoreHiddenSidebar(): void {
    if (!this.sidebarHidden) this.applySidebarHidden(true, { armed: true });
  }

  /** Escape closes a sidebar open over the chat; returns whether there was one. */
  handleEscape(): boolean {
    return this.state.phase === 'wide' && (this.state.peek?.dismiss() ?? false);
  }

  /** Marks the edge with what needs the user among the hidden sessions. */
  refreshHiddenStatus(): void {
    if (this.state.phase !== 'wide' || !this.sidebarHidden) return;
    const { edgeEl } = this.state.mount;
    const status = this.hooks.getHiddenStatus();
    const title = t('chat.tabNavigation.showSidebar');
    // Text rather than an aria-label, which Obsidian would also show as a tooltip over the opening sidebar.
    edgeEl.setText(status ? t('chat.tabNavigation.badge', { title, status: t(SESSION_STATUS_LABELS[status]) }) : title);
    if (status) edgeEl.dataset.status = status;
    else delete edgeEl.dataset.status;
  }

  /** Supersedes any pending transition and releases observers and resize listeners. */
  dispose(): void {
    if (this.state.phase === 'unmounted') return;
    const { mount } = this.state;
    this.stopResize();
    if (this.state.phase === 'wide') this.state.peek?.dispose();
    this.state = { phase: 'unmounted', wasWide: this.isWide };
    mount.observer?.disconnect();
    mount.unbind();
  }

  private update(width: number, options: { renderSidebar?: boolean } = {}): void {
    // A collapsed sidebar or hidden tab reports no width; that is not a narrower layout.
    if (this.state.phase === 'unmounted' || width <= 0) return;
    const { mount } = this.state;
    const { containerEl } = mount;
    const renderSidebar = options.renderSidebar ?? true;
    const settings = this.hooks.getSettings();

    containerEl.toggleClass('claudian-session-sidebar-left', settings?.dualPaneSide === 'left');

    const shouldUseWideLayout = (settings?.enableDualPane ?? true)
      && width >= (this.state.phase === 'wide' ? STAY_WIDE_MIN_WIDTH : ENTER_WIDE_MIN_WIDTH);
    if (shouldUseWideLayout) {
      if (this.state.phase !== 'wide') {
        const wasCompact = this.state.phase === 'compact';
        this.state = {
          phase: 'wide',
          mount,
          drag: null,
          peek: this.sidebarHidden ? this.createPeek(mount, { armed: true }) : null,
        };
        if (wasCompact) {
          containerEl.addClass('claudian-wide-session-layout');
          this.hooks.onWideChanged();
        }
        this.hooks.onEnterWide();
        this.refreshHiddenStatus();
      }
      this.fitSidebarWidth();
      if (renderSidebar) this.hooks.renderSidebar();
      return;
    }

    if (this.state.phase !== 'wide') return;
    this.stopResize();
    this.state.peek?.dispose();
    this.state = { phase: 'leaving', mount };
    this.hooks.onLeaveWideRequested();
    void this.completeCompactTransition(++this.compactRequestRevision);
  }

  private applySidebarHidden(hidden: boolean, options: { armed: boolean }): void {
    this.sidebarHidden = hidden;
    this.stopResize();
    if (this.state.phase === 'wide') {
      this.state.peek?.dispose();
      this.state.peek = hidden ? this.createPeek(this.state.mount, options) : null;
    }
    this.syncSidebarControls();
    if (!hidden) this.hooks.renderSidebar();
  }

  private createPeek(mount: LayoutMount, options: { armed: boolean }): SidebarPeek {
    return new SidebarPeek(mount, {
      onOpen: () => this.hooks.renderSidebar(),
      isDragging: () => this.hooks.isSidebarDragging(),
    }, options);
  }

  private syncSidebarControls(): void {
    if (this.state.phase === 'unmounted') return;
    const { containerEl, toggleEl } = this.state.mount;
    const hidden = this.sidebarHidden;
    const side = this.hooks.getSettings()?.dualPaneSide ?? 'right';
    containerEl.toggleClass('claudian-session-sidebar-hidden', hidden);
    setFooterButton(
      toggleEl,
      `panel-${side}-${hidden ? 'open' : 'close'}`,
      t(hidden ? 'chat.tabNavigation.pinSidebar' : 'chat.tabNavigation.hideSidebar'),
    );
    this.refreshHiddenStatus();
  }

  private async completeCompactTransition(requestRevision: number): Promise<void> {
    // The viewer slot owns preview cleanup and joins overlapping requests to one run.
    try {
      await this.hooks.releaseViewerSlot();
    } catch {
      // Overlapping requests share one cleanup, so only the latest one reports its failure.
      if (requestRevision === this.compactRequestRevision) {
        new Notice(t('chat.tabNavigation.previewCloseFailed'));
      }
    }
    if (requestRevision !== this.compactRequestRevision || this.state.phase !== 'leaving') return;

    const { mount } = this.state;
    this.state = { phase: 'compact', mount };
    mount.containerEl.removeClass('claudian-wide-session-layout');
    this.hooks.onWideChanged();
  }

  private startResize(event: PointerEvent): void {
    if (this.state.phase !== 'wide' || event.button !== 0) return;
    const elements = this.state.mount;

    event.preventDefault();
    this.stopResize();

    const ownerDocument = (event.currentTarget as HTMLElement).ownerDocument;
    const startX = event.clientX;
    const startWidth = this.shownSidebarWidth(elements);

    const handlePointerMove = (moveEvent: PointerEvent): void => {
      const direction = this.hooks.getSettings()?.dualPaneSide === 'left' ? 1 : -1;
      this.setSidebarWidth(startWidth + direction * (moveEvent.clientX - startX), drag.containerWidth);
    };
    const handlePointerEnd = (): void => this.stopResize();

    ownerDocument.addEventListener('pointermove', handlePointerMove);
    ownerDocument.addEventListener('pointerup', handlePointerEnd);
    ownerDocument.addEventListener('pointercancel', handlePointerEnd);
    elements.containerEl.addClass('claudian-resizing-session-sidebar');
    const drag = {
      containerWidth: elements.containerEl.getBoundingClientRect().width,
      cleanup: () => {
        ownerDocument.removeEventListener('pointermove', handlePointerMove);
        ownerDocument.removeEventListener('pointerup', handlePointerEnd);
        ownerDocument.removeEventListener('pointercancel', handlePointerEnd);
        elements.containerEl.removeClass('claudian-resizing-session-sidebar');
      },
    };
    this.state.drag = drag;
  }

  private stopResize(): void {
    if (this.state.phase !== 'wide') return;
    const drag = this.state.drag;
    this.state.drag = null;
    drag?.cleanup();
  }

  private handleResizeKeydown(event: KeyboardEvent): void {
    if (this.state.phase !== 'wide') return;
    const elements = this.state.mount;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;

    event.preventDefault();
    const currentWidth = this.shownSidebarWidth(elements);
    const growsToward = this.hooks.getSettings()?.dualPaneSide === 'left'
      ? 'ArrowRight'
      : 'ArrowLeft';
    const delta = event.key === growsToward
      ? SESSION_RESIZE_KEYBOARD_STEP
      : -SESSION_RESIZE_KEYBOARD_STEP;
    this.setSidebarWidth(currentWidth + delta, elements.containerEl.getBoundingClientRect().width);
  }

  /** The column's width on screen, which a narrow view can hold below the chosen one. */
  private shownSidebarWidth({ containerEl, sidebarEl }: LayoutMount): number {
    if (this.sidebarWidth === null) return sidebarEl.getBoundingClientRect().width;
    return clampSidebarWidth(this.sidebarWidth, containerEl.getBoundingClientRect().width);
  }

  /** Chooses a width, no wider than fits now. */
  private setSidebarWidth(requestedWidth: number, totalWidth: number): void {
    this.sidebarWidth = clampSidebarWidth(requestedWidth, totalWidth);
    this.presentSidebarWidth(this.sidebarWidth, totalWidth);
  }

  /** Fits the chosen width into the current view, keeping the choice for when it fits again. */
  private fitSidebarWidth(): void {
    if (this.state.phase !== 'wide') return;
    const { drag, mount } = this.state;
    if (this.sidebarWidth === null && !drag) return;
    const totalWidth = mount.containerEl.getBoundingClientRect().width;
    // A held drag clamps to the current width even before its first move sets one.
    if (drag) drag.containerWidth = totalWidth;
    if (this.sidebarWidth !== null) this.presentSidebarWidth(clampSidebarWidth(this.sidebarWidth, totalWidth), totalWidth);
  }

  private presentSidebarWidth(width: number, totalWidth: number): void {
    if (this.state.phase !== 'wide') return;
    const { containerEl, resizerEl } = this.state.mount;
    containerEl.style.setProperty('--claudian-session-sidebar-width', `${width}px`);
    resizerEl.setAttribute('aria-valuenow', String(width));
    resizerEl.setAttribute('aria-valuemin', String(MIN_SESSION_SIDEBAR_WIDTH));
    resizerEl.setAttribute('aria-valuemax', String(Math.round(maxSidebarWidth(totalWidth))));
  }
}
