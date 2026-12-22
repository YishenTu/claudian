import { setIcon } from 'obsidian';

import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';
import { HoverCard } from '@/shared/components/HoverCard';

/** Per-turn context only; Linked content lives in the composer info row. */
export type ComposerContextSlot =
  | 'editor-selection'
  | 'browser-selection'
  | 'canvas-selection'
  | 'images';

export interface ComposerContextItem {
  id: string;
  label: string;
  /** Secondary text beside the label, such as a line range; it stays whole when the label truncates. */
  detail?: string;
  icon?: string;
  /** Picture source shown in place of the label. */
  thumbnail?: string;
  /** Defaults to the label and detail. */
  ariaLabel?: string;
  /** Fills the card shown while the item is hovered or keyboard-focused. */
  preview?: (cardEl: HTMLElement) => void;
  onActivate?: () => void;
  onRemove?: () => void;
}

export interface ComposerContextTrayOptions {
  onDidChange?: () => void;
}

const SLOT_ORDER: readonly ComposerContextSlot[] = [
  'editor-selection',
  'browser-selection',
  'canvas-selection',
  'images',
];

const ROW_OVERLAP_TOLERANCE = 1;

interface ContextTrayRow {
  top: number;
  bottom: number;
  firstIndex: number;
  lastIndex: number;
}

interface TrayMount {
  readonly items: Map<ComposerContextSlot, ComposerContextItem[]>;
  // Both collapsed and expanded trays need measurements, even on hosts without ResizeObserver.
  expanded: boolean;
  observer?: ResizeObserver;
  frame?: ScheduledAnimationFrame;
}

/**
 * Owns composer context layout while context managers retain their data and behavior.
 */
export class ComposerContextTray {
  private readonly containerEl: HTMLElement;
  private readonly options: ComposerContextTrayOptions;
  private mount: TrayMount | null;
  private readonly hoverCard = new HoverCard();
  private readonly stopFollowingWindow: () => void;

  get hasContent(): boolean { return Boolean(this.mount?.items.size); }

  get hasFocus(): boolean { return this.containerEl.contains(this.containerEl.ownerDocument.activeElement); }

