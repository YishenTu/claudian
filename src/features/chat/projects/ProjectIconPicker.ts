import { getIconIds, type Keymap, Scope, setIcon } from 'obsidian';

import { DEFAULT_PROJECT_ICON, projectIconLabel } from '@/features/chat/projects/projectIcon';
import { t } from '@/i18n/i18n';

/** Matches the grid's CSS column count, so Up and Down move by one row. */
const COLUMNS = 8;
/** Cells drawn at a time, twelve grid rows; Show more appends the next page. */
const PAGE_SIZE = COLUMNS * 12;

interface IconChoice {
  readonly id: string;
  readonly label: string;
  /** The label lowercased for search. */
  readonly needle: string;
}

/** The panel's elements and paging; exists only while the panel is open. */
interface OpenPanel {
  readonly panel: HTMLElement;
  readonly grid: HTMLElement;
  readonly status: HTMLElement;
  readonly showMore: HTMLButtonElement;
  /** Every icon, labelled and sorted once per open. */
  readonly icons: readonly IconChoice[];
  /** The current query's cells in order; undefined is the default folder. */
  choices: readonly (string | undefined)[];
  shownCount: number;
}

export interface ProjectIconPickerOptions {
  keymap: Pick<Keymap, 'pushScope' | 'popScope'>;
  /** The chosen icon id; undefined is the default folder. */
  value: string | undefined;
}

/**
 * An icon button that opens a small panel of Obsidian's icons to pick from, with search and a default-folder choice.
 * Escape, a pick, or focus leaving closes the panel.
 */
export class ProjectIconPicker {
  readonly el: HTMLElement;
  #value: string | undefined;
  readonly #trigger: HTMLButtonElement;
  #open: OpenPanel | null = null;
  readonly #scope = new Scope();
  #removeOutsideListener: (() => void) | null = null;

