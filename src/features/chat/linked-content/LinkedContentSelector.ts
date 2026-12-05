import { setIcon } from 'obsidian';

import {
  type LinkedContentPickerItem,
  matchesLinkedContentQuery,
} from '@/features/chat/linked-content/LinkedContentPickerSource';
import { t } from '@/i18n/i18n';

export interface LinkedContentSelectorState {
  readonly mode: 'auto-draft' | 'explicit-draft' | 'submitting' | 'locked';
  readonly path: string | null;
  readonly label: string | null;
}

export interface LinkedContentSelectorOptions {
  readonly listItems: () => readonly LinkedContentPickerItem[];
  readonly onSelect: (path: string | null) => void;
}

let linkedContentSelectorSequence = 0;

/** Matches beyond this many are counted, not rendered; the linked choice is still rendered after them. */
const RENDERED_MATCH_LIMIT = 50;

export class LinkedContentSelector {
  private readonly prefixId = `claudian-linked-content-prefix-${++linkedContentSelectorSequence}`;
  private readonly listId = `${this.prefixId}-list`;
  private selectorRow: HTMLElement | null = null;
  private selectorButton: HTMLButtonElement | null = null;
  private pickerEl: HTMLElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private pickerKeyTarget: Window | null = null;
  private destroyed = false;
  private state: LinkedContentSelectorState | null = null;
  private items: readonly LinkedContentPickerItem[] = [];
  private activeIndex = 0;
  /** The rendered rows; arrows, Enter, and `aria-activedescendant` address only these. */
  private readonly renderedOptions: Array<{
    readonly item: LinkedContentPickerItem;
    readonly element: HTMLElement;
    readonly listener: () => void;
  }> = [];

  constructor(
    private readonly mountEl: HTMLElement,
    private readonly options: LinkedContentSelectorOptions,
  ) {}

  render(state: LinkedContentSelectorState): void {
    if (this.destroyed) return;
    this.state = state;
    if (state.mode === 'submitting' || state.mode === 'locked') {
      this.#clearDom();
      return;
    }
    if (!this.selectorButton) this.#buildSelectorButton();
    this.#updateSelectorButton();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.#clearDom();
    this.state = null;
  }

