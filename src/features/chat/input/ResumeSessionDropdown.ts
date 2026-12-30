/**
 * Claudian - Resume session dropdown
 *
 * Dropup UI for selecting a previous conversation to resume.
 * Shown when the /sessions built-in command is executed.
 */
import { setIcon } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import { getDateLocale, t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

export interface ResumeSessionDropdownCallbacks {
  onSelect: (conversationId: string) => void;
  onDismiss: () => void;
}

const INPUT_ACCESSIBILITY_ATTRIBUTES = [
  'aria-haspopup',
  'aria-controls',
  'aria-expanded',
  'aria-activedescendant',
] as const;

/** Rows rendered at a time; a long history renders further pages as navigation or scrolling reaches the end. */
const PAGE_SIZE = 50;

let nextListboxId = 0;

type ResumeState =
  | { phase: 'visible'; list: HTMLElement; rows: HTMLElement[]; selectedIndex: number; restoreInput: () => void }
  | { phase: 'dismissed'; restoreInput: () => void }
  | { phase: 'destroyed' };

export class ResumeSessionDropdown {
  readonly #dropdownEl: HTMLElement;
  readonly #conversations: ConversationMeta[];
  #state: ResumeState;
  readonly #timeFormat = new Intl.DateTimeFormat(getDateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
  readonly #dateFormat = new Intl.DateTimeFormat(getDateLocale(), { month: 'short', day: 'numeric' });
  readonly #listboxId = `claudian-resume-listbox-${++nextListboxId}`;
  readonly #onInput = (): void => this.#dismiss();

  constructor(
    containerEl: HTMLElement,
    private readonly inputEl: ComposerInputElement,
    conversations: ConversationMeta[],
    private readonly currentConversationId: string | null,
    private readonly callbacks: ResumeSessionDropdownCallbacks
  ) {
    this.#conversations = [...conversations].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    this.#dropdownEl = containerEl.createDiv({ cls: 'claudian-resume-dropdown' });
    const header = this.#dropdownEl.createDiv({ cls: 'claudian-resume-header' });
    header.createSpan({ text: t('chat.sessions.resume') });

    const list = this.#dropdownEl.createDiv({ cls: 'claudian-resume-list' });
    list.setAttribute('id', this.#listboxId);
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('chat.sessions.resume'));
    this.#state = { phase: 'visible', list, rows: [], selectedIndex: 0, restoreInput: this.#configureInputAccessibility() };

    if (this.#conversations.length === 0) {
      list.createDiv({ cls: 'claudian-resume-empty', text: t('chat.sessions.empty') });
      this.#textbox.removeAttribute('aria-activedescendant');
    } else {
      // Render another page when scrolling within a viewport of the end.
      list.addEventListener('scroll', () => {
        if (list.scrollHeight - list.scrollTop - list.clientHeight < list.clientHeight) this.#renderPage();
      });
      this.#select(0, false);
    }
    this.#dropdownEl.addClass('visible');

    this.inputEl.addEventListener('input', this.#onInput);
  }

  handleKeydown(e: KeyboardEvent): boolean {
    if (this.#state.phase !== 'visible') return false;
    if (e.key === 'Tab' && (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey)) return false;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        this.#navigate(1);
        return true;
      case 'ArrowUp':
        e.preventDefault();
        this.#navigate(-1);
        return true;
      case 'Enter':
      case 'Tab':
        if (this.#conversations.length > 0) {
          e.preventDefault();
          this.#selectItem(this.#state.selectedIndex);
          return true;
        }
        return false;
      case 'Escape':
        e.preventDefault();
        this.#dismiss();
        return true;
    }
    return false;
  }

  isVisible(): boolean {
    return this.#state.phase === 'visible';
  }

  destroy(): void {
    if (this.#state.phase === 'destroyed') return;
    const { restoreInput } = this.#state;
    this.#state = { phase: 'destroyed' };
    this.inputEl.removeEventListener('input', this.#onInput);
    restoreInput();
    this.#dropdownEl.remove();
  }

  #dismiss(): void {
    if (this.#state.phase !== 'visible') return;
    this.#state = { phase: 'dismissed', restoreInput: this.#state.restoreInput };
    this.#dropdownEl.removeClass('visible');
    this.#textbox.removeAttribute('aria-activedescendant');
    this.callbacks.onDismiss();
  }

  #selectItem(index: number): void {
    if (!this.isVisible()) return;
    const selected = this.#conversations[index];
    if (!selected) return;

    // Dismiss without switching if selecting the current conversation
    if (selected.id === this.currentConversationId) {
      this.#dismiss();
      return;
    }

    this.callbacks.onSelect(selected.id);
  }

  #navigate(direction: number): void {
    if (this.#state.phase !== 'visible') return;
    const maxIndex = this.#conversations.length - 1;
    this.#select(Math.max(0, Math.min(maxIndex, this.#state.selectedIndex + direction)), true);
  }

  /** Moves the selection, touching only the rows leaving and gaining it. */
  #select(index: number, scrollSelectedIntoView: boolean): void {
    if (this.#state.phase !== 'visible') return;
    const { rows } = this.#state;
    const previous = rows[this.#state.selectedIndex];
    previous?.removeClass('selected');
    previous?.setAttribute('aria-selected', 'false');
    this.#state.selectedIndex = index;
    while (index >= rows.length) {
      if (!this.#renderPage()) break;
    }
    const next = rows[index];
    if (!next) {
      this.#textbox.removeAttribute('aria-activedescendant');
      return;
    }
    next.addClass('selected');
    next.setAttribute('aria-selected', 'true');
    this.#textbox.setAttribute('aria-activedescendant', next.id);
    if (scrollSelectedIntoView) this.#revealInList(next);
  }

  /** Scrolls only the list; scrollIntoView would also scroll the workspace behind a floating composer. */
  #revealInList(item: HTMLElement): void {
    const list = item.parentElement;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top < listRect.top) {
      list.scrollTop -= listRect.top - itemRect.top;
    } else if (itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.bottom - listRect.bottom;
    }
  }

  /** Renders the next page of rows; false once every conversation is rendered. */
  #renderPage(): boolean {
    if (this.#state.phase !== 'visible') return false;
    const { list, rows } = this.#state;
    const start = rows.length;
    const end = Math.min(this.#conversations.length, start + PAGE_SIZE);
    if (start >= end) return false;
    const today = new Date().toDateString();

    for (let i = start; i < end; i++) {
      const conv = this.#conversations[i];
      const isCurrent = conv.id === this.currentConversationId;

      const item = list.createDiv({ cls: 'claudian-resume-item' });
      item.setAttribute('id', `${this.#listboxId}-option-${i}`);
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      // Later pages are not in the DOM yet, so the position is stated rather than counted.
      item.setAttribute('aria-posinset', String(i + 1));
      item.setAttribute('aria-setsize', String(this.#conversations.length));
      if (isCurrent) item.addClass('current');

      const iconEl = item.createDiv({ cls: 'claudian-resume-item-icon' });
      setIcon(iconEl, isCurrent ? 'message-square-dot' : 'message-square');

      const content = item.createDiv({ cls: 'claudian-resume-item-content' });
      const titleEl = content.createDiv({ cls: 'claudian-resume-item-title', text: conv.title });
      titleEl.setAttribute('title', conv.title);
      content.createDiv({
        cls: 'claudian-resume-item-date',
        text: isCurrent ? t('chat.sessions.current') : this.#formatDate(conv.lastActivityAt, today),
      });

      // Keep focus on the textbox until the pick is handed to navigation.
      item.addEventListener('mousedown', event => event.preventDefault());
      item.addEventListener('click', () => this.#selectItem(i));

      // The pointer already shows the item, so hover never scrolls.
      item.addEventListener('mouseenter', () => this.#select(i, false));
      rows.push(item);
    }
    return true;
  }

  get #textbox(): HTMLElement {
    return this.inputEl.getAccessibleTextbox?.() ?? this.inputEl;
  }

  #configureInputAccessibility(): () => void {
    const textbox = this.#textbox;
    const attributes = INPUT_ACCESSIBILITY_ATTRIBUTES.map(key => [key, textbox.getAttribute(key)] as const);
    // Preserve the textarea's native multiline textbox semantics.
    textbox.setAttribute('aria-haspopup', 'listbox');
    textbox.setAttribute('aria-controls', this.#listboxId);
    textbox.removeAttribute('aria-expanded');
    return () => {
      for (const [key, value] of attributes) {
        if (value === null) textbox.removeAttribute(key);
        else textbox.setAttribute(key, value);
      }
    };
  }

  #formatDate(timestamp: number, today: string): string {
    const date = new Date(timestamp);
    return date.toDateString() === today ? this.#timeFormat.format(date) : this.#dateFormat.format(date);
  }
}
