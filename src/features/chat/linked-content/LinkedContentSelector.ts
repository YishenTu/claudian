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

interface OpenPicker {
  readonly pickerEl: HTMLElement;
  readonly searchInput: HTMLInputElement;
  readonly keyTarget: Window | null;
  readonly items: readonly LinkedContentPickerItem[];
  // A new result set for every query lets us ignore scroll events from replaced lists.
  results: PickerResults | null;
}

type Selector =
  | { phase: 'hidden' | 'destroyed' }
  | {
    phase: 'mounted';
    row: HTMLElement;
    button: HTMLButtonElement;
    value: LinkedContentSelectorState;
    picker: OpenPicker | null;
  };

/** Rows rendered at a time; scrolling or arrowing near the end of the loaded rows appends the next page. */
const PAGE_SIZE = 50;

export class LinkedContentSelector {
  private readonly prefixId = `claudian-linked-content-prefix-${++linkedContentSelectorSequence}`;
  private readonly listId = `${this.prefixId}-list`;
  private selector: Selector = { phase: 'hidden' };

  private get picker(): OpenPicker | null {
    return this.selector.phase === 'mounted' ? this.selector.picker : null;
  }

  constructor(
    private readonly mountEl: HTMLElement,
    private readonly options: LinkedContentSelectorOptions,
  ) {}

  render(state: LinkedContentSelectorState): void {
    if (this.selector.phase === 'destroyed') return;
    if (state.mode === 'submitting' || state.mode === 'locked') {
      this.#clearDom('hidden');
      return;
    }
    if (this.selector.phase !== 'mounted') this.selector = this.#buildSelectorButton(state);
    this.selector.value = state;
    this.selector.button.setText(state.label ?? t('common.none'));
  }

  destroy(): void {
    this.#clearDom('destroyed');
  }

