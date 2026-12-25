import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { drawRecipientArt } from '@/features/chat/scheduled/recipientArt';
import type { RecipientPicker, RecipientPickerOptions } from '@/features/chat/scheduled/ScheduledRecipient';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { SessionGroupCollapse } from '@/features/chat/session-manager/SessionGroupCollapse';
import { SessionListSearch } from '@/features/chat/session-manager/SessionListSearch';
import { sessionPanelOptions } from '@/features/chat/session-manager/sessionPanelOptions';
import { SessionListRender } from '@/features/chat/session-manager/SessionSurfaceShared';
import { linkedContentExists } from '@/features/chat/tabs/draftSeed';
import { t } from '@/i18n/i18n';
import { nextToolbarId, ToolbarMenu } from '@/shared/toolbar/ToolbarMenu';

/**
 * Chooses a new session or an active one. The active ones stay out of sight until the user asks for them, in a
 * drawer of envelopes: the session panel's own list, with its sections and projects as dividers. It has its own
 * browser, so it leaves the panel's selection and scroll position alone.
 */
export class SessionRecipientPicker implements RecipientPicker {
  private readonly menu: ToolbarMenu;
  private readonly nameEl: HTMLElement;
  private readonly tabsEl: HTMLElement;
  private readonly newButton: HTMLButtonElement;
  private readonly existingButton: HTMLButtonElement;
  private readonly drawerEl: HTMLElement;
  private readonly search: SessionListSearch;
  private readonly browser: SessionBrowser;
  private readonly list = new SessionListRender();
  /** Projects start collapsed as in a new panel; what the user opens here is not saved. */
  private readonly collapse = new SessionGroupCollapse();
  private recipientId: string | null;

  constructor(private readonly host: ChatFeatureHost, private readonly options: RecipientPickerOptions) {
    const { el, labelEl, menus } = options;
    this.recipientId = options.recipientId;
    this.menu = new ToolbarMenu(el, {
      anchorCls: 'claudian-letter-recipient',
      popupRole: 'dialog',
      menuLabel: t('chat.scheduled.to'),
      closeOnSelect: true,
      group: menus,
      onOpen: () => this.showDrawer(this.recipientId !== null),
      onEscape: () => this.leaveSearch(),
    });
    this.nameEl = this.menu.createChipPart('claudian-toolbar-chip-primary');
    this.nameEl.id = nextToolbarId('recipient');
    this.menu.buttonEl.setAttribute('aria-labelledby', `${labelEl.id} ${this.nameEl.id}`);
    this.browser = new SessionBrowser({
      plugin: host,
      getCurrentConversationId: () => null,
      getTitleGenerationService: () => null,
      onListChanged: () => undefined,
    });
    this.tabsEl = this.menu.menuEl.createDiv({ cls: 'claudian-recipient-tabs' });
    this.newButton = createTab(this.tabsEl, 'new', t('chat.scheduled.newSession'), () => this.choose(null));
    this.existingButton = createTab(this.tabsEl, 'existing', t('chat.scheduled.existingSession'), () => {
      this.showDrawer(true);
      this.search.inputEl.focus();
    });
    this.drawerEl = this.menu.menuEl.createDiv({ cls: 'claudian-session-drawer', attr: { id: nextToolbarId('drawer') } });
    this.existingButton.setAttribute('aria-controls', this.drawerEl.id);
    this.search = new SessionListSearch(this.drawerEl, () => this.render());
    this.search.setPlaceholder(t('chat.sessions.search'));
    // The menu focuses this field when it opens on the drawer.
    this.search.inputEl.dataset.menuKey = 'search';
    this.search.inputEl.dataset.menuDefault = '';
    this.presentName();
  }

  get value(): string | null {
    return this.recipientId;
  }

  dispose(): void {
    this.list.cancel();
    this.browser.dispose();
  }

  private showDrawer(shown: boolean): void {
    this.drawerEl.hidden = !shown;
    // The pictures shrink into their tabs, to give their room to the drawer.
    this.tabsEl.toggleClass('claudian-recipient-tabs--compact', shown);
    this.newButton.setAttribute('aria-pressed', String(!shown));
    this.existingButton.setAttribute('aria-expanded', String(shown));
    if (!shown) return;
    this.search.reset(this.recipientId);
    this.render();
    // Sessions whose details were not needed until now join the open list.
    void this.host.loadConversationList().then(() => {
      if (this.menu.isOpen && !this.drawerEl.hidden) this.render();
    }, () => undefined);
  }

  private leaveSearch(): boolean {
    if (this.drawerEl.hidden) return false;
    if (this.search.isComposing) return true;
    if (!this.search.query) return false;
    this.search.setQuery('');
    this.search.inputEl.focus();
    return true;
  }

  private choose(recipientId: string | null): void {
    this.recipientId = recipientId;
    this.presentName();
    this.menu.close(true);
    this.options.onChange();
  }

  private presentName(): void {
    this.nameEl.setText(this.recipientId === null ? t('chat.scheduled.newSession') : describeSession(this.host, this.recipientId));
  }

  private render(): void {
    this.list.render(signal => this.renderList(signal));
    this.search.presentActiveRow();
  }

  private renderList(signal: AbortSignal): void {
    const { host, search } = this;
    const collapse = search.collapseOver(this.collapse);
    this.browser.renderHistoryDropdown(search.listEl, {
      ...sessionPanelOptions(host),
      isPicker: true,
      contentExists: path => linkedContentExists(host.app, path),
      sessionScope: 'active',
      showPinnedSection: true,
      preserveListState: true,
      searchQuery: search.query,
      getConversationStatus: id => ({ openState: 'closed', isRunning: host.sessionRuntimes.get(id)?.isWorking ?? false }),
      onSelectConversation: async id => this.choose(id),
      onRerender: () => this.render(),
      isGroupCollapsed: (key, defaultCollapsed) => collapse.isCollapsed(key, defaultCollapsed),
      onGroupCollapseChange: (key, collapsed) => collapse.setCollapsed(key, collapsed),
      signal,
    });
  }
}

/** An archived session cannot receive the prompt, as one that no longer exists. */
function describeSession(host: ChatFeatureHost, id: string): string {
  const session = host.getConversationSummary(id);
  return session && !session.isArchived ? session.title : t('chat.scheduled.unavailable');
}

function createTab(parent: HTMLElement, key: 'new' | 'existing', text: string, onClick: () => void): HTMLButtonElement {
  const button = parent.createEl('button', { cls: 'claudian-recipient-tab', attr: { type: 'button', 'data-menu-key': key } });
  drawRecipientArt(button.createSpan({ cls: 'claudian-recipient-art' }), key);
  button.createSpan({ cls: 'claudian-recipient-tab-label', text });
  button.addEventListener('click', onClick);
  return button;
}