  constructor(containerEl: HTMLElement, options: ComposerContextTrayOptions = {}) {
    this.containerEl = containerEl;
    this.options = options;
    this.mount = { items: new Map(), expanded: false };
    this.containerEl.addClass('claudian-context-row');
    this.stopFollowingWindow = containerEl.onWindowMigrated(() => this.closePreview());
    try {
      this.#observeSize(this.mount);
      this.render(this.mount);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  setItems(slot: ComposerContextSlot, items: readonly ComposerContextItem[]): void {
    const { mount } = this;
    if (!mount) return;
    if (items.length === 0) mount.items.delete(slot);
    else mount.items.set(slot, [...items]);
    this.render(mount);
  }

  clearItems(slot: ComposerContextSlot): void {
    const { mount } = this;
    if (mount?.items.delete(slot)) this.render(mount);
  }

  refreshLayout(): void {
    const { mount } = this;
    if (!mount) return;
    const allChips = Array.from(
      this.containerEl.querySelectorAll<HTMLElement>('.claudian-context-chip')
    );
    const moreButton = this.containerEl.querySelector<HTMLElement>('.claudian-context-more');
    if (!moreButton || allChips.length === 0) return;

    for (const chip of allChips) {
      chip.removeClass('claudian-context-chip--overflow-hidden');
    }
    if (moreButton !== this.containerEl.ownerDocument.activeElement) moreButton.addClass('claudian-hidden');
    // Chips that are not rendered (hidden by a presentation, or the whole tray undisplayed) occupy no row.
    const chips = allChips.filter(chip => chip.offsetParent !== null);
    if (chips.length === 0) return;

    const rows = this.#getRows(chips);
    // Collapsing keeps one row, or every selection row plus the first row of images below them.
    // A presentation that makes the groups inline puts everything on one row.
    const view = this.containerEl.ownerDocument.defaultView;
    const firstImage = chips.findIndex(chip => chip.dataset.contextSlot === 'images'
      && view?.getComputedStyle(chip.parentElement!).display !== 'inline');
    const lastVisibleRow = rows.find(row => row.lastIndex >= firstImage)!;
    const hasOverflow = rows[rows.length - 1] !== lastVisibleRow;
    if (!hasOverflow) {
      if (moreButton === this.containerEl.ownerDocument.activeElement) {
        this.containerEl.querySelector<HTMLElement>('.claudian-context-chip button')?.focus();
      }
      moreButton.addClass('claudian-hidden');
      mount.expanded = false;
      this.containerEl.removeClass('claudian-context-row--expanded');
      moreButton.setAttribute('aria-expanded', 'false');
      return;
    }

    moreButton.removeClass('claudian-hidden');
    if (mount.expanded) {
      this.containerEl.addClass('claudian-context-row--expanded');
      const label = t('chat.composer.showLess');
      moreButton.textContent = label;
      moreButton.setAttribute('aria-label', label);
      moreButton.setAttribute('aria-expanded', 'true');
      return;
    }

    this.containerEl.removeClass('claudian-context-row--expanded');
    moreButton.setAttribute('aria-expanded', 'false');

    let visibleCount = lastVisibleRow.lastIndex + 1;

    for (let index = visibleCount; index < chips.length; index++) {
      chips[index].addClass('claudian-context-chip--overflow-hidden');
    }

    // The count's own width decides whether it fits, so it is written before each measurement.
    const showHiddenCount = (): void => {
      const count = chips.length - visibleCount;
      moreButton.textContent = t('chat.composer.moreItems', { count });
      moreButton.setAttribute('aria-label', t('chat.composer.moreContext', { count }));
    };
    showHiddenCount();
    const minimumVisibleCount = lastVisibleRow.firstIndex + 1;
    while (visibleCount > minimumVisibleCount && moreButton.offsetTop >= lastVisibleRow.bottom) {
      visibleCount -= 1;
      chips[visibleCount].addClass('claudian-context-chip--overflow-hidden');
      showHiddenCount();
    }
  }

  /** Returns whether a preview was showing. */
  closePreview(): boolean {
    return this.hoverCard.close();
  }

  destroy(): void {
    const { mount } = this;
    if (!mount) return;
    this.mount = null;
    this.stopFollowingWindow();
    this.closePreview();
    if (mount.frame) cancelScheduledAnimationFrame(mount.frame);
    mount.observer?.disconnect();
    this.containerEl.empty();
    this.containerEl.removeClass('has-content');
    delete this.containerEl.dataset.contextSlots;
    this.containerEl.removeClass('claudian-context-row');
    this.containerEl.removeClass('claudian-context-row--expanded');
  }

  private render(mount: TrayMount): void {
    mount.expanded = false;
    this.hoverCard.close();
    const active = this.containerEl.ownerDocument.activeElement as HTMLElement | null;
    const oldButtons = Array.from(this.containerEl.querySelectorAll<HTMLElement>('button'));
    const oldIndex = active ? oldButtons.indexOf(active) : -1;
    const chip = oldIndex >= 0 ? active?.closest<HTMLElement>('.claudian-context-chip') : null;
    const focusedMore = oldIndex >= 0 && active?.classList.contains('claudian-context-more');
    const focusedRemove = active?.classList.contains('claudian-context-chip-remove');
    this.containerEl.empty();
    this.containerEl.removeClass('claudian-context-row--expanded');

    const entries = SLOT_ORDER.flatMap(slot =>
      (mount.items.get(slot) ?? []).map(item => ({ item, slot }))
    );
    this.containerEl.toggleClass('has-content', entries.length > 0);
    const filledSlots = SLOT_ORDER.filter(slot => mount.items.has(slot));
    if (filledSlots.length > 0) this.containerEl.dataset.contextSlots = filledSlots.join(' ');
    else delete this.containerEl.dataset.contextSlots;

    let groupEl = this.containerEl;
    for (const [index, { item, slot }] of entries.entries()) {
      if (index === 0 || (slot === 'images' && entries[index - 1].slot !== 'images')) {
        groupEl = this.containerEl.createDiv({ cls: 'claudian-context-group' });
      }
      this.#renderItem(groupEl, slot, item);
    }

    if (entries.length > 0) {
      const moreButton = groupEl.createEl('button', {
        cls: 'claudian-context-more claudian-hidden',
        attr: {
          type: 'button',
          'aria-expanded': 'false',
        },
      });
      moreButton.addEventListener('click', () => {
        mount.expanded = !mount.expanded;
        this.refreshLayout();
        this.options.onDidChange?.();
      });
    }

    this.options.onDidChange?.();
    if (oldIndex >= 0) {
      const buttons = Array.from(this.containerEl.querySelectorAll<HTMLElement>('button'));
      const more = this.containerEl.querySelector<HTMLElement>('.claudian-context-more');
      const same = focusedMore ? more : buttons.find(button => {
        const candidate = button.closest<HTMLElement>('.claudian-context-chip');
        return candidate?.dataset.contextSlot === chip?.dataset.contextSlot
          && candidate?.dataset.contextId === chip?.dataset.contextId
          && button.classList.contains('claudian-context-chip-remove') === focusedRemove;
      });
      const target = same ?? buttons[Math.min(oldIndex, buttons.length - 1)];
      this.refreshLayout();
      if (target?.closest('.claudian-context-chip--overflow-hidden')) {
        mount.expanded = true;
        this.refreshLayout();
      }
      const visibleTarget = target?.classList.contains('claudian-hidden') ? buttons.find(button => button !== more) : target;
      visibleTarget?.focus();
    }
    this.#scheduleLayout();
  }

  #renderItem(groupEl: HTMLElement, slot: ComposerContextSlot, item: ComposerContextItem): void {
    const chipEl = groupEl.createDiv({
      cls: slot === 'images' ? 'claudian-context-chip claudian-context-chip--image' : 'claudian-context-chip',
    });
    chipEl.dataset.contextSlot = slot;
    chipEl.dataset.contextId = item.id;

    const contentEl = item.onActivate
      ? chipEl.createEl('button', {
        cls: 'claudian-context-chip-main',
        attr: { type: 'button' },
      })
      : chipEl.createSpan({ cls: 'claudian-context-chip-main' });

    const name = item.ariaLabel ?? (item.detail ? `${item.label}, ${item.detail}` : item.label);
    contentEl.setAttribute('aria-label', name);
    if (item.onActivate) {
      contentEl.addEventListener('click', () => {
        this.hoverCard.close();
        item.onActivate?.();
      });
    }

    if (item.icon) {
      const iconEl = contentEl.createSpan({ cls: 'claudian-context-chip-icon' });
      setIcon(iconEl, item.icon);
    }

    if (item.thumbnail) contentEl.createEl('img', { attr: { alt: '', src: item.thumbnail, draggable: 'false' } });
    else contentEl.createSpan({ cls: 'claudian-context-chip-label', text: item.label });
    if (item.detail) contentEl.createSpan({ cls: 'claudian-context-chip-detail', text: item.detail });
    if (item.preview) this.hoverCard.attach(contentEl, item.preview);

    if (item.onRemove) {
      const removeButton = chipEl.createEl('button', {
        cls: 'claudian-context-chip-remove',
        text: '\u00D7',
        attr: {
          type: 'button',
          'aria-label': t('chat.removeItem', { item: name }),
        },
      });
      removeButton.addEventListener('click', item.onRemove);
    }
  }

  #getRows(chips: readonly HTMLElement[]): ContextTrayRow[] {
    const rows: ContextTrayRow[] = [];
    for (const [index, chip] of chips.entries()) {
      const top = chip.offsetTop;
      const height = chip.offsetHeight > 0 ? chip.offsetHeight : 1;
      const bottom = top + height;
      const row = rows.find(candidate =>
        top < candidate.bottom + ROW_OVERLAP_TOLERANCE
        && bottom > candidate.top - ROW_OVERLAP_TOLERANCE
      );
      if (row) {
        row.top = Math.min(row.top, top);
        row.bottom = Math.max(row.bottom, bottom);
        row.lastIndex = index;
      } else {
        rows.push({ top, bottom, firstIndex: index, lastIndex: index });
      }
    }
    return rows.sort((left, right) => left.top - right.top);
  }

  #scheduleLayout(): void {
    const { mount } = this;
    if (!mount) return;
    if (mount.frame) cancelScheduledAnimationFrame(mount.frame);
    mount.frame = scheduleAnimationFrame(() => {
      mount.frame = undefined;
      this.refreshLayout();
    }, this.containerEl.ownerDocument.defaultView);
  }

  #observeSize(mount: TrayMount): void {
    const ResizeObserverConstructor = this.containerEl.ownerDocument.defaultView?.ResizeObserver;
    if (typeof ResizeObserverConstructor !== 'function') return;

    mount.observer = new ResizeObserverConstructor(() => this.#scheduleLayout());
    mount.observer.observe(this.containerEl);
  }
}
