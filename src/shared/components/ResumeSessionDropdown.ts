/**
 * Claudian - Resume session dropdown
 *
 * Dropup UI for selecting a previous conversation to resume.
 * Shown when the /sessions built-in command is executed.
 */
import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/composer-dropdown/types';

import type { ConversationMeta } from '../../core/types';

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

export class ResumeSessionDropdown {
  private containerEl: HTMLElement;
  private inputEl: ComposerInputElement;
  private dropdownEl: HTMLElement;
  private callbacks: ResumeSessionDropdownCallbacks;
  private conversations: ConversationMeta[];
  private currentConversationId: string | null;
  private selectedIndex = 0;
  /** Rendered option rows, in conversation order; rows past the end are not rendered yet. */
  #rows: HTMLElement[] = [];
  #listEl: HTMLElement | null = null;
  readonly #timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  readonly #dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  private onInput: () => void;
  private listboxId: string;
  private previousInputAttributes: Map<string, string | null>;

  constructor(
    containerEl: HTMLElement,
    inputEl: ComposerInputElement,
    conversations: ConversationMeta[],
    currentConversationId: string | null,
    callbacks: ResumeSessionDropdownCallbacks
  ) {
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.conversations = this.#sortConversations(conversations);
    this.currentConversationId = currentConversationId;
    this.callbacks = callbacks;
    this.listboxId = `claudian-resume-listbox-${++nextListboxId}`;
    this.previousInputAttributes = new Map(
      INPUT_ACCESSIBILITY_ATTRIBUTES.map(attribute => [
        attribute,
        this.#textbox.getAttribute(attribute),
      ])
    );

    this.dropdownEl = this.containerEl.createDiv({ cls: 'claudian-resume-dropdown' });
    this.#configureInputAccessibility();
    this.render();
    this.dropdownEl.addClass('visible');

    // Auto-dismiss when user starts typing
    this.onInput = () => this.#dismiss();
    this.inputEl.addEventListener('input', this.onInput);
  }

  handleKeydown(e: KeyboardEvent): boolean {
    if (!this.isVisible()) return false;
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
        if (this.conversations.length > 0) {
          e.preventDefault();
          this.#selectItem();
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
    return this.dropdownEl?.hasClass('visible') ?? false;
  }

  destroy(): void {
    this.inputEl.removeEventListener('input', this.onInput);
    this.#restoreInputAccessibility();
    this.dropdownEl?.remove();
  }

  #dismiss(): void {
    this.dropdownEl.removeClass('visible');
    this.#textbox.removeAttribute('aria-activedescendant');
    this.callbacks.onDismiss();
  }

  #selectItem(): void {
    if (this.conversations.length === 0) return;
    const selected = this.conversations[this.selectedIndex];
    if (!selected) return;

    // Dismiss without switching if selecting the current conversation
    if (selected.id === this.currentConversationId) {
      this.#dismiss();
      return;
    }

    this.callbacks.onSelect(selected.id);
  }

  #navigate(direction: number): void {
    const maxIndex = this.conversations.length - 1;
    this.#select(Math.max(0, Math.min(maxIndex, this.selectedIndex + direction)), true);
  }

  /** Moves the selection, touching only the rows leaving and gaining it. */
  #select(index: number, scrollSelectedIntoView: boolean): void {
    const previous = this.#rows[this.selectedIndex];
    previous?.removeClass('selected');
    previous?.setAttribute('aria-selected', 'false');
    this.selectedIndex = index;
    while (index >= this.#rows.length) {
      if (!this.#renderPage()) break;
    }
    const next = this.#rows[index];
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

  #sortConversations(conversations: ConversationMeta[]): ConversationMeta[] {
    return [...conversations].sort((a, b) => {
      return b.lastActivityAt - a.lastActivityAt;
    });
  }

  private render(): void {
    this.dropdownEl.empty();
    this.#rows = [];

    const header = this.dropdownEl.createDiv({ cls: 'claudian-resume-header' });
    header.createSpan({ text: t('chat.sessions.resume') });

    const list = this.dropdownEl.createDiv({ cls: 'claudian-resume-list' });
    this.#listEl = list;
    list.setAttribute('id', this.listboxId);
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('chat.sessions.resume'));

    if (this.conversations.length === 0) {
      list.createDiv({ cls: 'claudian-resume-empty', text: t('chat.sessions.empty') });
      this.#textbox.removeAttribute('aria-activedescendant');
      return;
    }

    // Within a viewport of the end, the next page renders so scrolling never reaches an unrendered gap.
    list.addEventListener('scroll', () => {
      if (list.scrollHeight - list.scrollTop - list.clientHeight < list.clientHeight) this.#renderPage();
    });
    this.#select(this.selectedIndex, false);
  }

  /** Renders the next page of rows; false once every conversation is rendered. */
  #renderPage(): boolean {
    const list = this.#listEl;
    const start = this.#rows.length;
    const end = Math.min(this.conversations.length, start + PAGE_SIZE);
    if (!list || start >= end) return false;
    const today = new Date().toDateString();

    for (let i = start; i < end; i++) {
      const conv = this.conversations[i];
      const isCurrent = conv.id === this.currentConversationId;

      const item = list.createDiv({ cls: 'claudian-resume-item' });
      item.setAttribute('id', `${this.listboxId}-option-${i}`);
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      // Later pages are not in the DOM yet, so the position is stated rather than counted.
      item.setAttribute('aria-posinset', String(i + 1));
      item.setAttribute('aria-setsize', String(this.conversations.length));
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

      item.addEventListener('click', () => {
        if (isCurrent) {
          this.#dismiss();
          return;
        }
        this.callbacks.onSelect(conv.id);
      });

      // The pointer already shows the item, so hover never scrolls.
      item.addEventListener('mouseenter', () => this.#select(i, false));
      this.#rows.push(item);
    }
    return true;
  }

  get #textbox(): HTMLElement {
    return this.inputEl.getAccessibleTextbox?.() ?? this.inputEl;
  }

  #configureInputAccessibility(): void {
    // Preserve the textarea's native multiline textbox semantics.
    this.#textbox.setAttribute('aria-haspopup', 'listbox');
    this.#textbox.setAttribute('aria-controls', this.listboxId);
    this.#textbox.removeAttribute('aria-expanded');
  }

  #restoreInputAccessibility(): void {
    for (const attribute of INPUT_ACCESSIBILITY_ATTRIBUTES) {
      const previousValue = this.previousInputAttributes.get(attribute) ?? null;
      if (previousValue === null) {
        this.#textbox.removeAttribute(attribute);
      } else {
        this.#textbox.setAttribute(attribute, previousValue);
      }
    }
  }

  #formatDate(timestamp: number, today: string): string {
    const date = new Date(timestamp);
    return date.toDateString() === today ? this.#timeFormat.format(date) : this.#dateFormat.format(date);
  }
}
