import type { ZenModePosition } from '@/core/types';
import { dockOutlinePath, type OutlineBox } from '@/features/chat/zen/dockOutline';

import { pixels } from './ZenComposerLayout';

const DRAGGING_CLASS = 'claudian-zen--dragging';
const RESIZING_CLASS = 'claudian-zen--resizing';
const HOST_RESIZING_CLASS = 'claudian-zen-host--resizing';
const HANDLE_ACTIVE_CLASS = 'claudian-zen-resize-handle--active';
const SNAPPED_CLASS = 'claudian-zen--snapped';
const HINT_CLASS = 'claudian-zen-dock-hint';
const HINT_ACTIVE_CLASS = 'claudian-zen-dock-hint--active';
const OPENS_BELOW_CLASS = 'claudian-zen--opens-below';
const OFFSET_X_PROPERTY = '--claudian-zen-offset-x';
const OFFSET_Y_PROPERTY = '--claudian-zen-offset-y';
const HISTORY_HEIGHT_PROPERTY = '--claudian-zen-history-height';
const BOTTOM_CLEARANCE_PROPERTY = '--claudian-zen-bottom-clearance';
const INSET_PROPERTY = '--claudian-zen-inset';
const PADDING_PROPERTY = '--claudian-zen-padding';
const COMPOSER_RADIUS_PROPERTY = '--claudian-zen-composer-radius';
// Room between the composer and the host edge its menus open toward, inside the inset.
const POPUP_ROOM_PROPERTY = '--claudian-zen-popup-room';
const SVG_NS = 'http://www.w3.org/2000/svg';
// A dragged panel released this close to its dock snaps back into it.
const DOCK_SNAP_DISTANCE = 32;
const KEY_STEP = 16;
const LARGE_KEY_STEP = 64;
const MIN_HISTORY_HEIGHT = 120;

/** Bottom-center offset from the original inset in pixels; y grows upward. */
interface Offset {
  readonly x: number;
  readonly y: number;
}

const DOCKED: Offset = { x: 0, y: 0 };

interface Drag {
  readonly phase: 'dragging';
  readonly hintEl: HTMLElement;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly origin: Offset;
}

interface Resize {
  readonly phase: 'resizing';
  readonly pointerId: number;
  readonly startY: number;
  readonly startHistoryHeight: number;
  readonly chromeHeight: number;
  readonly origin: Offset;
  draftHeight: number | null;
}

export interface ZenPanelDockElements {
  readonly hostEl: HTMLElement;
  readonly rootEl: HTMLElement;
  readonly gripEl: HTMLElement;
  /** The narrower drawer above the composer; while shown, it shapes the dock hint. */
  readonly drawerEl: HTMLElement;
  /** The expanded transcript container whose height can be resized. */
  readonly historyEl: HTMLElement;
  /** The composer: its menus open above or below it, and it shapes the dock hint. */
  readonly composerEl: HTMLElement;
  /** Top-edge button that resizes the expanded history height. */
  readonly resizeHandleEl: HTMLElement;
}

export interface ZenPanelDockOptions {
  readonly position: ZenModePosition | null;
  onPositionChange(position: ZenModePosition | null): void;
  readonly historyHeight: number | null;
  onHistoryHeightChange(height: number | null): void;
}

/**
 * Owns where the floating panel sits and how tall its expanded history renders in its host:
 * grip dragging, top-edge height resizing, keyboard controls, the magnetic dock, and keeping
 * the panel inside the host. Remembered position and height stay as the user left them;
 * only rendering is clamped, so a temporary squeeze recovers.
 */