  #buildSelectorButton(): void {
    this.selectorRow = this.mountEl.createDiv({ cls: 'claudian-linked-content-selector-row' });
    const iconEl = this.selectorRow.createSpan({ cls: 'claudian-linked-content-selector-icon' });
    setIcon(iconEl, 'link');
    const prefixEl = this.selectorRow.createSpan({
      cls: 'claudian-linked-content-selector-prefix',
      text: t('chat.linkedContent.label'),
    });
    prefixEl.setAttribute('id', this.prefixId);
    this.selectorButton = this.selectorRow.createEl('button', {
      cls: 'claudian-linked-content-selector',
      attr: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
    });
    this.selectorButton.addEventListener('click', this.handleSelectorClick);
  }

  #updateSelectorButton(): void {
    if (!this.selectorButton || !this.state) return;
    const value = this.state.label ?? t('common.none');
    this.selectorButton.setText(value);
  }

  private readonly handleSelectorClick = (): void => {
    if (this.pickerEl) {
      this.#closePicker(true);
      return;
    }
    this.#openPicker();
  };

  #openPicker(): void {
    if (this.destroyed || !this.selectorButton || !this.selectorRow) return;
    const selectorRect = this.selectorButton.getBoundingClientRect();
    this.selectorButton.setAttribute('aria-expanded', 'true');
    this.selectorRow.addClass('is-editing');
    this.searchInput = this.selectorRow.createEl('input', {
      cls: 'claudian-linked-content-picker-search',
      attr: {
        type: 'text',
        role: 'combobox',
        'aria-expanded': 'false',
        'aria-labelledby': this.prefixId,
        autocomplete: 'off',
        'aria-autocomplete': 'list',
        'aria-haspopup': 'listbox',
      },
    });
    this.searchInput.addEventListener('input', this.handleSearchInput);
    this.searchInput.addEventListener('keydown', this.handleSearchKeydown);
    this.#sizeSearchInputToSelector(selectorRect);
    this.pickerEl = this.mountEl.createDiv({
      cls: 'claudian-composer-dropdown claudian-linked-content-picker',
    });
    this.pickerEl.addEventListener('keydown', this.handlePickerBoundaryKeydown);
    this.pickerKeyTarget = this.mountEl.ownerDocument.defaultView;
    this.pickerKeyTarget?.addEventListener('keydown', this.handleWindowKeydown, true);
    this.items = this.options.listItems();
    this.activeIndex = 0;
    this.searchInput.focus();
  }

  private readonly handleSearchInput = (): void => {
    if (!this.#getSearchQuery()) {
      this.activeIndex = 0;
      this.#hidePickerResults();
      return;
    }
    this.#filterAndRenderItems();
  };

  private readonly handleSearchKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.#closePicker(true);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.#moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.#moveActive(-1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const option = this.renderedOptions[this.activeIndex];
      if (option) this.select(option.item);
    }
  };

  private readonly handlePickerBoundaryKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key !== 'Escape' || event.target === this.searchInput) return;
    event.preventDefault();
    event.stopPropagation();
    this.#closePicker(true);
  };

  private readonly handleWindowKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key !== 'Escape' || !this.pickerEl) return;
    event.preventDefault();
    event.stopPropagation();
    this.#closePicker(true);
  };

  #filterAndRenderItems(): void {
    if (!this.pickerEl) return;
    const query = this.#getSearchQuery();
    if (!query) {
      this.activeIndex = 0;
      this.#hidePickerResults();
      return;
    }
    const linkedPath = this.state?.path;
    const rendered: LinkedContentPickerItem[] = [];
    let linkedBeyondLimit: LinkedContentPickerItem | null = null;
    let matchCount = 0;
    for (const item of this.items) {
      if (!matchesLinkedContentQuery(item, query)) continue;
      matchCount += 1;
      if (rendered.length < RENDERED_MATCH_LIMIT) {
        rendered.push(item);
      } else if (linkedBeyondLimit === null && item.path === linkedPath) {
        linkedBeyondLimit = item;
      }
    }
    if (linkedBeyondLimit) rendered.push(linkedBeyondLimit);
    const selectedIndex = rendered.findIndex(item => item.path === linkedPath);
    this.activeIndex = selectedIndex >= 0 ? selectedIndex : 0;
    this.#renderItems(rendered, matchCount - rendered.length);
  }

  #renderItems(items: readonly LinkedContentPickerItem[], unrenderedMatchCount: number): void {
    if (!this.pickerEl) return;
    this.#clearPickerResults();
    this.#showPickerResults();
    const listEl = this.pickerEl.createDiv({ cls: 'claudian-linked-content-picker-list' });
    listEl.setAttribute('id', this.listId);
    listEl.setAttribute('role', 'listbox');
    this.searchInput?.setAttribute('aria-controls', this.listId);
    listEl.setAttribute('aria-label', t('chat.linkedContent.choices'));

    if (items.length === 0) {
      listEl.createDiv({
        cls: 'claudian-composer-dropdown-item is-empty claudian-linked-content-picker-empty',
        text: t('chat.linkedContent.noMatch'),
      });
      return;
    }

    items.forEach((item, index) => {
      const optionEl = listEl.createEl('button', {
        cls: 'claudian-composer-dropdown-item claudian-linked-content-picker-option',
        attr: {
          type: 'button',
          role: 'option',
          id: `${this.listId}-option-${index}`,
          'aria-label': `${item.label}. ${item.detail}`,
        },
      });
      this.#setOptionActive(optionEl, index === this.activeIndex);
      const iconEl = optionEl.createSpan({
        cls: 'claudian-composer-dropdown-icon claudian-linked-content-picker-option-icon',
      });
      setIcon(iconEl, item.icon);
      const textEl = optionEl.createSpan({
        cls: 'claudian-composer-dropdown-copy claudian-linked-content-picker-option-text',
      });
      textEl.createSpan({
        cls: 'claudian-composer-dropdown-label claudian-linked-content-picker-option-label',
        text: item.label,
      });
      textEl.createSpan({
        cls: 'claudian-composer-dropdown-detail claudian-linked-content-picker-option-path',
        text: item.detail,
      });
      const listener = (): void => this.select(item);
      optionEl.addEventListener('click', listener);
      this.renderedOptions.push({ item, element: optionEl, listener });
    });

    if (unrenderedMatchCount > 0) {
      // Outside the listbox, which may own only options.
      this.pickerEl.createDiv({
        cls: 'claudian-linked-content-picker-empty claudian-linked-content-picker-more',
        text: t('chat.linkedContent.moreMatches', { count: unrenderedMatchCount }),
      });
    }
  }

  /** Updates only the rows the selection leaves and enters. */
  #moveActive(delta: number): void {
    const count = this.renderedOptions.length;
    if (count === 0) return;
    const previousEl = this.renderedOptions[this.activeIndex]?.element;
    this.activeIndex = (this.activeIndex + delta + count) % count;
    const nextEl = this.renderedOptions[this.activeIndex]?.element;
    if (previousEl) this.#setOptionActive(previousEl, false);
    if (!nextEl) return;
    this.#setOptionActive(nextEl, true);
    nextEl.scrollIntoView({ block: 'nearest' });
  }

  #setOptionActive(optionEl: HTMLElement, active: boolean): void {
    optionEl.toggleClass('is-selected', active);
    optionEl.setAttribute('aria-selected', String(active));
    if (active) this.searchInput?.setAttribute('aria-activedescendant', optionEl.id);
  }

  private select(item: LinkedContentPickerItem): void {
    this.options.onSelect(item.path);
    this.#closePicker(true);
  }

  #getSearchQuery(): string {
    return (this.searchInput?.value ?? '').trim().toLocaleLowerCase();
  }

  #sizeSearchInputToSelector(selectorRect: DOMRect): void {
    if (!this.searchInput) return;
    const fallbackWidth = Math.max(1, Array.from(this.state?.label || t('common.none')).length);
    this.searchInput.style.width = selectorRect.width > 0
      ? `${selectorRect.width}px`
      : `${fallbackWidth}ch`;
    if (selectorRect.height > 0) {
      this.searchInput.style.height = `${selectorRect.height}px`;
    }
  }

  #showPickerResults(): void {
    this.searchInput?.setAttribute('aria-expanded', 'true');
    this.pickerEl?.addClass('is-visible');
  }

  #hidePickerResults(): void {
    this.#clearPickerResults();
    this.searchInput?.setAttribute('aria-expanded', 'false');
    this.pickerEl?.removeClass('is-visible');
  }

  #clearPickerResults(): void {
    this.searchInput?.removeAttribute('aria-activedescendant');
    this.searchInput?.removeAttribute('aria-controls');
    if (!this.pickerEl) return;
    this.#clearRenderedOptions();
    this.pickerEl.querySelector('.claudian-linked-content-picker-list')?.remove();
    this.pickerEl.querySelector('.claudian-linked-content-picker-more')?.remove();
  }

  #closePicker(returnFocus: boolean): void {
    if (!this.pickerEl) return;
    this.#clearRenderedOptions();
    this.searchInput?.removeEventListener('input', this.handleSearchInput);
    this.searchInput?.removeEventListener('keydown', this.handleSearchKeydown);
    this.searchInput?.remove();
    this.selectorRow?.removeClass('is-editing');
    this.pickerEl.removeEventListener('keydown', this.handlePickerBoundaryKeydown);
    this.pickerKeyTarget?.removeEventListener('keydown', this.handleWindowKeydown, true);
    this.pickerKeyTarget = null;
    this.searchInput = null;
    this.pickerEl.remove();
    this.pickerEl = null;
    this.selectorButton?.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.selectorButton?.focus();
  }

  #clearRenderedOptions(): void {
    for (const { element, listener } of this.renderedOptions) {
      element.removeEventListener('click', listener);
    }
    this.renderedOptions.length = 0;
  }

  #clearDom(): void {
    this.#closePicker(false);
    this.selectorButton?.removeEventListener('click', this.handleSelectorClick);
    this.selectorButton = null;
    this.selectorRow = null;
    this.mountEl.empty();
  }
}
