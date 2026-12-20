import type { App, ItemView } from 'obsidian';

import type { CanvasSelectionContext } from '@/core/prompt/canvasContext';
import type { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { revealSelectionLeaf, selectionSourceName } from '@/features/chat/input/selectionSource';
import { t } from '@/i18n/i18n';

type CanvasSelectionNode = { id?: unknown };

type CanvasViewLike = ItemView & {
  canvas?: {
    selection?: Set<CanvasSelectionNode>;
  };
  file?: {
    path?: unknown;
  };
};

export class CanvasSelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private onUserSelectionChanged: (() => void) | null;
  private storedSelection: { source: CanvasViewLike; context: CanvasSelectionContext } | null = null;

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onUserSelectionChanged?: () => void,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
  }

  /** One polling tick; ComposerSelections owns the cadence. */
  poll(): void {
    const canvasView = this.#getCanvasView();
    const stored = this.storedSelection;
    if (!canvasView) {
      const activeView = this.app.workspace.getMostRecentLeaf?.()?.view;
      const ownInputHandoff = this.#isComposerFocused()
        && activeView?.containerEl?.contains(this.inputEl)
        && stored && stored.source.file?.path === stored.context.canvasPath
        && this.app.workspace.getLeavesOfType('canvas').some(leaf => leaf.view === stored.source);
      if (!ownInputHandoff) this.#clearSelection();
      return;
    }

    const canvas = canvasView.canvas;
    if (!canvas?.selection) return;

    const selection = canvas.selection;
    const canvasPath = canvasView.file?.path;
    if (typeof canvasPath !== 'string' || !canvasPath) return;

    const nodeIds = [...selection]
      .map(node => node.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    if (nodeIds.length > 0) {
      const sameSelection = stored?.source === canvasView
        && stored.context.canvasPath === canvasPath
        && stored.context.nodeIds.length === nodeIds.length
        && stored.context.nodeIds.every(id => nodeIds.includes(id));

      if (!sameSelection) {
        this.storedSelection = { source: canvasView, context: { canvasPath, nodeIds } };
        this.updateIndicator();
        this.onUserSelectionChanged?.();
      }
    } else if (!this.#isComposerFocused()
      || stored?.source !== canvasView || stored.context.canvasPath !== canvasPath) {
      this.#clearSelection();
    }
  }

  #isComposerFocused(): boolean {
    return this.inputEl.contains(this.inputEl.ownerDocument.activeElement) || this.contextTray.hasFocus;
  }

  #getCanvasView(): CanvasViewLike | null {
    const activeLeaf = this.app.workspace.getMostRecentLeaf?.();
    const activeView = activeLeaf?.view as CanvasViewLike | undefined;
    if (activeView?.getViewType?.() === 'canvas' && activeView.file) {
      return activeView;
    }

    return null;
  }

  private updateIndicator(): void {
    if (this.storedSelection) {
      const { source, context: { canvasPath, nodeIds } } = this.storedSelection;
      const count = nodeIds.length;
      this.contextTray.setItems('canvas-selection', [{
        id: 'canvas-selection',
        label: selectionSourceName(canvasPath),
        detail: t(count === 1 ? 'chat.selectedContext.node' : 'chat.selectedContext.nodes', { count }),
        icon: 'network',
        onActivate: () => { void revealSelectionLeaf(this.app, leaf => leaf.view === source); },
        onRemove: () => {
          this.clear();
          this.onUserSelectionChanged?.();
        },
      }]);
    } else {
      this.contextTray.clearItems('canvas-selection');
    }
  }

  getContext(): CanvasSelectionContext | null {
    return this.storedSelection?.context ?? null;
  }

  #clearSelection(): void {
    if (!this.storedSelection) return;
    this.clear();
    this.onUserSelectionChanged?.();
  }

  clear(): void {
    this.storedSelection = null;
    this.updateIndicator();
  }
}
