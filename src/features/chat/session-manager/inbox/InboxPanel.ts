import { Notice, setIcon } from 'obsidian';

import { type InboxMessage, type InboxSnapshot, type InboxThread, lastInboxMessage } from '@/core/messaging/InboxFiles';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import { t } from '@/i18n/i18n';
import { ToolbarMenu, ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

import { formatDayHeading, formatPastDay, formatTime, localDay } from '../../scheduled/scheduleDates';
import type { ListedTask } from '../../session-messaging/ScheduledTasks';
import { renderScheduledList } from '../ScheduledList';
import { button, iconButton } from './inboxControls';
import { type InboxDraft, InboxReader } from './InboxReader';
import type { MailNavigation } from './mailDelivery';
import { fillMailRow } from './mailRow';
import { type LetterDraft, NewLetter } from './NewLetter';

type MailFolder = 'inbox' | 'sent' | 'archived';
const MAIL_FOLDERS = [
  { key: 'inbox', icon: 'inbox', name: () => t('chat.inbox.title') },
  { key: 'sent', icon: 'send', name: () => t('chat.inbox.sentFolder') },
  { key: 'archived', icon: 'archive', name: () => t('chat.inbox.archived') },
] as const;

const SENT_PAGE_SIZE = 100;
let nextNameId = 0;

/** One inbox for both navigation layouts. Drafts outlive their popup, but never leave this view. */
export class InboxPanel {
  /** Each control that opens Mail, with the count it shows when it has room for one. */
  private readonly controls = new Map<HTMLElement, { countEl: HTMLElement; nameEl: HTMLElement } | null>();
  private readonly drafts = new Map<string, InboxDraft>();
  private unsubscribe?: () => void;
  private snapshot?: InboxSnapshot;
  private request?: Promise<InboxSnapshot>;
  private reader?: InboxReader;
  private folder: MailFolder | 'scheduled' = 'inbox';
  private readonly menus = new ToolbarMenuGroup();
  private letter?: NewLetter;
  private unsent?: LetterDraft;

  constructor(
    private readonly host: ChatFeatureHost,
    private readonly navigation: SessionSurfaceNavigation,
    private readonly rerender: () => void,
    private readonly refreshList: () => void,
  ) {}

  /** An icon marks unread mail with a dot. A `labeled` control names itself in text and counts the threads. */
  bind(control: HTMLElement, labeled = false): void {
    if (labeled) {
      control.createSpan({ text: t('chat.inbox.mailAndSchedule') });
      this.controls.set(control, {
        countEl: control.createSpan({ cls: 'claudian-mail-count' }),
        nameEl: control.createSpan({ cls: 'claudian-hidden', attr: { id: `claudian-mail-name-${nextNameId++}` } }),
      });
    } else this.controls.set(control, null);
    if (!this.unsubscribe) {
      this.unsubscribe = this.host.inbox.subscribe(() => void this.reload());
      void this.reload();
    }
    this.updateControl(control);
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.request = undefined;
    this.controls.clear();
    this.menus.destroy();
    this.reader?.close();
    this.letter?.close();
  }

  private updateControl(control: HTMLElement) {
    const count = this.snapshot?.unreadCount ?? 0;
    const labels = this.controls.get(control);
    if (!labels) {
      control.toggleClass('claudian-inbox-unread', count > 0);
      control.setAttribute('aria-label', count ? t('chat.inbox.unreadTitle', { count }) : t('chat.inbox.mailAndSchedule'));
      return;
    }
    const { countEl, nameEl } = labels;
    countEl.setText(count ? String(count) : '');
    countEl.toggleClass('claudian-hidden', !count);
    nameEl.setText(count ? t('chat.inbox.unreadTitle', { count }) : '');
    if (count) control.setAttribute('aria-labelledby', nameEl.id);
    else control.removeAttribute('aria-labelledby');
  }

  private async reload() {
    const pending = this.request = this.host.inbox.list();
    const snapshot = await pending.catch(() => null);
    if (this.request !== pending) return;
    if (!snapshot) {
      new Notice(t('chat.inbox.unavailable'));
      return;
    }
    this.snapshot = snapshot;
    for (const el of this.controls.keys()) this.updateControl(el);
    this.refreshList();
    if (this.reader) {
      const thread = snapshot.threads.find(row => row.id === this.reader?.threadId);
      if (thread) this.reader.update(thread, this.forwards(thread));
    }
  }

  private readonly mail: MailNavigation = {
    scheduled: id => {
      this.folder = 'scheduled';
      this.refreshList();
      const task = this.schedules().find(item => item.id === id && item.mail);
      if (task) this.openTask(task);
    },
    sent: threadId => {
      this.folder = 'sent';
      void this.reload().then(() => {
        if (!this.unsubscribe) return;
        const thread = this.snapshot?.threads.find(item => item.id === threadId);
        if (thread) this.open(thread);
      });
    },
  };

  private schedules() {
    try {
      return this.host.scheduledPrompts.list();
    } catch {
      // Scheduled has its own error view. Mail already delivered stays readable.
      return [];
    }
  }

  compose(target: 'now' | 'later' | ListedTask): void {
    if (this.letter || this.reader) return;
    const task = typeof target === 'string' ? undefined : target;
    const last = task?.repeat && this.snapshot?.threads
      .filter(thread => thread.messages[0].scheduleId === task.id)
      .sort((a, b) => b.messages[0].at - a.messages[0].at)[0];
    this.letter = new NewLetter(this.host, task, task ? undefined : this.unsent, target === 'later', this.mail, last, draft => {
      if (!task) this.unsent = draft;
      this.letter = undefined;
      this.refreshList();
    });
    this.letter.open();
  }

  private openTask(task: ListedTask) {
    if (!task.mail || task.mail.kind === 'compose') return this.compose(task);
    const { threadId } = task.mail.ref;
    const thread = this.snapshot?.threads.find(item => item.id === threadId);
    if (thread) this.open(thread, task);
    else new Notice(t('chat.inbox.unavailable'));
  }

  render(container: HTMLElement, signal: AbortSignal, layout: 'sidebar' | 'dropdown'): void {
    const scheduled = (body: HTMLElement) => renderScheduledList(body, {
      host: this.host, signal, open: task => this.openTask(task),
    });
    let list = container.querySelector<HTMLElement>(':scope > .claudian-inbox-list');
    // The header stays while its folder does, so its focus and open menu survive new mail.
    if (list?.dataset.folder !== this.folder) {
      this.menus.destroy();
      container.empty();
      list = container.createDiv({ cls: 'claudian-inbox-list', attr: { 'data-folder': this.folder } });
      this.renderHeader(list, layout, folder => {
        this.folder = folder;
        this.rerender();
        container.querySelector<HTMLElement>('.claudian-mail-tabs [aria-pressed="true"]')?.focus();
      });
    }
    if (this.folder === 'scheduled') {
      scheduled(list.querySelector<HTMLElement>('.claudian-mail-schedules') ?? list.createDiv({ cls: 'claudian-mail-schedules' }));
      return;
    }
    const archived = this.folder === 'archived';
    const previous = list.querySelector('.claudian-inbox-rows');
    const focus = previous?.querySelector<HTMLElement>(':focus')?.dataset.thread;
    const scroll = previous?.scrollTop ?? 0;
    previous?.remove();
    const rows = list.createDiv({ cls: 'claudian-inbox-rows' });
    if (!this.snapshot) return;
    if (this.snapshot.unavailableCount) rows.createDiv({ cls: 'claudian-inbox-empty', text: t('chat.inbox.unavailable') });
    const chats = new Map(this.host.getConversationList().map(chat => [chat.id, chat]));
    const pending = new Map<string, ListedTask>();
    for (const task of this.schedules()) {
      if (task.mail?.kind === 'reply' && !pending.has(task.mail.ref.threadId)) pending.set(task.mail.ref.threadId, task);
    }
    const today = localDay(new Date()).getTime();
    const yesterday = localDay(new Date(), -1).getTime();
    let group: { label: string; el: HTMLElement } | undefined;
    /** The threads arrive newest first, so each day's mail is together. */
    const groupOf = (day: number) => {
      const label = day === today || day === yesterday ? formatPastDay(new Date(day)) : t('chat.sessions.recency.older');
      if (group?.label !== label) {
        const id = `claudian-mail-day-${nextNameId++}`;
        rows.createDiv({ cls: 'claudian-mail-day', text: label, attr: { id } });
        group = { label, el: rows.createDiv({ attr: { role: 'group', 'aria-labelledby': id } }) };
      }
      return group.el;
    };
    const add = (thread: InboxThread, latest: InboxMessage) => {
      const chat = chats.get(thread.sessionId);
      const name = chat?.title || (latest.author.kind === 'agent' ? latest.author.title : t('chat.inbox.deleted'));
      const at = new Date(this.folder === 'sent' ? latest.at : thread.messages.at(-1)!.at);
      const task = pending.get(thread.id);
      const day = localDay(at).getTime();
      const row = button(groupOf(day), '', () => this.open(thread, undefined, task?.id));
      row.dataset.thread = thread.id;
      if (thread.unread) row.createSpan({ cls: 'claudian-inbox-unread-label', text: t('chat.inbox.unread') });
      row.toggleClass('claudian-inbox-row--unread', thread.unread);
      const failed = this.folder === 'sent' && latest.failed;
      const stamp = failed ? 'fresh' : this.folder === 'sent' ? 'postmarked' : thread.unread ? 'fresh' : 'read';
      const when = fillMailRow(row, { title: thread.subject, name, at, stamp });
      // What is still to happen matters more than when the letter came, which its day and its stamp also show.
      if (failed) when.setText(t('chat.inbox.notDelivered'));
      else if (this.drafts.has(thread.id)) when.setText(t('chat.inbox.draft'));
      else if (task?.at) {
        const sends = new Date(task.at);
        setIcon(when.createSpan({ attr: { role: 'img', 'aria-label': t('chat.scheduled.title') } }), 'clock');
        when.createSpan({ text: localDay(sends).getTime() === today ? formatTime(sends) : formatDayHeading(sends) });
      } else {
        when.createEl('time', { text: day >= yesterday ? formatTime(at) : formatPastDay(at) });
        when.addClass('claudian-mail-row-when--plain');
      }
      if (thread.id === focus) row.focus({ preventScroll: true });
    };
    const settle = (empty: Parameters<typeof t>[0]) => {
      if (!rows.childElementCount) rows.createDiv({ cls: 'claudian-inbox-empty', text: t(empty) });
      rows.scrollTop = scroll;
    };
    if (this.folder === 'sent') {
      void this.host.inbox.sent(this.snapshot).then(sent => {
        if (signal.aborted || !container.contains(rows)) return;
        let rendered = 0;
        const show = (limit: number) => {
          while (rendered < Math.min(limit, sent.length)) {
            const { thread, message } = sent[rendered++];
            add(thread, message);
          }
          if (rendered >= sent.length) return;
          const more = button(rows, t('chat.sessions.loadMore', { count: sent.length - rendered }), () => {
            more.remove();
            const next = rendered;
            show(rendered + SENT_PAGE_SIZE);
            rows.querySelectorAll<HTMLButtonElement>('[data-thread]')[next]?.focus();
          });
        };
        show(Math.max(SENT_PAGE_SIZE, previous?.querySelectorAll('[data-thread]').length ?? 0));
        settle('chat.inbox.emptySent');
      }, () => rows.createDiv({ cls: 'claudian-inbox-empty', text: t('chat.inbox.unavailable') }));
      return;
    }
    for (const thread of this.snapshot.threads) {
      if (thread.archived !== archived) continue;
      const latest = lastInboxMessage(thread, 'agent');
      if (latest) add(thread, latest);
    }
    settle(archived ? 'chat.inbox.emptyArchive' : 'chat.inbox.empty');
  }

  private renderHeader(
    list: HTMLElement,
    layout: 'sidebar' | 'dropdown',
    select: (folder: MailFolder | 'scheduled') => void,
  ): void {
    const header = list.createDiv({ cls: 'claudian-mail-tabs' });
    if (layout === 'dropdown') {
      const compose = iconButton(header, 'pen-line', t('chat.sessions.new'), () => this.compose('now'));
      compose.dataset.focusKey = 'new-mail';
    }
    const current = MAIL_FOLDERS.find(({ key }) => key === this.folder);
    const menu = new ToolbarMenu(header, {
      anchorCls: 'claudian-mail-folders', buttonCls: 'claudian-inbox-action', menuLabel: t('chat.inbox.folders'),
      closeOnSelect: true, group: this.menus, onOpen: () => undefined,
    });
    if (current) {
      setIcon(menu.createChipPart('claudian-mail-tab-icon'), current.key === 'inbox' ? 'mail' : current.icon);
      menu.createChipPart('claudian-mail-tab-name').setText(current.key === 'inbox' ? t('chat.inbox.mail') : current.name());
      menu.buttonEl.setAttribute('aria-pressed', 'true');
    } else {
      // From Schedule the label returns to Inbox, while the chevron still opens any folder.
      const mail = iconButton(menu.anchorEl, 'mail', t('chat.inbox.mail'), () => select('inbox'));
      mail.setAttribute('aria-pressed', 'false');
      menu.anchorEl.prepend(mail);
      menu.buttonEl.setAttribute('aria-label', t('chat.inbox.folders'));
    }
    for (const { key, icon, name } of MAIL_FOLDERS) {
      const item = menu.createItem(menu.menuEl, {
        role: 'menuitemradio', checked: key === this.folder, label: name(), key, showCheck: true, onSelect: () => select(key),
      });
      const iconEl = item.createSpan({ cls: 'claudian-mail-tab-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(iconEl, icon);
      item.prepend(iconEl);
    }
    iconButton(header, 'calendar-clock', t('chat.scheduled.tab'), () => select('scheduled'))
      .setAttribute('aria-pressed', String(this.folder === 'scheduled'));
    if (this.folder === 'scheduled') {
      const create = iconButton(list, 'plus', t('chat.scheduled.newSchedule'), () => this.compose('later'));
      create.addClass('claudian-new-schedule');
      create.dataset.focusKey = 'compose';
    }
  }

  private forwards(thread: InboxThread) {
    return this.snapshot?.threads.filter(item => item.source?.threadId === thread.id) ?? [];
  }

  private open(thread: InboxThread, task?: ListedTask, scheduledReplyId?: string) {
    if (this.reader || this.letter) return;
    const id = thread.messages[0].scheduleId;
    const series = id && this.schedules().some(item => item.id === id && item.repeat && item.mail) ? id : undefined;
    this.reader = new InboxReader(this.host, thread, this.forwards(thread), this.drafts, this.navigation, this.mail, series, () => {
      this.reader = undefined;
      this.refreshList();
    }, task, scheduledReplyId);
    this.reader.open();
  }
}
