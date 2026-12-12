import { t } from '@/i18n/i18n';

import { ComposerDropdownView } from './ComposerDropdownView';
import type {
  ComposerDropdownItem,
  ComposerDropdownSource,
  ComposerInputElement,
  ComposerTriggerMatch,
} from './types';

export interface ComposerDropdownControllerOptions {
  readonly fixed?: boolean;
  /** Runs after the menu shows or hides. */
  readonly onVisibilityChange?: () => void;
}

interface OpenTrigger {
  readonly phase: 'open';
  readonly source: ComposerDropdownSource;
  readonly match: ComposerTriggerMatch;
  readonly load: AbortController;
  items: readonly ComposerDropdownItem[];
  selectedIndex: number;
}

type DropdownState =
  | { phase: 'closed' | 'destroyed' }
  | { phase: 'dismissed'; sourceId: string; start: number }
  | OpenTrigger;

export class ComposerDropdownController {
  private readonly sourceUnsubscribers: Array<() => void> = [];
  private readonly view: ComposerDropdownView;
  #state: DropdownState = { phase: 'closed' };

  get #open(): OpenTrigger | null {
    return this.#state.phase === 'open' ? this.#state : null;
  }

  constructor(
    containerEl: HTMLElement,
    private readonly inputEl: ComposerInputElement,
    private readonly sources: readonly ComposerDropdownSource[],
    options: ComposerDropdownControllerOptions = {},
  ) {
    this.view = new ComposerDropdownView(containerEl, {
      fixed: options.fixed,
      inputEl,
      onVisibilityChange: options.onVisibilityChange,
      onHover: index => this.#setSelectedIndex(index, false),
      onSelect: index => this.#selectIndex(index),
    });
    for (const source of sources) {
      const unsubscribe = source.subscribeInvalidation?.(() => {
        if (this.#open?.source.id === source.id) this.#rematchInput();
      });
      if (unsubscribe) this.sourceUnsubscribers.push(unsubscribe);
    }
  }

  containsElement(element: Node): boolean {
    return this.view.contains(element);
  }

  destroy(): void {
    if (this.#state.phase === 'destroyed') return;
    this.#close({ phase: 'destroyed' });
    for (const unsubscribe of this.sourceUnsubscribers.splice(0)) unsubscribe();
    this.view.destroy();
  }

  handleInputChange(): void {
    this.#rematchAndLoad();
  }

  #rematchAndLoad(preserveSelection = false): void {
    if (this.#state.phase === 'destroyed') return;
    const sourceMatch = this.#findSourceMatch();
    if (!sourceMatch || this.#state.phase === 'dismissed') {
      this.hide();
      return;
    }
    const { match, source } = sourceMatch;
    const previous = this.#open;
    const opening = previous?.source.id !== source.id;
    const selectedId = preserveSelection && previous ? previous.items[previous.selectedIndex]?.id : undefined;
    const open: OpenTrigger = {
      phase: 'open', source, match, load: new AbortController(), items: [], selectedIndex: -1,
    };
    this.#state = open;
    previous?.load.abort();
    if (opening) {
      previous?.source.onClose?.();
      source.onOpen?.();
    }
    this.#requestActiveLoad(open, selectedId);
  }

  #findSourceMatch(): { match: ComposerTriggerMatch; source: ComposerDropdownSource } | undefined {
    const cursor = this.inputEl.selectionStart ?? 0;
    let sourceMatch: { match: ComposerTriggerMatch; source: ComposerDropdownSource } | undefined;
    for (const source of this.sources) {
      const match = source.match(this.inputEl.value, cursor);
      if (match && !this.inputEl.isChipRange?.(match.start, match.end)
        && (!sourceMatch || match.start > sourceMatch.match.start)) {
        sourceMatch = { match, source };
      }
    }
    // A dismissal lasts only while the same trigger keeps matching.
    if (this.#state.phase === 'dismissed'
      && (sourceMatch?.source.id !== this.#state.sourceId || sourceMatch.match.start !== this.#state.start)) {
      this.#state = { phase: 'closed' };
    }
    return sourceMatch;
  }

  handleKeydown(event: KeyboardEvent): boolean {
    // Sends and caret moves change the input without an input event; each key observes them before it applies.
    if (this.#state.phase === 'dismissed') this.#findSourceMatch();
    const open = this.#open;
    if (!open || !this.view.isVisible() || event.isComposing) return false;
    if (event.key === 'Tab' && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) return false;
    if (!this.#hasCurrentMatch()) {
      this.hide();
      return false;
    }
    switch (event.key) {
      case 'ArrowDown':
        if (open.selectedIndex < 0) return false;
        event.preventDefault();
        this.#moveSelection(1);
        return true;
      case 'ArrowUp':
        if (open.selectedIndex < 0) return false;
        event.preventDefault();
        this.#moveSelection(-1);
        return true;
      case 'Enter':
      case 'Tab':
        if (open.selectedIndex < 0) return false;
        event.preventDefault();
        this.#selectIndex(open.selectedIndex);
        return true;
      case 'Escape':
        event.preventDefault();
        this.#close({ phase: 'dismissed', sourceId: open.source.id, start: open.match.start });
        this.view.hide();
        return true;
      default:
        return false;
    }
  }

  #close(next: Exclude<DropdownState, OpenTrigger>): void {
    const open = this.#open;
    this.#state = next;
    open?.load.abort();
    open?.source.onClose?.();
  }

  hide(): void {
    if (!this.#open) return;
    this.#close({ phase: 'closed' });
    this.view.hide();
  }

  isVisible(): boolean {
    return this.view.isVisible();
  }

  #rematchInput(): void {
    if (!this.#open) return;
    this.#rematchAndLoad(true);
  }

  #requestActiveLoad(open: OpenTrigger, selectedId?: string): void {
    const { source, match, load: controller } = open;
    let result: ReturnType<ComposerDropdownSource['load']>;
    try {
      result = source.load(match, controller.signal);
    } catch {
      this.#renderLoadFailure(open);
      return;
    }
    // Synchronous results replace the list directly; only pending loads show a placeholder.
    if (!(result instanceof Promise)) {
      this.#renderLoaded(open, result, selectedId);
      return;
    }
    open.items = [{ id: 'loading', kind: 'status', label: t('chat.suggestions.loading'), state: 'loading' }];
    open.selectedIndex = -1;
    this.view.render(open.items, open.selectedIndex);
    result.then(
      items => { if (!controller.signal.aborted) this.#renderLoaded(open, items, selectedId); },
      () => { if (!controller.signal.aborted) this.#renderLoadFailure(open); },
    );
  }

  #renderLoaded(open: OpenTrigger, items: readonly ComposerDropdownItem[], selectedId?: string): void {
    open.items = items.length > 0
      ? items
      : [{ id: 'empty', kind: 'status', label: t('chat.suggestions.noMatches'), state: 'empty' }];
    const retained = selectedId === undefined ? -1 : open.items.findIndex(item =>
      item.id === selectedId && item.kind === 'value' && !item.disabled);
    open.selectedIndex = retained >= 0 ? retained : this.#findSelectable(open.items, 0, 1);
    this.view.render(open.items, open.selectedIndex);
  }

  #renderLoadFailure(open: OpenTrigger): void {
    open.items = [{
      id: 'error',
      kind: 'status',
      label: t('chat.suggestions.loadFailed'),
      detail: t('chat.suggestions.retryHint'),
      state: 'error',
    }];
    open.selectedIndex = -1;
    this.view.render(open.items, open.selectedIndex);
  }

  #moveSelection(delta: number): void {
    const open = this.#open;
    if (!open || !open.items.length) return;
    const next = this.#findSelectable(open.items, open.selectedIndex + delta, delta);
    if (next >= 0) this.#setSelectedIndex(next);
  }

  #findSelectable(items: readonly ComposerDropdownItem[], start: number, delta: number): number {
    let index = start;
    for (let seen = 0; seen < items.length; seen++) {
      if (index < 0) index = items.length - 1;
      if (index >= items.length) index = 0;
      const item = items[index];
      if (item.kind !== 'status' && !item.disabled) return index;
      index += delta;
    }
    return -1;
  }

  #hasCurrentMatch(): boolean {
    const open = this.#open;
    const previous = open?.match;
    const cursor = this.inputEl.selectionStart;
    if (!previous || cursor === null || cursor !== this.inputEl.selectionEnd) return false;
    const current = open.source.match(this.inputEl.value, cursor);
    return !!current && current.start === previous.start && current.end === previous.end
      && current.query === previous.query && current.trigger === previous.trigger
      && current.atInputStart === previous.atInputStart;
  }

  #selectIndex(index: number): void {
    // Caret-only moves do not emit input in either the rich editor or a native textarea.
    if (!this.#hasCurrentMatch()) {
      this.hide();
      return;
    }
    const open = this.#open;
    const item = open?.items[index];
    if (!open || !item || item.kind === 'status' || item.disabled) return;
    const { source, match } = open;
    const action = source.select(item, match);
    if (action.kind === 'invoke') {
      action.onApplied();
      return;
    }
    if (action.kind === 'replace') {
      this.replaceRange(match, action.text);
      this.hide();
      this.inputEl.focus();
    }
  }

  private replaceRange(match: ComposerTriggerMatch, replacement: string): void {
    const duplicateSpace = /[^\S\r\n]$/.test(replacement) && /^[^\S\r\n]/.test(this.inputEl.value.slice(match.end));
    const end = match.end + (duplicateSpace ? 1 : 0);
    if (this.inputEl.replaceText) {
      this.inputEl.replaceText(match.start, end, replacement);
      return;
    }
    const before = this.inputEl.value.slice(0, match.start);
    this.inputEl.value = before + replacement + this.inputEl.value.slice(end);
    const cursor = before.length + replacement.length;
    this.inputEl.selectionStart = cursor;
    this.inputEl.selectionEnd = cursor;
  }

  #setSelectedIndex(index: number, reveal = true): void {
    const open = this.#open;
    const item = open?.items[index];
    if (!open || !item || item.kind === 'status' || item.disabled) return;
    open.selectedIndex = index;
    this.view.updateSelection(index, reveal);
  }
}
