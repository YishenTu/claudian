import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

import type { ComposerDropdownItem, ComposerInputElement, ComposerTextMatch } from './types';

export interface ComposerDropdownViewOptions {
  readonly fixed?: boolean;
  readonly inputEl: ComposerInputElement;
  readonly onHover: (index: number) => void;
  readonly onSelect: (index: number) => void;
  readonly onVisibilityChange?: () => void;
}

let nextListboxId = 0;

/** Builds through the parent so rows in a pop-out window own their nodes. */
function appendMarkedText(parent: HTMLElement, text: string, match: ComposerTextMatch | undefined, wrapPath = false): void {
  function append(target: HTMLElement, part: string): void {
    if (!part) return;
    if (!wrapPath) {
      target.appendText(part);
      return;
    }
    // Prefer a break after a slash without changing the path or the query's character offsets.
    for (const segment of part.split(/(?<=\/)/)) {
      target.appendText(segment);
      if (segment.endsWith('/')) target.createEl('wbr');
    }
  }

  if (!match || match.end <= match.start) {
    append(parent, text);
    return;
  }
  append(parent, text.slice(0, match.start));
  append(parent.createSpan({ cls: 'claudian-composer-dropdown-match' }), text.slice(match.start, match.end));
  append(parent, text.slice(match.end));
}

interface ItemRow {
  readonly el: HTMLElement;
  readonly iconEl: HTMLElement | null;
  readonly labelEl: HTMLElement;
  /** Bidi-isolated text inside the detail line, so the line can clip at its start without reordering it. */
  readonly detailEl: HTMLElement | null;
  icon: string | undefined;
  selectable: boolean;
}

interface DropdownList {
  readonly dropdown: HTMLElement;
  readonly label: HTMLElement;
  rows: ItemRow[];
}

type DropdownMount =
  | { phase: 'unmounted' }
  | { phase: 'hidden'; list: DropdownList }
  | { phase: 'visible'; list: DropdownList; positioningWindow: Window | null; resizeObserver: ResizeObserver | null };

export class ComposerDropdownView {
  #mount: DropdownMount = { phase: 'unmounted' };
  private readonly listboxId = `claudian-composer-listbox-${++nextListboxId}`;
  /** Textbox relationships this menu wrote; another popup may have replaced them since. */
  private readonly writtenAttributes = new Map<string, string>();

  constructor(
    private readonly containerEl: HTMLElement,
    private readonly options: ComposerDropdownViewOptions,
  ) {}

  contains(element: Node): boolean {
    return this.#mount.phase !== 'unmounted' && this.#mount.list.dropdown.contains(element);
  }

