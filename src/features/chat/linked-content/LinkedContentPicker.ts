import { setIcon } from 'obsidian';

import type { LinkedContentPickerItem } from '@/features/chat/linked-content/LinkedContentPickerSource';
import type { ContextPopover } from '@/features/chat/utils/ContextPopover';
import { t } from '@/i18n/i18n';
import { createDropdownText, renderDropdownText, vaultRowText } from '@/shared/composer-dropdown/dropdownText';

export interface LinkedContentPickerOptions {
  readonly items: readonly LinkedContentPickerItem[];
  readonly linkedPath: string | null;
  /** Null removes the link. */
  onSelect(path: string | null): void;
}

interface PickerResults {
  readonly query: string;
  readonly listEl: HTMLElement;
  /** Matches in display order; the first `rows.length` are rendered. */
  readonly matches: readonly LinkedContentPickerItem[];
  /** The rendered rows; Enter and `aria-activedescendant` address only these. */
  readonly rows: Array<{ readonly item: LinkedContentPickerItem; readonly element: HTMLElement }>;
  activeIndex: number;
}

let pickerSequence = 0;

/** Rows rendered at a time; scrolling or arrowing near the end of the loaded rows appends the next page. */
const PAGE_SIZE = 50;

/** Searches the vault for the file or folder a draft links, and can remove the current link. */
export class LinkedContentPicker {
  readonly #searchEl: HTMLInputElement;
  readonly #resultsEl: HTMLElement;
  readonly #listId = `claudian-linked-content-list-${++pickerSequence}`;
  #results: PickerResults;

  constructor(private readonly popover: ContextPopover, private readonly options: LinkedContentPickerOptions) {
    const { el } = popover;
    this.#searchEl = el.createEl('input', {
      cls: 'claudian-linked-content-picker-search',
      attr: {
        type: 'text',
        role: 'combobox',
        placeholder: t('chat.context.link'),
        'aria-label': t('chat.linkedContent.label'),
        'aria-controls': this.#listId,
        autocomplete: 'off',
        'aria-autocomplete': 'list',
        'aria-haspopup': 'listbox',
      },
    });
    this.#searchEl.addEventListener('input', () => { this.#results = this.#search(); });
    this.#searchEl.addEventListener('keydown', this.#onKeydown);
    this.#resultsEl = el.createDiv({ cls: 'claudian-linked-content-picker-results' });
    if (options.linkedPath !== null) {
      const removeEl = el.createEl('button', {
        cls: 'claudian-context-popover-item claudian-linked-content-picker-remove', attr: { type: 'button' },
      });
      setIcon(removeEl.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } }), 'x');
      removeEl.createSpan({ cls: 'claudian-context-popover-label', text: t('chat.context.removeLink') });
      removeEl.addEventListener('click', () => this.#select(null));
    }
    popover.position();
    this.#results = this.#search();
    this.#searchEl.focus({ preventScroll: true });
  }

  #select(path: string | null): void {
    this.options.onSelect(path);
    this.popover.close(true);
  }

  readonly #onKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.#moveActive(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = this.#results.rows[this.#results.activeIndex];
      if (row) this.#select(row.item.path);
    }
  };

  #search(): PickerResults {
    const query = this.#searchEl.value.trim().toLocaleLowerCase();
    const matches = query ? this.options.items.filter(item => item.searchPath.includes(query)) : [...this.options.items];
    // A linked choice beyond the first page leads it, so it is shown and active on open.
    const linkedIndex = matches.findIndex(item => item.path === this.options.linkedPath);
    if (linkedIndex >= PAGE_SIZE) matches.unshift(...matches.splice(linkedIndex, 1));
    this.#resultsEl.empty();
    this.#searchEl.removeAttribute('aria-activedescendant');
    this.#searchEl.setAttribute('aria-expanded', String(matches.length > 0));
    const listEl = this.#resultsEl.createDiv({
      cls: 'claudian-linked-content-picker-list',
      attr: { id: this.#listId, role: 'listbox', 'aria-label': t('chat.linkedContent.choices') },
    });
    const results: PickerResults = {
      query, listEl, matches, rows: [], activeIndex: linkedIndex >= PAGE_SIZE ? 0 : Math.max(linkedIndex, 0),
    };
    if (matches.length === 0) {
      listEl.hidden = true;
      this.#resultsEl.createDiv({
        cls: 'claudian-linked-content-picker-empty', text: t('chat.linkedContent.noMatch'), attr: { role: 'status' },
      });
      return results;
    }
    // Loads the next page once less than half a viewport of unseen rows remains below.
    listEl.addEventListener('scroll', () => {
      if (this.#results === results && listEl.scrollTop + 1.5 * listEl.clientHeight >= listEl.scrollHeight) {
        this.#appendPage(results);
      }
    });
    this.#appendPage(results);
    if (results.activeIndex > 0) results.rows[results.activeIndex].element.scrollIntoView({ block: 'nearest' });
    return results;
  }

  /** Appends the next page of matches, if any remain. */
  #appendPage(results: PickerResults): void {
    const start = results.rows.length;
    results.matches.slice(start, start + PAGE_SIZE).forEach((item, offset) => {
      const index = start + offset;
      const text = vaultRowText(item.path, results.query, item.kind === 'folder');
      const element = results.listEl.createEl('button', {
        cls: 'claudian-context-popover-item claudian-linked-content-picker-option is-vault-entry',
        attr: {
          type: 'button',
          role: 'option',
          tabindex: '-1',
          id: `${this.#listId}-option-${index}`,
          'aria-label': text.ariaLabel,
        },
      });
      setIcon(element.createSpan({ cls: 'claudian-context-popover-icon', attr: { 'aria-hidden': 'true' } }), item.icon);
      renderDropdownText(createDropdownText(element, text.detail), text, true);
      if (item.path === this.options.linkedPath) {
        element.setAttribute('aria-current', 'true');
        setIcon(element.createSpan({ cls: 'claudian-context-popover-check', attr: { 'aria-hidden': 'true' } }), 'check');
      }
      element.addEventListener('click', () => this.#select(item.path));
      results.rows.push({ item, element });
      this.#setRowActive(element, index === results.activeIndex);
    });
  }

  /**
   * Updates only the rows the selection leaves and enters. Moving down past the loaded rows loads the next
   * page; moving up from the first row wraps to the last loaded row, so one key never renders the whole vault.
   */
  #moveActive(delta: number): void {
    const results = this.#results;
    if (results.rows.length === 0) return;
    const previousEl = results.rows[results.activeIndex]?.element;
    if (results.activeIndex + delta >= results.rows.length && results.rows.length < results.matches.length) {
      this.#appendPage(results);
    }
    const count = results.rows.length;
    results.activeIndex = (results.activeIndex + delta + count) % count;
    const nextEl = results.rows[results.activeIndex]?.element;
    if (previousEl) this.#setRowActive(previousEl, false);
    if (!nextEl) return;
    this.#setRowActive(nextEl, true);
    nextEl.scrollIntoView({ block: 'nearest' });
  }

  #setRowActive(element: HTMLElement, active: boolean): void {
    element.toggleClass('is-selected', active);
    element.setAttribute('aria-selected', String(active));
    if (active) this.#searchEl.setAttribute('aria-activedescendant', element.id);
  }
}
