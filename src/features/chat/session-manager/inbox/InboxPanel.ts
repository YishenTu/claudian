import { Notice } from 'obsidian';

import type { InboxSnapshot, InboxThread } from '@/core/messaging/InboxFiles';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import { t } from '@/i18n/i18n';

import { button, showContext, timeLabel } from './inboxControls';
import { type InboxDraft, InboxReader } from './InboxReader';

/** One inbox for both navigation layouts. Drafts outlive their popup, but never leave this view. */
export class InboxPanel {
  private readonly controls = new Set<HTMLElement>();
  private readonly drafts = new Map<string, InboxDraft>();
  private unsubscribe?: () => void;
  private snapshot?: InboxSnapshot;
  private request?: Promise<InboxSnapshot>;
  private reader?: InboxReader;
  private archived = false;

  constructor(
    private readonly host: ChatFeatureHost,
    private readonly navigation: SessionSurfaceNavigation,
    private readonly refreshList: () => void,
  ) {}

  bind(control: HTMLElement): void {
    this.controls.add(control);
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
    this.reader?.close();
  }

  private updateControl(control: HTMLElement) {
    const count = this.snapshot?.unreadCount ?? 0;
    control.toggleClass('claudian-inbox-unread', count > 0);
    control.setAttribute('aria-label', count ? t('chat.inbox.unreadTitle', { count }) : t('chat.inbox.title'));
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
    for (const el of this.controls) this.updateControl(el);
    this.refreshList();
    if (this.reader) {
      const thread = snapshot.threads.find(row => row.id === this.reader?.threadId);
      if (thread) this.reader.update(thread, this.forwards(thread));
    }
  }

  render(container: HTMLElement): void {
    const previous = container.querySelector('.claudian-inbox-rows');
    const focus = previous?.querySelector<HTMLElement>(':focus')?.dataset.thread;
    const scroll = previous?.scrollTop ?? 0;
    container.empty();
    const list = container.createDiv({ cls: 'claudian-inbox-list' });
    const header = list.createDiv({ cls: 'claudian-inbox-heading' });
    header.createSpan({ text: t(this.archived ? 'chat.inbox.archived' : 'chat.inbox.title') });
    const toggle = button(header, t(this.archived ? 'chat.inbox.showInbox' : 'chat.inbox.archived'), () => {
      this.archived = !this.archived;
      this.render(container);
      container.querySelector<HTMLElement>('.claudian-inbox-heading button')?.focus();
    });
    toggle.dataset.focusKey = 'add';
    const rows = list.createDiv({ cls: 'claudian-inbox-rows' });
    if (!this.snapshot) return;
    if (this.snapshot.unavailableCount) rows.createDiv({ text: t('chat.inbox.unavailable') });
    const chats = new Map(this.host.getConversationList().map(chat => [chat.id, chat]));
    let day = '';
    for (const thread of this.snapshot.threads) {
      if (thread.archived !== this.archived) continue;
      // Forwarding creates an independent thread. It arrives here when its recipient posts back.
      const latest = [...thread.messages].reverse().find(m => m.author.kind === 'agent');
      if (!latest || latest.author.kind !== 'agent') continue;
      const chat = chats.get(thread.sessionId);
      const name = chat?.title || latest.author.title;
      const at = thread.messages.at(-1)!.at;
      const date = timeLabel(at, true);
      if (date !== day) {
        rows.createDiv({ cls: 'claudian-inbox-day', text: date });
        day = date;
      }
      const label = [thread.unread && t('chat.inbox.unread'), name, thread.subject].filter(Boolean).join(', ');
      const row = button(rows, label, () => this.open(thread));
      row.empty();
      row.addClass('claudian-inbox-row');
      row.dataset.thread = thread.id;
      row.toggleClass('claudian-inbox-unread', thread.unread);
      const from = row.createSpan({ cls: 'claudian-inbox-from' });
      from.createSpan({ text: name });
      if (chat) {
        const context = from.createSpan({ cls: 'claudian-inbox-metadata' });
        showContext(context, this.host, chat);
        if (!context.childElementCount) context.remove();
      }
      from.createEl('time', { text: timeLabel(at) });
      row.createSpan({ cls: 'claudian-inbox-subject', text: thread.subject });
      const draft = this.drafts.get(thread.id)?.text;
      row.createSpan({ cls: 'claudian-inbox-preview', text: draft ? t('chat.inbox.draft') + ' · ' + draft : latest.text });
      if (thread.id === focus) row.focus({ preventScroll: true });
    }
    if (!day) rows.createDiv({ cls: 'claudian-inbox-day', text: t(this.archived ? 'chat.inbox.emptyArchive' : 'chat.inbox.empty') });
    rows.scrollTop = scroll;
  }

  private forwards(thread: InboxThread) {
    return this.snapshot?.threads.filter(item => item.source?.threadId === thread.id) ?? [];
  }

  private open(thread: InboxThread) {
    if (this.reader) return;
    this.reader = new InboxReader(this.host, thread, this.forwards(thread), this.drafts, this.navigation, () => {
      this.reader = undefined;
      this.refreshList();
    });
    this.reader.open();
  }
}
