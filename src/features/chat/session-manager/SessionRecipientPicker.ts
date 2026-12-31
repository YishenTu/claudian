import type { ConversationMeta, ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { LETTER_PICKER } from '@/features/chat/scheduled/letterEditor';
import { button, renderRecipientRows, showContext } from '@/features/chat/session-manager/inbox/inboxControls';
import { SessionListSearch } from '@/features/chat/session-manager/SessionListSearch';
import { t } from '@/i18n/i18n';
import { nextToolbarId, ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

interface RecipientChoices {
  current(): { name: string; chat?: ConversationMeta | ConversationSummary };
  chats(): Iterable<ConversationMeta>;
  starts: { label: string; choose: () => void }[];
  chooseChat(id: string): void;
}

/** The caller supplies eligible recipients. The same menu handles search, navigation and focus. */
export function renderRecipientPicker(
  address: HTMLElement, host: ChatFeatureHost, menus: ToolbarMenuGroup, choices: RecipientChoices,
): void {
  const label = address.createSpan({
    cls: 'claudian-mail-to', text: t('chat.scheduled.to'), attr: { id: nextToolbarId('to') },
  });
  const menu = new ToolbarMenu(address.createDiv({ cls: LETTER_PICKER }), {
    anchorCls: 'claudian-letter-recipient',
    popupRole: 'dialog',
    menuLabel: t('chat.scheduled.to'),
    closeOnSelect: true,
    group: menus,
    onOpen: () => {
      search.reset(choices.current().chat?.id);
      render();
    },
    onEscape: () => {
      if (search.isComposing) return true;
      if (!search.query) return false;
      search.setQuery('');
      search.inputEl.focus();
      return true;
    },
  });
  const nameEl = menu.createChipPart('claudian-toolbar-chip-primary');
  menu.buttonEl.id = nextToolbarId('recipient');
  menu.buttonEl.setAttribute('aria-labelledby', `${label.id} ${menu.buttonEl.id}`);
  menu.menuEl.addClass('claudian-inbox-options', 'claudian-prompt-recipients');
  const search = new SessionListSearch(menu.menuEl, render);
  search.setPlaceholder(t('chat.inbox.search'));
  search.inputEl.dataset.menuKey = 'search';
  search.inputEl.dataset.menuDefault = '';
  present();

  function present() {
    const { name, chat } = choices.current();
    nameEl.setText(name);
    menu.buttonEl.querySelectorAll('.claudian-inbox-context').forEach(el => el.remove());
    if (chat) showContext(menu.buttonEl, host, chat);
  }

  function select(choose: () => void) {
    menu.close(true);
    choose();
    present();
  }

  function render() {
    const rows = search.listEl;
    rows.empty();
    const query = search.query.trim().toLocaleLowerCase();
    if (!query) {
      for (const start of choices.starts) button(rows, start.label, () => select(start.choose));
    }
    renderRecipientRows(rows, host, choices.chats(), query, id => select(() => choices.chooseChat(id)));
    search.presentActiveRow();
  }
}