  #buildSelectorButton(value: LinkedContentSelectorState): Extract<Selector, { phase: 'mounted' }> {
    const row = this.mountEl.createDiv({ cls: 'claudian-linked-content-selector-row' });
    const iconEl = row.createSpan({ cls: 'claudian-linked-content-selector-icon' });
    setIcon(iconEl, 'link');
    const prefixEl = row.createSpan({
      cls: 'claudian-linked-content-selector-prefix',
      text: t('chat.linkedContent.label'),
    });
    prefixEl.setAttribute('id', this.prefixId);
    const button = row.createEl('button', {
      cls: 'claudian-linked-content-selector',
      attr: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
    });
    button.addEventListener('click', this.handleSelectorClick);
    return { phase: 'mounted', row, button, value, picker: null };
  }

  private readonly handleSelectorClick = (): void => {
    if (this.picker) {
      this.#closePicker(true);
      return;
    }
    this.#openPicker();
  };

  #openPicker(): void {
    if (this.selector.phase !== 'mounted') return;
    const { row, button, value } = this.selector;
    const selectorRect = button.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    row.addClass('is-editing');
    const searchInput = row.createEl('input', {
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
    searchInput.addEventListener('input', this.handleSearchInput);
    searchInput.addEventListener('keydown', this.handleSearchKeydown);
    this.#sizeSearchInputToSelector(searchInput, selectorRect, value.label);
    const pickerEl = this.mountEl.createDiv({
      cls: 'claudian-composer-dropdown claudian-linked-content-picker',
    });
    pickerEl.addEventListener('keydown', this.handlePickerBoundaryKeydown);
    const keyTarget = this.mountEl.ownerDocument.defaultView;
    keyTarget?.addEventListener('keydown', this.handleWindowKeydown, true);
    this.selector.picker = { pickerEl, searchInput, keyTarget, items: this.options.listItems(), results: null };
    searchInput.focus();
  }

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
      const results = this.picker?.results;
      const option = results?.options[results.activeIndex];
      if (option) this.select(option.item);
    }
  };

  private readonly handlePickerBoundaryKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key !== 'Escape' || event.target === this.picker?.searchInput) return;
    event.preventDefault();
    event.stopPropagation();
    this.#closePicker(true);
  };

  private readonly handleWindowKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key !== 'Escape' || !this.picker) return;
    event.preventDefault();
    event.stopPropagation();
    this.#closePicker(true);
  };

  private readonly handleSearchInput = (): void => {
    if (this.selector.phase !== 'mounted' || !this.selector.picker) return;
    const { value, picker } = this.selector;
    const { searchInput, pickerEl } = picker;
    const query = searchInput.value.trim().toLocaleLowerCase();
    this.#releaseResults(picker);
    searchInput.setAttribute('aria-expanded', String(!!query));
    pickerEl.toggleClass('is-visible', !!query);
    if (!query) return;
    const linkedPath = value.path;
    const matches = picker.items.filter(item => matchesLinkedContentQuery(item, query));
    // A linked choice beyond the first page leads it, so it is shown and active on open.
    const linkedIndex = matches.findIndex(item => item.path === linkedPath);
    if (linkedIndex >= PAGE_SIZE) matches.unshift(...matches.splice(linkedIndex, 1));
    const listEl = pickerEl.createDiv({ cls: 'claudian-linked-content-picker-list' });
    listEl.setAttribute('id', this.listId);
    listEl.setAttribute('role', 'listbox');
    searchInput.setAttribute('aria-controls', this.listId);
    listEl.setAttribute('aria-label', t('chat.linkedContent.choices'));
    const results: PickerResults = {
      listEl, matches, options: [], activeIndex: linkedIndex >= PAGE_SIZE ? 0 : Math.max(linkedIndex, 0),
    };
    picker.results = results;

    if (matches.length === 0) {
      listEl.createDiv({
        cls: 'claudian-composer-dropdown-item is-empty claudian-linked-content-picker-empty',
        text: t('chat.linkedContent.noMatch'),
      });
      return;
    }
    // Loads the next page once less than half a viewport of unseen rows remains below.
    listEl.addEventListener('scroll', () => {
      if (picker.results === results && listEl.scrollTop + 1.5 * listEl.clientHeight >= listEl.scrollHeight) {
        this.#appendPage(results);
      }
    });
    this.#appendPage(results);
  };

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
    const results = this.picker?.results;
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
    if (active) this.picker?.searchInput.setAttribute('aria-activedescendant', optionEl.id);
  }

  private select(item: LinkedContentPickerItem): void {
    this.options.onSelect(item.path);
    this.#closePicker(true);
  }

  #sizeSearchInputToSelector(searchInput: HTMLInputElement, selectorRect: DOMRect, label: string | null): void {
    const fallbackWidth = Math.max(1, Array.from(label || t('common.none')).length);
    searchInput.style.width = selectorRect.width > 0
      ? `${selectorRect.width}px`
      : `${fallbackWidth}ch`;
    if (selectorRect.height > 0) {
      searchInput.style.height = `${selectorRect.height}px`;
    }
  }

  #closePicker(returnFocus: boolean): void {
    if (this.selector.phase !== 'mounted' || !this.selector.picker) return;
    const { picker, row, button } = this.selector;
    this.selector.picker = null;
    this.#releaseResults(picker);
    picker.searchInput.removeEventListener('input', this.handleSearchInput);
    picker.searchInput.removeEventListener('keydown', this.handleSearchKeydown);
    picker.searchInput.remove();
    row.removeClass('is-editing');
    picker.pickerEl.removeEventListener('keydown', this.handlePickerBoundaryKeydown);
    picker.keyTarget?.removeEventListener('keydown', this.handleWindowKeydown, true);
    picker.pickerEl.remove();
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus) button.focus();
  }

  #releaseResults(picker: OpenPicker): void {
    picker.searchInput.removeAttribute('aria-activedescendant');
    picker.searchInput.removeAttribute('aria-controls');
    const { results } = picker;
    picker.results = null;
    if (!results) return;
    for (const { element, listener } of results.options) {
      element.removeEventListener('click', listener);
    }
    results.listEl.remove();
  }

  #clearDom(phase: 'hidden' | 'destroyed'): void {
    if (this.selector.phase === 'destroyed') return;
    if (this.selector.phase === 'mounted') {
      this.#closePicker(false);
      this.selector.button.removeEventListener('click', this.handleSelectorClick);
    }
    this.selector = { phase };
    this.mountEl.empty();
  }
}