  destroy(): void {
    if (this.#mount.phase === 'unmounted') return;
    const { list } = this.#mount;
    const wasVisible = this.isVisible();
    this.#stopPositioning();
    this.#mount = { phase: 'unmounted' };
    for (const attribute of [...this.writtenAttributes.keys()]) this.#releaseInputAttribute(attribute);
    list.dropdown.remove();
    list.label.remove();
    if (wasVisible) this.options.onVisibilityChange?.();
  }

  hide(): void {
    if (this.#mount.phase !== 'visible') return;
    const { list } = this.#mount;
    this.#stopPositioning();
    this.#mount = { phase: 'hidden', list };
    this.#releaseInputAttribute('aria-activedescendant');
    this.#releaseInputAttribute('aria-controls');
    list.dropdown.removeClass('is-visible');
    this.options.onVisibilityChange?.();
  }

  isVisible(): boolean {
    return this.#mount.phase === 'visible';
  }

  render(items: readonly ComposerDropdownItem[], selectedIndex: number): void {
    const list = this.#mount.phase === 'unmounted' ? this.#createList() : this.#mount.list;
    const { dropdown, rows } = list;
    const wasVisible = this.isVisible();
    this.#releaseInputAttribute('aria-activedescendant');

    // Rewrite rows in place across keystrokes; rebuilding each row and its icon dominates large lists.
    let rebuilt = items.length !== rows.length;
    list.rows = items.map((item, index) => {
      const icon = item.kind === 'status' ? undefined : item.icon;
      const row = rows[index];
      if (row && Boolean(row.iconEl) === Boolean(icon) && Boolean(row.detailEl) === Boolean(item.detail)) {
        this.#updateRow(row, item, index === selectedIndex);
        return row;
      }
      rebuilt = true;
      return this.#createRow(dropdown, item, index, index === selectedIndex);
    });
    if (rebuilt) dropdown.replaceChildren(...list.rows.map(row => row.el));

    if (!wasVisible) {
      const positioningWindow = this.options.fixed ? this.options.inputEl.ownerDocument.defaultView : null;
      // Pane resizing can wrap a path without resizing the window. Fixed menus take their width from the input.
      const widthSource = this.options.fixed ? this.options.inputEl : dropdown;
      const Resize = widthSource.ownerDocument.defaultView?.ResizeObserver;
      const resizeObserver = Resize ? new Resize(() => {
        if (this.options.fixed) return this.#positionFixed();
        const selected = dropdown.querySelector<HTMLElement>('.is-vault-entry.is-selected');
        if (selected) this.#revealInList(selected);
      }) : null;
      this.#mount = { phase: 'visible', list, positioningWindow, resizeObserver };
      resizeObserver?.observe(widthSource);
      dropdown.addClass('is-visible');
      positioningWindow?.addEventListener('scroll', this.#positionFixed, true);
      positioningWindow?.addEventListener('resize', this.#positionFixed);
    }
    this.#setInputAttribute('aria-controls', this.listboxId);
    this.updateSelection(selectedIndex, !this.options.fixed);
    this.#positionFixed();
    if (!wasVisible) this.options.onVisibilityChange?.();
  }

  #createRow(dropdown: HTMLElement, item: ComposerDropdownItem, index: number, selected: boolean): ItemRow {
    const el = dropdown.createDiv();
    el.setAttribute('id', `${this.listboxId}-option-${index}`);
    el.setAttribute('role', 'option');
    const icon = item.kind === 'status' ? undefined : item.icon;
    const iconEl = icon ? el.createSpan({ cls: 'claudian-composer-dropdown-icon' }) : null;
    const copyEl = el.createDiv({ cls: 'claudian-composer-dropdown-copy' });
    const row: ItemRow = {
      el,
      iconEl,
      labelEl: copyEl.createDiv({ cls: 'claudian-composer-dropdown-label' }),
      detailEl: item.detail ? copyEl.createDiv({ cls: 'claudian-composer-dropdown-detail' }).createEl('bdi') : null,
      icon: undefined,
      selectable: false,
    };
    // Expanding or scrolling can move a different row under a stationary pointer.
    el.addEventListener('mousemove', event => {
      if (!row.selectable || el.hasClass('is-selected')) return;
      const before = el.getBoundingClientRect();
      this.options.onHover(index);
      // When a taller neighbour collapses, preserve the hit area and compensate
      // for scroll anchoring so the next click still lands on this row.
      const { top, bottom, height } = el.getBoundingClientRect();
      const gap = Math.max(top - event.clientY, event.clientY - bottom);
      // Mouse coordinates are integral, but row edges can fall between pixels.
      if (gap >= -1 && top !== before.top) {
        dropdown.setCssProps({ '--claudian-hover-height': `${height + gap + 2}px` });
        const target = el.getBoundingClientRect();
        dropdown.scrollTop += target.top + target.height / 2 - event.clientY;
      }
      if (height > before.height) this.#revealInList(el);
    });
    el.addEventListener('click', event => {
      if (!row.selectable) return;
      event.stopPropagation();
      this.options.onSelect(index);
    });
    this.#updateRow(row, item, selected);
    return row;
  }

  #updateRow(row: ItemRow, item: ComposerDropdownItem, selected: boolean): void {
    row.selectable = item.kind !== 'status' && !item.disabled;
    row.el.className = [
      'claudian-composer-dropdown-item',
      item.className ?? '',
      item.kind === 'status' ? `is-${item.state}` : '',
      selected ? 'is-selected' : '',
    ].filter(Boolean).join(' ');
    if (row.selectable) row.el.removeAttribute('aria-disabled');
    else row.el.setAttribute('aria-disabled', 'true');
    if (item.kind === 'value' && item.ariaLabel) row.el.setAttribute('aria-label', item.ariaLabel);
    else row.el.removeAttribute('aria-label');
    const icon = item.kind === 'status' ? undefined : item.icon;
    if (row.iconEl && icon && icon !== row.icon) {
      setIcon(row.iconEl, icon);
      row.icon = icon;
    }
    if (item.kind === 'value' && (item.labelMatch || item.labelNote)) {
      row.labelEl.empty();
      appendMarkedText(row.labelEl, item.label, item.labelMatch);
      if (item.labelNote) {
        row.labelEl.appendText(' ');
        const noteEl = row.labelEl.createSpan({ cls: 'claudian-composer-dropdown-label-note' });
        noteEl.appendText('(');
        appendMarkedText(noteEl, item.labelNote.text, item.labelNote.match);
        noteEl.appendText(')');
      }
    } else {
      row.labelEl.textContent = item.label;
    }
    if (row.detailEl) {
      row.detailEl.empty();
      const match = item.kind === 'value' ? item.detailMatch : undefined;
      appendMarkedText(row.detailEl, item.detail ?? '', match, item.className === 'is-vault-entry');
    }
  }

  updateSelection(selectedIndex: number, reveal = true): void {
    if (this.#mount.phase !== 'visible') return;
    const { dropdown, rows } = this.#mount.list;
    dropdown.style.removeProperty('--claudian-hover-height');
    this.#releaseInputAttribute('aria-activedescendant');
    for (let index = 0; index < rows.length; index++) {
      const itemEl = rows[index].el;
      const selected = index === selectedIndex;
      itemEl.toggleClass('is-selected', selected);
      itemEl.setAttribute('aria-selected', String(selected));
    }
    // Measure after the previous selection has collapsed, including when moving up.
    const selected = rows[selectedIndex];
    if (selected) {
      this.#setInputAttribute('aria-activedescendant', selected.el.id);
      if (reveal) this.#revealInList(selected.el);
    }
  }

  /** As in the resume picker, reveal only inside the popup, not its workspace ancestors. */
  #revealInList(item: HTMLElement): void {
    const list = item.parentElement;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top < listRect.top) list.scrollTop -= listRect.top - itemRect.top;
    else if (itemRect.bottom > listRect.bottom) list.scrollTop += itemRect.bottom - listRect.bottom;
  }

  #createList(): DropdownList {
    // Named through a hidden sibling: Obsidian shows an aria-label as a hover tooltip over the whole menu.
    const label = this.containerEl.createSpan({
      attr: { hidden: '', id: `${this.listboxId}-label` },
      text: t('common.inputSuggestions'),
    });
    const dropdown = this.containerEl.createDiv({
      cls: [
        'claudian-composer-dropdown',
        this.options.fixed ? 'claudian-composer-dropdown--fixed' : '',
      ].filter(Boolean).join(' '),
      attr: { id: this.listboxId, role: 'listbox', 'aria-labelledby': label.id },
    });
    this.#setInputAttribute('aria-autocomplete', 'list');
    return { label, dropdown, rows: [] };
  }

