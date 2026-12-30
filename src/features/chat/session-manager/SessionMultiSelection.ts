import { t } from '@/i18n/i18n';

/**
 * Multi-selection of session rows within one rendered list. Option/Alt toggles rows; the
 * selection never outlives its container or search query.
 */
export class SessionMultiSelection {
  #list: { container: HTMLElement; query: string } | null = null;
  #selection: { ids: Set<string>; cleanup: () => void } | null = null;

  /** Starts a list render, dropping the selection when it cannot carry over to this list. */
  beginRender(container: HTMLElement, searchQuery: string, enabled: boolean): void {
    if (!enabled || this.#list?.query !== searchQuery || this.#list.container !== container) this.clear();
    this.#list = { container, query: searchQuery };
  }

  /** True when the row belongs to a selection of more than one session. */
  isPartOfMultiple(conversationId: string): boolean {
    return this.#selection !== null && this.#selection.ids.size > 1 && this.has(conversationId);
  }

  has(conversationId: string): boolean {
    return this.#selection?.ids.has(conversationId) ?? false;
  }

  /**
   * Option/Alt+click or Option/Alt+Enter toggles selection. Any other click, Escape, or
   * pointer/focus moving outside the selected sessions clears it.
   */
  attach(item: HTMLElement, conversationId: string): void {
    if (this.has(conversationId)) {
      this.#setItemSelected(item, true);
    }
    const toggle = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      const selected = !this.has(conversationId);
      if (!this.#list) return;
      if (selected) {
        this.#selection ??= { ids: new Set(), cleanup: this.#watchDismissal(this.#list.container) };
        this.#selection.ids.add(conversationId);
      } else if (this.#selection) {
        this.#selection.ids.delete(conversationId);
        if (!this.#selection.ids.size) this.clear();
      }
      this.#setItemSelected(item, selected);
    };
    // Capture phase runs before the item's open/new-tab handlers.
    item.addEventListener('click', (event) => {
      if (event.altKey) {
        toggle(event);
      } else {
        this.clear();
      }
    }, { capture: true });
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.altKey) {
        toggle(event);
      } else if (event.key === 'Escape') {
        this.clear();
      }
    }, { capture: true });
  }

  #watchDismissal(container: HTMLElement): () => void {
    // Popout windows have their own Element constructor.
    const ElementConstructor = container.ownerDocument.defaultView?.Element ?? Element;
    const isInsideSession = (target: EventTarget | null): boolean => (
      target instanceof ElementConstructor
      && container.contains(target)
      && target.closest('.claudian-history-item') !== null
    );
    const onPointerDown = (event: PointerEvent): void => {
      if (!isInsideSession(event.target)) this.clear();
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (!isInsideSession(event.target)) this.clear();
    };
    const doc = container.ownerDocument;
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('focusin', onFocusIn, true);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('focusin', onFocusIn, true);
    };
  }

  #setItemSelected(item: HTMLElement, selected: boolean): void {
    item.classList.toggle('claudian-history-item--selected', selected);
    const label = item.querySelector('.claudian-history-item-selected-label');
    if (!selected) {
      label?.remove();
    } else if (!label) {
      item.querySelector<HTMLElement>('.claudian-history-item-content')
        ?.createSpan({ cls: 'claudian-history-item-selected-label', text: t('chat.sessions.selected') });
    }
  }

  clear(): void {
    if (!this.#selection) return;
    this.#selection.cleanup();
    this.#selection = null;
    this.#list?.container.querySelectorAll<HTMLElement>('.claudian-history-item--selected')
      .forEach(selectedItem => this.#setItemSelected(selectedItem, false));
  }
}