export class ZenPanelDock {
  #position: ZenModePosition | null;
  #historyHeight: number | null;
  #rendered: Offset = DOCKED;
  #state: { readonly phase: 'idle' | 'destroyed' } | Drag | Resize = { phase: 'idle' };
  #resizeObserver: ResizeObserver | null = null;
  #statusBarEl: HTMLElement | null = null;
  readonly #hostEl: HTMLElement;
  readonly #rootEl: HTMLElement;
  readonly #gripEl: HTMLElement;
  readonly #drawerEl: HTMLElement;
  readonly #historyEl: HTMLElement;
  readonly #composerEl: HTMLElement;
  readonly #resizeHandleEl: HTMLElement;

  constructor(elements: ZenPanelDockElements, private readonly options: ZenPanelDockOptions) {
    const { hostEl, rootEl, gripEl, resizeHandleEl } = elements;
    this.#hostEl = hostEl;
    this.#rootEl = rootEl;
    this.#gripEl = gripEl;
    this.#drawerEl = elements.drawerEl;
    this.#historyEl = elements.historyEl;
    this.#composerEl = elements.composerEl;
    this.#resizeHandleEl = resizeHandleEl;
    this.#position = options.position;
    this.#historyHeight = options.historyHeight;
    gripEl.addEventListener('pointerdown', this.#handlePointerDown);
    gripEl.addEventListener('keydown', this.#handleKeyDown);
    gripEl.addEventListener('dblclick', this.#dock);
    resizeHandleEl.addEventListener('pointerdown', this.#handleResizePointerDown);
    resizeHandleEl.addEventListener('keydown', this.#handleResizeKeyDown);
    resizeHandleEl.addEventListener('dblclick', this.#resetHistoryHeight);
    const ResizeObserverConstructor = hostEl.ownerDocument.defaultView?.ResizeObserver;
    if (typeof ResizeObserverConstructor === 'function') {
      // The host follows window and sidebar resizes; the panel grows with history and typed text.
      this.#resizeObserver = new ResizeObserverConstructor(() => this.refresh());
      this.#resizeObserver.observe(hostEl);
      this.#resizeObserver.observe(rootEl);
      // Surface sizes can trade space while the root stays at its maximum height.
      this.#resizeObserver.observe(this.#drawerEl);
      this.#resizeObserver.observe(this.#composerEl);
    }
    this.refresh();
  }

  /** Workspace layout/theme changes can replace the bar or change its positioning without a resize. */
  refresh(): void {
    if (this.#state.phase === 'destroyed') return;
    const statusBar = this.#hostEl.ownerDocument.querySelector<HTMLElement>('.status-bar');
    if (statusBar !== this.#statusBarEl) {
      if (this.#statusBarEl) this.#resizeObserver?.unobserve(this.#statusBarEl);
      this.#statusBarEl = statusBar;
      if (statusBar) this.#resizeObserver?.observe(statusBar);
    }
    this.#apply();
  }

  destroy(): void {
    if (this.#state.phase === 'destroyed') return;
    this.#endDrag();
    this.#endResize();
    this.#state = { phase: 'destroyed' };
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    this.#statusBarEl = null;
    this.#gripEl.removeEventListener('pointerdown', this.#handlePointerDown);
    this.#gripEl.removeEventListener('keydown', this.#handleKeyDown);
    this.#gripEl.removeEventListener('dblclick', this.#dock);
    this.#resizeHandleEl.removeEventListener('pointerdown', this.#handleResizePointerDown);
    this.#resizeHandleEl.removeEventListener('keydown', this.#handleResizeKeyDown);
    this.#resizeHandleEl.removeEventListener('dblclick', this.#resetHistoryHeight);
  }

  #apply(): void {
    if (this.#state.phase === 'destroyed') return;
    // Mid-drag, streamed history can grow the panel; keep the dragged spot inside the host.
    if (this.#state.phase === 'dragging') {
      this.#render(this.#clamp(this.#rendered));
      this.#updateHint(this.#dockOffset());
      return;
    }
    if (this.#state.phase === 'resizing') {
      this.#renderHistoryHeight(this.#state.draftHeight);
      this.#render(this.#clamp(this.#rendered));
      return;
    }
    this.#renderHistoryHeight(this.#historyHeight);
    const { width, height } = this.#hostSize();
    const position = this.#position;
    this.#render(this.#clamp(position ? { x: position.x * width, y: position.y * height } : DOCKED));
  }

  #renderHistoryHeight(height: number | null): void {
    if (height !== null) {
      this.#rootEl.style.setProperty(HISTORY_HEIGHT_PROPERTY, `${Math.round(height)}px`);
    } else {
      this.#rootEl.style.removeProperty(HISTORY_HEIGHT_PROPERTY);
    }
  }

  #commitHistoryHeight(height: number | null): void {
    const normalized = height !== null ? Math.round(height) : null;
    this.#renderHistoryHeight(normalized);
    if (normalized === this.#historyHeight) return;
    this.#historyHeight = normalized;
    this.options.onHistoryHeightChange(normalized);
  }

  #render(offset: Offset): void {
    this.#rendered = offset;
    this.#rootEl.style.setProperty(OFFSET_X_PROPERTY, `${Math.round(offset.x)}px`);
    this.#rootEl.style.setProperty(OFFSET_Y_PROPERTY, `${Math.round(offset.y)}px`);
    // Menus open from the composer toward the side with more room; history above it does not count.
    const hostRect = this.#hostEl.getBoundingClientRect();
    const anchorRect = this.#composerEl.getBoundingClientRect();
    // A fixed status bar under the panel covers the bottom of the room below.
    const roomBelow = hostRect.bottom - anchorRect.bottom - this.#bottomClearance(offset.x);
    const roomAbove = anchorRect.top - hostRect.top;
    this.#rootEl.toggleClass(OPENS_BELOW_CLASS, roomBelow > roomAbove);
    const room = Math.max(0, Math.floor(Math.max(roomBelow, roomAbove) - this.#inset()));
    this.#rootEl.style.setProperty(POPUP_ROOM_PROPERTY, `${room}px`);
    if (this.#state.phase === 'dragging') {
      const dock = this.#dockOffset();
      const snapped = offset.x === dock.x && offset.y === dock.y;
      this.#rootEl.toggleClass(SNAPPED_CLASS, snapped);
      this.#state.hintEl.toggleClass(HINT_ACTIVE_CLASS, snapped);
    }
  }

  #commit(offset: Offset): void {
    this.#render(offset);
    const { width, height } = this.#hostSize();
    // A hidden host has no size to measure against; keep what was remembered.
    if (width <= 0 || height <= 0) return;
    const dock = this.#dockOffset();
    const position = offset.x === dock.x && offset.y === dock.y
      ? null
      : { x: roundFraction(offset.x / width), y: roundFraction(offset.y / height) };
    const previous = this.#position;
    if (position?.x === previous?.x && position?.y === previous?.y) return;
    this.#position = position;
    this.options.onPositionChange(position);
  }

  /** Keeps the whole panel inside the host, at least an inset from every edge. */
  #clamp(offset: Offset): Offset {
    const { width, height } = this.#hostSize();
    const rect = this.#rootEl.getBoundingClientRect();
    const inset = this.#inset();
    const maxX = Math.max(0, (width - rect.width) / 2 - inset);
    const x = clamp(offset.x, -maxX, maxX);
    const minY = this.#bottomClearance(x);
    // Let history shrink before measuring the top bound in a short workspace.
    this.#rootEl.style.setProperty(BOTTOM_CLEARANCE_PROPERTY, `${minY}px`);
    const maxY = Math.max(minY, height - 2 * inset - this.#rootEl.getBoundingClientRect().height);
    return { x, y: clamp(offset.y, minY, maxY) };
  }

  #dockOffset(): Offset {
    return { x: 0, y: this.#bottomClearance(0) };
  }

  /** The fixed bar overlays the workspace only beneath the panel's proposed horizontal span. */
  #bottomClearance(x: number): number {
    const bar = this.#statusBarEl;
    const view = this.#hostEl.ownerDocument.defaultView;
    if (!bar || !view) return 0;
    const style = view.getComputedStyle(bar);
    if (style.position !== 'fixed' || style.display === 'none'
      || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return 0;
    const barRect = bar.getBoundingClientRect();
    const hostRect = this.#hostEl.getBoundingClientRect();
    if (barRect.width <= 0 || barRect.height <= 0 || barRect.top >= hostRect.bottom || barRect.bottom <= hostRect.top) return 0;
    // A theme's top bar or full-height side strip is not a bottom inset.
    if (barRect.top <= hostRect.top || barRect.bottom < hostRect.bottom - 1) return 0;
    const halfWidth = this.#rootEl.getBoundingClientRect().width / 2;
    const center = hostRect.left + this.#hostEl.clientWidth / 2 + x;
    if (center + halfWidth <= barRect.left || center - halfWidth >= barRect.right) return 0;
    return Math.min(hostRect.bottom - barRect.top, Math.max(0, this.#hostEl.clientHeight - 2 * this.#inset()));
  }

  #hostSize(): { width: number; height: number } {
    return { width: this.#hostEl.clientWidth, height: this.#hostEl.clientHeight };
  }

  #inset(): number {
    return pixels(this.#hostEl.ownerDocument.defaultView?.getComputedStyle(this.#hostEl).getPropertyValue(INSET_PROPERTY));
  }

  readonly #dock = (): void => {
    this.#commit(this.#clamp(DOCKED));
  };

  readonly #handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.#state.phase !== 'idle') return;
    // Keeps the drag from selecting note text underneath.
    event.preventDefault();
    this.#rootEl.addClass(DRAGGING_CLASS);
    this.#state = {
      phase: 'dragging',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: this.#rendered,
      hintEl: this.#createHint(),
    };
    this.#updateHint(this.#dockOffset());
    this.#render(this.#rendered);
    const doc = this.#hostEl.ownerDocument;
    doc.addEventListener('pointermove', this.#handlePointerMove);
    doc.addEventListener('pointerup', this.#handlePointerUp);
    doc.addEventListener('pointercancel', this.#handlePointerUp);
  };

  readonly #handlePointerMove = (event: PointerEvent): void => {
    const drag = this.#state;
    if (drag.phase !== 'dragging' || event.pointerId !== drag.pointerId) return;
    this.#render(this.#snap(this.#clamp({
      x: drag.origin.x + event.clientX - drag.startX,
      y: drag.origin.y - (event.clientY - drag.startY),
    })));
  };

  readonly #handlePointerUp = (event: PointerEvent): void => {
    if (this.#state.phase !== 'dragging' || event.pointerId !== this.#state.pointerId) return;
    this.#endDrag();
    // Growth since the last move may not have been observed yet.
    this.#commit(this.#clamp(this.#rendered));
  };

  #endDrag(): void {
    if (this.#state.phase !== 'dragging') return;
    this.#state.hintEl.remove();
    this.#state = { phase: 'idle' };
    this.#rootEl.removeClass(DRAGGING_CLASS, SNAPPED_CLASS);
    const doc = this.#hostEl.ownerDocument;
    doc.removeEventListener('pointermove', this.#handlePointerMove);
    doc.removeEventListener('pointerup', this.#handlePointerUp);
    doc.removeEventListener('pointercancel', this.#handlePointerUp);
  }

  readonly #handleResizePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.#state.phase !== 'idle') return;
    const rootRect = this.#rootEl.getBoundingClientRect();
    const startHistoryHeight = this.#historyEl.getBoundingClientRect().height;
    if (startHistoryHeight <= 0) return;

    event.preventDefault();
    // Keep receiving moves and the release when the pointer crosses a widget iframe.
    this.#resizeHandleEl.setPointerCapture(event.pointerId);
    this.#state = {
      phase: 'resizing',
      pointerId: event.pointerId,
      startY: event.clientY,
      startHistoryHeight,
      chromeHeight: Math.max(0, rootRect.height - startHistoryHeight),
      origin: this.#rendered,
      draftHeight: this.#historyHeight,
    };
    this.#rootEl.addClass(RESIZING_CLASS);
    this.#resizeHandleEl.addClass(HANDLE_ACTIVE_CLASS);
    this.#hostEl.addClass(HOST_RESIZING_CLASS);
    const doc = this.#hostEl.ownerDocument;
    doc.addEventListener('pointermove', this.#handleResizeMove);
    doc.addEventListener('pointerup', this.#handleResizeUp);
    doc.addEventListener('pointercancel', this.#handleResizeUp);
  };

  readonly #handleResizeMove = (event: PointerEvent): void => {
    const state = this.#state;
    if (state.phase !== 'resizing' || event.pointerId !== state.pointerId) return;
    const deltaHeight = -(event.clientY - state.startY);
    state.draftHeight = this.#computeVerticalResize(
      state.startHistoryHeight,
      deltaHeight,
      state.origin.y,
      state.chromeHeight,
    );
    this.#renderHistoryHeight(state.draftHeight);
    this.#render(this.#clamp(state.origin));
  };

  readonly #handleResizeUp = (event: PointerEvent): void => {
    const state = this.#state;
    if (state.phase !== 'resizing' || event.pointerId !== state.pointerId) return;
    const { draftHeight } = state;
    this.#endResize();
    this.#commitHistoryHeight(draftHeight);
    this.#render(this.#clamp(this.#rendered));
  };

  #endResize(): void {
    if (this.#state.phase !== 'resizing') return;
    this.#state = { phase: 'idle' };
    this.#rootEl.removeClass(RESIZING_CLASS);
    this.#resizeHandleEl.removeClass(HANDLE_ACTIVE_CLASS);
    this.#hostEl.removeClass(HOST_RESIZING_CLASS);
    const doc = this.#hostEl.ownerDocument;
    doc.removeEventListener('pointermove', this.#handleResizeMove);
    doc.removeEventListener('pointerup', this.#handleResizeUp);
    doc.removeEventListener('pointercancel', this.#handleResizeUp);
  }

  #computeVerticalResize(
    startHistoryHeight: number,
    deltaHeight: number,
    offsetY: number,
    chromeHeight: number,
  ): number {
    const hostHeight = this.#hostSize().height;
    const inset = this.#inset();
    const availableHeight = Math.max(0, hostHeight - 2 * inset - offsetY - chromeHeight);
    const minHeight = Math.min(MIN_HISTORY_HEIGHT, availableHeight);
    return Math.round(clamp(startHistoryHeight + deltaHeight, minHeight, availableHeight));
  }

  readonly #handleResizeKeyDown = (event: KeyboardEvent): void => {
    if (this.#state.phase !== 'idle') return;
    if (event.key === 'Home') {
      event.preventDefault();
      this.#resetHistoryHeight();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const rootHeight = this.#rootEl.getBoundingClientRect().height;
    const startHistoryHeight = this.#historyEl.getBoundingClientRect().height;
    if (startHistoryHeight <= 0) return;
    const step = event.shiftKey ? LARGE_KEY_STEP : KEY_STEP;
    const deltaHeight = event.key === 'ArrowUp' ? step : -step;
    const height = this.#computeVerticalResize(
      startHistoryHeight,
      deltaHeight,
      this.#rendered.y,
      Math.max(0, rootHeight - startHistoryHeight),
    );
    this.#commitHistoryHeight(height);
    this.#render(this.#clamp(this.#rendered));
  };

  readonly #resetHistoryHeight = (): void => {
    if (this.#state.phase !== 'idle') return;
    this.#commitHistoryHeight(null);
    this.#apply();
  };

  #createHint(): HTMLElement {
    const hintEl = this.#hostEl.createDiv({ cls: HINT_CLASS, attr: { 'aria-hidden': 'true' } });
    const doc = this.#hostEl.ownerDocument;
    const svgEl = doc.createElementNS(SVG_NS, 'svg');
    svgEl.setAttribute('class', 'claudian-zen-dock-hint-shape');
    for (const cls of ['claudian-zen-dock-hint-glow', 'claudian-zen-dock-hint-outline']) {
      const pathEl = doc.createElementNS(SVG_NS, 'path');
      pathEl.setAttribute('class', cls);
      svgEl.appendChild(pathEl);
    }
    hintEl.appendChild(svgEl);
    return hintEl;
  }

  /** Measure the live surfaces with the height available at the dock, then restore the free layout. */
  #updateHint(dock: Offset): void {
    if (this.#state.phase !== 'dragging') return;
    const { hintEl } = this.#state;
    const clearance = this.#rootEl.style.getPropertyValue(BOTTOM_CLEARANCE_PROPERTY);
    this.#rootEl.style.setProperty(BOTTOM_CLEARANCE_PROPERTY, `${dock.y}px`);
    const rootRect = this.#rootEl.getBoundingClientRect();
    const view = this.#hostEl.ownerDocument.defaultView;
    const hostStyle = view?.getComputedStyle(this.#hostEl);
    const gap = pixels(hostStyle?.getPropertyValue(PADDING_PROPERTY)) / 2;
    const toBox = (rect: DOMRect, radius: number): OutlineBox => ({
      left: rect.left - rootRect.left - gap,
      top: rect.top - rootRect.top - gap,
      right: rect.right - rootRect.left + gap,
      bottom: rect.bottom - rootRect.top + gap,
      radius: radius + gap,
    });
    const composer = toBox(
      this.#composerEl.getBoundingClientRect(),
      pixels(hostStyle?.getPropertyValue(COMPOSER_RADIUS_PROPERTY)),
    );
    const drawerRect = this.#drawerEl.getBoundingClientRect();
    const drawer = drawerRect.height > 0
      ? toBox(drawerRect, pixels(view?.getComputedStyle(this.#drawerEl).borderTopLeftRadius))
      : null;
    // The drawer's open bottom stands on the composer's top edge.
    const d = dockOutlinePath(composer, drawer && { ...drawer, bottom: composer.top });

    this.#rootEl.style.setProperty(BOTTOM_CLEARANCE_PROPERTY, clearance);
    hintEl.style.bottom = `${this.#inset() + dock.y}px`;
    hintEl.style.width = `${Math.round(rootRect.width)}px`;
    hintEl.style.height = `${Math.round(rootRect.height)}px`;
    for (const pathEl of hintEl.querySelectorAll('path')) pathEl.setAttribute('d', d);
  }

  #snap(offset: Offset): Offset {
    const dock = this.#dockOffset();
    return Math.hypot(offset.x - dock.x, offset.y - dock.y) <= DOCK_SNAP_DISTANCE ? this.#clamp(dock) : offset;
  }

  /** Keys move in steps without the magnet, which would hold the panel in its dock; Home docks it. */
  readonly #handleKeyDown = (event: KeyboardEvent): void => {
    if (this.#state.phase === 'dragging') return;
    if (event.key === 'Home') {
      event.preventDefault();
      this.#dock();
      return;
    }
    const step = event.shiftKey ? LARGE_KEY_STEP : KEY_STEP;
    const delta = KEY_DELTAS[event.key];
    if (!delta) return;
    event.preventDefault();
    this.#commit(this.#clamp({ x: this.#rendered.x + delta.x * step, y: this.#rendered.y + delta.y * step }));
  };
}

const KEY_DELTAS: Partial<Record<string, Offset>> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: 1 },
  ArrowDown: { x: 0, y: -1 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundFraction(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
