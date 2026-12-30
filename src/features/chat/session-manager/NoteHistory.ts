import { setIcon } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import { t } from '@/i18n/i18n';

/** A view-local alternative to the compact tab bar. Closed sessions need only their metadata. */
export class NoteHistory {
  private readonly list: HTMLElement;
  private following = false;

  constructor(
    private readonly actions: HTMLElement,
    onToggle: () => void,
    private readonly open: (id: string) => void,
  ) {
    this.list = actions.createDiv({
      cls: 'claudian-tab-bar-container claudian-note-history',
      attr: { role: 'group', 'aria-label': t('chat.tabNavigation.noteConversations') },
    });
    this.list.remove();
    const toggle = actions.createEl('button', {
      cls: 'claudian-input-nav-btn',
      attr: { type: 'button', 'aria-label': t('chat.tabNavigation.followNote'), 'aria-pressed': 'false' },
    });
    setIcon(toggle, 'file-symlink');
    toggle.addEventListener('click', () => {
      this.following = !this.following;
      toggle.setAttribute('aria-pressed', String(this.following));
      onToggle();
    });
  }

  get enabled(): boolean {
    return this.following;
  }

  render(records: readonly ConversationMeta[], selected: string | null): void {
    if (!records.length) {
      this.list.remove();
      this.list.empty();
      return;
    }
    if (!this.list.parentElement) this.actions.before(this.list);
    // Keep keyboard focus on a title when the active tab or a background status changes.
    const buttons = new Map(Array.from(this.list.children, child => [child.getAttribute('data-conversation-id'), child]));
    let cursor = this.list.firstElementChild;
    for (const record of records) {
      const { id } = record;
      let button = buttons.get(id);
      if (!button) {
        button = this.list.createEl('button', {
          cls: 'claudian-tab-badge claudian-tab-badge-expanded',
          attr: { type: 'button', 'data-conversation-id': id },
        });
        button.addEventListener('click', () => this.open(id));
      }
      buttons.delete(id);
      const title = record.title || t('chat.sessionTools.newSession');
      const label = record.isArchived ? `${t('chat.sessionTools.archived')} · ${title}` : title;
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-current', String(id === selected));
      button.classList.toggle('claudian-tab-badge-active', id === selected);
      if (button === cursor) cursor = cursor.nextElementSibling;
      else this.list.insertBefore(button, cursor);
    }
    for (const button of buttons.values()) button.remove();
  }
}