  constructor(parent: HTMLElement, private readonly options: ProjectIconPickerOptions) {
    this.#value = options.value;
    this.el = parent.createDiv({ cls: 'claudian-project-icon-picker' });
    this.#trigger = this.el.createEl('button', {
      cls: 'claudian-project-icon-trigger clickable-icon',
      attr: { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' },
    });
    this.#trigger.addEventListener('click', () => {
      if (this.#open) this.close(true);
      else this.#openPanel();
    });
    this.#scope.register(null, 'Escape', () => {
      this.close(true);
      return false;
    });
    this.el.addEventListener('focusout', (event) => {
      // Popout windows have their own Node constructor, so test containment rather than `instanceof`.
      const next = event.relatedTarget as Node | null;
      if (next && !this.el.contains(next)) this.close(false);
    });
    this.#renderTrigger();
  }

  get value(): string | undefined {
    return this.#value;
  }

  setDisabled(disabled: boolean): void {
    if (disabled) this.close(false);
    this.#trigger.disabled = disabled;
  }

  close(restoreFocus: boolean): void {
    if (!this.#open) return;
    this.options.keymap.popScope(this.#scope);
    this.#removeOutsideListener?.();
    this.#removeOutsideListener = null;
    this.#open.panel.remove();
    this.#open = null;
    this.#trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.#trigger.focus();
  }

  #renderTrigger(): void {
    const label = this.#value ? projectIconLabel(this.#value) : t('chat.projects.editor.iconDefault');
    this.#trigger.setAttribute('aria-label', t('chat.projects.editor.iconButton', { icon: label }));
    setIcon(this.#trigger, this.#value ?? DEFAULT_PROJECT_ICON);
  }

  #openPanel(): void {
    const panel = this.el.createDiv({
      cls: 'claudian-project-icon-panel',
      attr: { role: 'dialog', 'aria-label': t('chat.projects.editor.iconPicker') },
    });
    const search = panel.createEl('input', {
      cls: 'claudian-project-icon-search',
      attr: {
        type: 'search',
        'aria-label': t('chat.projects.editor.iconSearch'),
        placeholder: t('chat.projects.editor.iconSearch'),
      },
    });
    const grid = panel.createDiv({ cls: 'claudian-project-icon-grid' });
    const showMore = panel.createEl('button', {
      cls: 'claudian-project-icon-more',
      text: t('chat.projects.editor.iconShowMore'),
      attr: { type: 'button' },
    });
    const status = panel.createDiv({ cls: 'claudian-project-icon-status', attr: { 'aria-live': 'polite' } });
    const icons = getIconIds()
      .map((id) => {
        const label = projectIconLabel(id);
        return { id, label, needle: label.toLowerCase() };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    this.#open = { panel, grid, status, showMore, icons, choices: [], shownCount: 0 };
    showMore.addEventListener('click', () => {
      const firstAppended = this.#appendPage();
      if (firstAppended) this.#focusCell(firstAppended);
    });
    search.addEventListener('input', () => this.#renderGrid(search.value));
    search.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.#cells()[0]?.focus();
      } else if (event.key === 'Enter') {
        // Enter picks the first match instead of saving the project.
        event.preventDefault();
        this.#cells()[0]?.click();
      }
    });
    grid.addEventListener('keydown', event => this.#moveFocus(event));
    this.#renderGrid('');

    const doc = this.el.ownerDocument;
    const onPointerDown = (event: PointerEvent) => {
      if (!this.el.contains(event.target as Node | null)) this.close(false);
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    this.#removeOutsideListener = () => doc.removeEventListener('pointerdown', onPointerDown, true);
    this.options.keymap.pushScope(this.#scope);
    this.#trigger.setAttribute('aria-expanded', 'true');
    search.focus();
  }

  #renderGrid(query: string): void {
    const open = this.#open;
    if (!open) return;
    open.grid.empty();
    const needle = query.trim().toLowerCase();
    const matches = needle ? open.icons.filter(icon => icon.needle.includes(needle)) : open.icons;
    const choices: Array<string | undefined> = [...(needle ? [] : [undefined]), ...matches.map(icon => icon.id)];
    // A chosen icon from a later page is pinned second on the first page, so Enter still picks the first match.
    const chosenIndex = this.#value === undefined ? -1 : choices.indexOf(this.#value);
    if (chosenIndex >= PAGE_SIZE) {
      choices.splice(chosenIndex, 1);
      choices.splice(1, 0, this.#value);
    }
    open.choices = choices;
    open.shownCount = 0;
    this.#appendPage();
    open.status.setText(matches.length === 0 ? t('chat.projects.editor.iconNoMatches') : '');
  }

  /** Appends the next page of cells and returns its first cell. */
  #appendPage(): HTMLButtonElement | null {
    const open = this.#open;
    if (!open) return null;
    const { choices, grid } = open;
    // One tab stop; the arrow keys move within the grid. It is always on the first page.
    const tabStop = choices.includes(this.#value) ? this.#value : choices[0];
    const end = Math.min(open.shownCount + PAGE_SIZE, choices.length);
    let firstAppended: HTMLButtonElement | null = null;
    for (let index = open.shownCount; index < end; index++) {
      const iconId = choices[index];
      const cell = grid.createEl('button', {
        cls: 'claudian-project-icon-cell clickable-icon',
        attr: {
          type: 'button',
          'aria-label': iconId ? projectIconLabel(iconId) : t('chat.projects.editor.iconDefault'),
          'aria-pressed': iconId === this.#value ? 'true' : 'false',
          tabindex: open.shownCount === 0 && iconId === tabStop ? '0' : '-1',
        },
      });
      setIcon(cell, iconId ?? DEFAULT_PROJECT_ICON);
      cell.addEventListener('click', () => this.#pick(iconId));
      firstAppended ??= cell;
    }
    open.shownCount = end;
    if (end === choices.length) open.showMore.remove();
    else if (!open.showMore.isConnected) grid.after(open.showMore);
    return firstAppended;
  }

  #cells(): HTMLButtonElement[] {
    return Array.from(this.#open?.grid.querySelectorAll<HTMLButtonElement>('.claudian-project-icon-cell') ?? []);
  }

  #moveFocus(event: KeyboardEvent): void {
    const cells = this.#cells();
    const index = cells.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const steps: Record<string, number> = {
      ArrowLeft: -1, ArrowRight: 1, ArrowUp: -COLUMNS, ArrowDown: COLUMNS,
      Home: -index, End: cells.length - 1 - index,
    };
    const step = steps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = cells[Math.min(Math.max(index + step, 0), cells.length - 1)];
    if (event.key === 'ArrowUp' && index < COLUMNS) {
      this.#open?.panel.querySelector<HTMLInputElement>('.claudian-project-icon-search')?.focus();
      return;
    }
    if (next) this.#focusCell(next);
  }

  #focusCell(next: HTMLButtonElement): void {
    for (const cell of this.#cells()) cell.tabIndex = cell === next ? 0 : -1;
    next.focus();
  }

  #pick(iconId: string | undefined): void {
    this.#value = iconId;
    this.#renderTrigger();
    this.close(true);
  }
}
