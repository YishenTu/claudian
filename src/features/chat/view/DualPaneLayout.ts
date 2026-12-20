import { Notice } from 'obsidian';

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
  | { phase: 'wide'; mount: LayoutMount; drag: ResizeDrag | null };

/**
 * Owns the dual-pane decision for one view: the measured width request, the
 * revisioned compact transition, and the session sidebar width. It is the only
 * writer of `isWide`.
 */
export class DualPaneLayout {
  private state: LayoutState = { phase: 'unmounted', wasWide: false };
  // Cleanup can fail after re-entering wide. Only the latest request reports a shared failure.
  private compactRequestRevision = 0;
  // The preferred width persists across layout changes.
  private sidebarWidth: number | null = null;

  constructor(private readonly hooks: DualPaneLayoutHooks) {}

  get isWide(): boolean {
    // The outgoing workspace still reads its final layout while saving a shutdown snapshot.
    return this.state.phase === 'unmounted' ? this.state.wasWide : this.state.phase !== 'compact';
  }

  get containerEl(): HTMLElement | null {
    return this.state.phase === 'unmounted' ? null : this.state.mount.containerEl;
  }

  /** Adopts this open's DOM and measures it without rendering the sidebar. */
  initialize(elements: DualPaneLayoutElements): void {
    this.dispose();
    const { containerEl, resizerEl } = elements;
    resizerEl.setAttribute('role', 'separator');
    resizerEl.setAttribute('aria-label', t('chat.tabNavigation.resize'));
    resizerEl.setAttribute('aria-orientation', 'vertical');
    resizerEl.setAttribute('tabindex', '0');
    const onPointerDown = (event: PointerEvent) => this.startResize(event);
    const onKeyDown = (event: KeyboardEvent) => this.handleResizeKeydown(event);
    resizerEl.addEventListener('pointerdown', onPointerDown);
    resizerEl.addEventListener('keydown', onKeyDown);
    const unbind = () => {
      resizerEl.removeEventListener('pointerdown', onPointerDown);
      resizerEl.removeEventListener('keydown', onKeyDown);
    };

    this.state = { phase: 'compact', mount: { ...elements, unbind } };
    containerEl.removeClass('claudian-wide-session-layout');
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
    this.update(containerEl.getBoundingClientRect().width);
  }

  /** Supersedes any pending transition and releases observers and resize listeners. */
  dispose(): void {
    if (this.state.phase === 'unmounted') return;
    const { mount } = this.state;
    this.stopResize();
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
      if (this.state.phase === 'wide') {
        const { drag } = this.state;
        if (this.sidebarWidth !== null || drag) {
          const containerWidth = containerEl.getBoundingClientRect().width;
          // A held drag clamps to the current width even before its first move sets one.
          if (drag) drag.containerWidth = containerWidth;
          if (this.sidebarWidth !== null) this.setSidebarWidth(this.sidebarWidth, containerWidth);
        }
      } else {
        const wasCompact = this.state.phase === 'compact';
        this.state = { phase: 'wide', mount, drag: null };
        if (wasCompact) {
          containerEl.addClass('claudian-wide-session-layout');
          this.hooks.onWideChanged();
        }
        this.hooks.onEnterWide();
      }
      if (renderSidebar) this.hooks.renderSidebar();
      return;
    }

    if (this.state.phase !== 'wide') return;
    this.stopResize();
    this.state = { phase: 'leaving', mount };
    this.hooks.onLeaveWideRequested();
    void this.completeCompactTransition(++this.compactRequestRevision);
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
    const startWidth = this.sidebarWidth ?? elements.sidebarEl.getBoundingClientRect().width;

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
    const currentWidth = this.sidebarWidth ?? elements.sidebarEl.getBoundingClientRect().width;
    const growsToward = this.hooks.getSettings()?.dualPaneSide === 'left'
      ? 'ArrowRight'
      : 'ArrowLeft';
    const delta = event.key === growsToward
      ? SESSION_RESIZE_KEYBOARD_STEP
      : -SESSION_RESIZE_KEYBOARD_STEP;
    this.setSidebarWidth(currentWidth + delta, elements.containerEl.getBoundingClientRect().width);
  }

  private setSidebarWidth(requestedWidth: number, totalWidth: number): void {
    if (this.state.phase !== 'wide') return;
    const elements = this.state.mount;

    const maxWidth = Math.max(
      MIN_SESSION_SIDEBAR_WIDTH,
      totalWidth - MIN_CHAT_PANEL_WIDTH - SESSION_RESIZER_WIDTH,
    );
    const width = Math.round(Math.min(
      Math.max(requestedWidth, MIN_SESSION_SIDEBAR_WIDTH),
      maxWidth,
    ));

    this.sidebarWidth = width;
    elements.containerEl.style.setProperty('--claudian-session-sidebar-width', `${width}px`);
    elements.resizerEl.setAttribute('aria-valuenow', String(width));
    elements.resizerEl.setAttribute('aria-valuemin', String(MIN_SESSION_SIDEBAR_WIDTH));
    elements.resizerEl.setAttribute('aria-valuemax', String(Math.round(maxWidth)));
  }
}
