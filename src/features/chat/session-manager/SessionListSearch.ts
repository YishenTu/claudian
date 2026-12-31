import { createSessionHeaderAction } from '@/features/chat/session-manager/sessionControls';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import {
  bindSessionSearchInput,
  IDLE_SEARCH_COMPOSITION,
  type SessionSearchComposition,
} from '@/features/chat/session-manager/SessionSurfaceShared';
import { t } from '@/i18n/i18n';

const CHOICE_SELECTOR = '.claudian-history-item-content[role="button"], button[data-conversation-id]';
const ACTIVE_ROW_CLASS = 'claudian-history-item--keyboard-active';

/** Unique ids for `aria-controls` and `aria-activedescendant`, across every list with a search. */
let nextElementId = 0;

const newFilterCollapse = () => new SessionGroupCollapse({ projectsStartExpanded: true });

/**
 * A search field over a session list. It keeps focus while the arrow keys move through the rows and Enter chooses
 * one. The owner renders the list into `listEl` and then calls `presentActiveRow`.
 */
export class SessionListSearch {
  readonly barEl: HTMLElement;
  readonly inputEl: HTMLInputElement;
  readonly listEl: HTMLElement;
  private readonly clearButton: HTMLElement;
  /** Composition belongs to the persistent field, so it outlives the search a reset discards. */
  private readonly input: { composition: SessionSearchComposition } = { composition: IDLE_SEARCH_COMPOSITION };
  private currentQuery = '';
  /** Filtering shows matches inside expanded groups without changing the saved expansion. */
  private filterCollapse = newFilterCollapse();
  /** The row Enter chooses; while filtering, the first match unless the arrow keys chose another. */
  private activeChoice: string | null = null;

  constructor(parentEl: HTMLElement, private readonly onQueryChange: () => void) {
    this.barEl = parentEl.createDiv({ cls: 'claudian-history-search-bar' });
    const field = this.barEl.createDiv({ cls: 'claudian-session-search-field' });
    this.inputEl = field.createEl('input', {
      cls: 'claudian-session-search-input',
      attr: {
        type: 'search',
        role: 'combobox',
        autocomplete: 'off',
        'aria-autocomplete': 'list',
        'aria-expanded': 'true',
      },
    });
    bindSessionSearchInput(this.inputEl, this.input, query => this.setQuery(query));
    this.inputEl.addEventListener('keydown', event => this.handleKeydown(event));
    this.clearButton = createSessionHeaderAction(this.barEl, 'x', t('chat.sessions.clearSearch'), () => {
      this.setQuery('');
      this.inputEl.focus();
    });
    this.clearButton.addClass('claudian-history-search-clear');
    this.clearButton.hidden = true;
    this.listEl = parentEl.createDiv({
      cls: 'claudian-history-menu-list',
      attr: { id: `claudian-history-list-${nextElementId++}` },
    });
    this.inputEl.setAttribute('aria-controls', this.listEl.id);
  }

  /** True while the field composes IME input; Escape belongs to the composition. */
  get isComposing(): boolean {
    return this.input.composition.phase === 'composing';
  }

  get query(): string {
    return this.currentQuery;
  }

  get isFiltering(): boolean {
    return this.currentQuery.trim().length > 0;
  }

  setPlaceholder(text: string): void {
    this.inputEl.setAttribute('placeholder', text);
    this.inputEl.setAttribute('aria-label', text);
  }

  /** The expansion to show: `own` for the whole list, or the search's while it filters. */
  collapseOver(own: SessionGroupCollapse): SessionGroupCollapse {
    return this.isFiltering ? this.filterCollapse : own;
  }

  /** Starts a fresh search on `activeChoice` without reporting it, for an opening or a switch to another list. */
  reset(activeChoice: string | null = null): void {
    this.showQuery('');
    this.filterCollapse = newFilterCollapse();
    this.activeChoice = activeChoice;
  }

  setQuery(query: string): void {
    const changed = query !== this.currentQuery;
    this.showQuery(query);
    if (!changed) return;
    this.activeChoice = null;
    this.onQueryChange();
    const list = this.listEl.querySelector<HTMLElement>('.claudian-history-list');
    if (list) list.scrollTop = 0;
  }

  /**
   * Marks the active row after a render or a move and returns it; while filtering, a vanished choice falls back to
   * the first match. Only a move scrolls, so re-renders keep the reader's scroll position.
   */
  presentActiveRow(): HTMLElement | null {
    for (const row of Array.from(this.listEl.querySelectorAll<HTMLElement>(`.${ACTIVE_ROW_CLASS}`))) {
      row.removeClass(ACTIVE_ROW_CLASS);
    }
    let choice = this.findActiveChoice();
    if (!choice && this.isFiltering) choice = this.choices()[0] ?? null;
    this.activeChoice = choice ? this.choiceId(choice) : null;
    if (!choice) {
      this.inputEl.removeAttribute('aria-activedescendant');
      return null;
    }
    if (!choice.id) choice.id = `claudian-history-row-${nextElementId++}`;
    this.rowOf(choice).addClass(ACTIVE_ROW_CLASS);
    this.inputEl.setAttribute('aria-activedescendant', choice.id);
    return choice;
  }

  private showQuery(query: string): void {
    if (this.inputEl.value !== query) this.inputEl.value = query;
    this.currentQuery = query;
    this.clearButton.hidden = !query;
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing || this.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveActiveRow(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter') {
      // A section collapsed since the last move may have hidden the active row.
      const choice = this.presentActiveRow();
      if (!choice) return;
      event.preventDefault();
      // The row's own handler chooses it, so the browser keeps owning selection.
      choice.click();
    }
  }

  /**
   * The choices the reader can see; collapsed sections keep theirs mounted but hidden. A list rendered just before
   * its menu is shown counts as visible.
   */
  private choices(): HTMLElement[] {
    return Array.from(this.listEl.querySelectorAll<HTMLElement>(CHOICE_SELECTOR))
      .filter(choice => !this.listEl.contains(choice.closest('[hidden]')));
  }

  private rowOf(choice: HTMLElement): HTMLElement {
    return choice.closest<HTMLElement>('.claudian-history-item') ?? choice;
  }

  private choiceId(choice: HTMLElement): string | null {
    return this.rowOf(choice).getAttribute('data-conversation-id');
  }

  private findActiveChoice(): HTMLElement | null {
    const { activeChoice } = this;
    if (activeChoice === null) return null;
    return this.choices().find(choice => this.choiceId(choice) === activeChoice) ?? null;
  }

  private moveActiveRow(step: 1 | -1): void {
    const choices = this.choices();
    if (choices.length === 0) return;
    const current = this.findActiveChoice();
    const index = current ? choices.indexOf(current) + step : 0;
    this.activeChoice = this.choiceId(choices[Math.max(0, Math.min(choices.length - 1, index))]);
    this.presentActiveRow()?.scrollIntoView({ block: 'nearest' });
  }
}