  get #textbox(): HTMLElement {
    return this.options.inputEl.getAccessibleTextbox?.() ?? this.options.inputEl;
  }

  #setInputAttribute(attribute: string, value: string): void {
    this.writtenAttributes.set(attribute, value);
    this.#textbox.setAttribute(attribute, value);
  }

  /** Leaves the attribute alone when another popup has since taken it over. */
  #releaseInputAttribute(attribute: string): void {
    const written = this.writtenAttributes.get(attribute);
    if (written === undefined) return;
    this.writtenAttributes.delete(attribute);
    if (this.#textbox.getAttribute(attribute) === written) this.#textbox.removeAttribute(attribute);
  }

  #stopPositioning(): void {
    if (this.#mount.phase !== 'visible') return;
    const { positioningWindow, resizeObserver } = this.#mount;
    resizeObserver?.disconnect();
    positioningWindow?.removeEventListener('scroll', this.#positionFixed, true);
    positioningWindow?.removeEventListener('resize', this.#positionFixed);
  }

  readonly #positionFixed = (event?: Event): void => {
    if (this.#mount.phase !== 'visible' || !this.options.fixed) return;
    const { dropdown, rows } = this.#mount.list;
    if (event?.type === 'scroll' && event.target && 'nodeType' in event.target
      && dropdown.contains(event.target as Node)) return;
    const inputRect = this.options.inputEl.getBoundingClientRect();
    const viewportHeight = this.options.inputEl.ownerDocument.defaultView?.innerHeight
      ?? window.innerHeight;
    const previousHeight = dropdown.clientHeight;
    dropdown.setCssProps({
      '--claudian-fixed-dropdown-left': `${inputRect.left}px`,
      '--claudian-fixed-dropdown-width': `${Math.max(inputRect.width, 280)}px`,
    });
    const naturalHeight = Math.min(300, dropdown.scrollHeight + dropdown.offsetHeight - dropdown.clientHeight);
    const above = Math.max(0, inputRect.top - 8);
    const below = Math.max(0, viewportHeight - inputRect.bottom - 8);
    const openAbove = naturalHeight <= above || above >= below;
    dropdown.setCssProps({
      '--claudian-fixed-dropdown-top': openAbove ? 'auto' : `${inputRect.bottom + 8}px`,
      '--claudian-fixed-dropdown-bottom': openAbove ? `${viewportHeight - inputRect.top + 8}px` : 'auto',
      '--claudian-fixed-dropdown-max-height': `${Math.min(300, openAbove ? above : below)}px`,
    });
    const selected = rows.find(row => row.el.getAttribute('aria-selected') === 'true');
    if (selected && (!event || dropdown.clientHeight !== previousHeight)) this.#revealInList(selected.el);
  };
}
