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

interface PickerResults {
  readonly listEl: HTMLElement;
  /** Matches in display order; the first `options.length` are rendered. */
  readonly matches: readonly LinkedContentPickerItem[];
  /** The rendered rows; Enter and `aria-activedescendant` address only these. */
  readonly options: Array<{
    readonly item: LinkedContentPickerItem;
    readonly element: HTMLElement;
    readonly listener: () => void;
  }>;
  activeIndex: number;
}

/** Rows rendered at a time; scrolling or arrowing near the end of the loaded rows appends the next page. */
const PAGE_SIZE = 50;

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
  /** The shown query's results; null while none are shown. Each query gets a new one, so a replaced list's late events are ignored. */
  private results: PickerResults | null = null;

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
    this.searchInput.focus();
  }

  private readonly handleSearchInput = (): void => {
    if (!this.#getSearchQuery()) {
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
      const option = this.results?.options[this.results.activeIndex];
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
      this.#hidePickerResults();
      return;
    }
    const linkedPath = this.state?.path;
    const matches = this.items.filter(item => matchesLinkedContentQuery(item, query));
    // A linked choice beyond the first page leads it, so it is shown and active on open.
    const linkedIndex = matches.findIndex(item => item.path === linkedPath);
    if (linkedIndex >= PAGE_SIZE) matches.unshift(...matches.splice(linkedIndex, 1));
    this.#clearPickerResults();
    this.#showPickerResults();
    const listEl = this.pickerEl.createDiv({ cls: 'claudian-linked-content-picker-list' });
    listEl.setAttribute('id', this.listId);
    listEl.setAttribute('role', 'listbox');
    this.searchInput?.setAttribute('aria-controls', this.listId);
    listEl.setAttribute('aria-label', t('chat.linkedContent.choices'));
    const results: PickerResults = {
      listEl, matches, options: [], activeIndex: linkedIndex >= PAGE_SIZE ? 0 : Math.max(linkedIndex, 0),
    };
    this.results = results;

    if (matches.length === 0) {
      listEl.createDiv({
        cls: 'claudian-composer-dropdown-item is-empty claudian-linked-content-picker-empty',
        text: t('chat.linkedContent.noMatch'),
      });
      return;
    }
    // Loads the next page once less than half a viewport of unseen rows remains below.
    listEl.addEventListener('scroll', () => {
      if (this.results === results && listEl.scrollTop + 1.5 * listEl.clientHeight >= listEl.scrollHeight) {
        this.#appendPage(results);
      }
    });
    this.#appendPage(results);
  }

  /** Appends the next page of matches, if any remain. */
  #appendPage(results: PickerResults): void {
    const start = results.options.length;
    results.matches.slice(start, start + PAGE_SIZE).forEach((item, offset) => {
      const index = start + offset;
      const optionEl = results.listEl.createEl('button', {
        cls: 'claudian-composer-dropdown-item claudian-linked-content-picker-option',
        attr: {
          type: 'button',
          role: 'option',
          id: `${this.listId}-option-${index}`,
          'aria-label': `${item.label}. ${item.detail}`,
        },
      });
      this.#setOptionActive(optionEl, index === results.activeIndex);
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
      results.options.push({ item, element: optionEl, listener });
    });
  }

  /**
   * Updates only the rows the selection leaves and enters. Moving down past the loaded rows loads the next
   * page; moving up from the first row wraps to the last loaded row, so one key never renders the whole vault.
   */
  #moveActive(delta: number): void {
    const results = this.results;
    if (!results || results.options.length === 0) return;
    const previousEl = results.options[results.activeIndex]?.element;
    if (results.activeIndex + delta >= results.options.length && results.options.length < results.matches.length) {
      this.#appendPage(results);
    }
    const count = results.options.length;
    results.activeIndex = (results.activeIndex + delta + count) % count;
    const nextEl = results.options[results.activeIndex]?.element;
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
    this.#releaseResults();
  }

  #closePicker(returnFocus: boolean): void {
    if (!this.pickerEl) return;
    this.#releaseResults();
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

  #releaseResults(): void {
    const results = this.results;
    this.results = null;
    if (!results) return;
    for (const { element, listener } of results.options) {
      element.removeEventListener('click', listener);
    }
    results.listEl.remove();
  }

  #clearDom(): void {
    this.#closePicker(false);
    this.selectorButton?.removeEventListener('click', this.handleSelectorClick);
    this.selectorButton = null;
    this.selectorRow = null;
    this.mountEl.empty();
  }
}
