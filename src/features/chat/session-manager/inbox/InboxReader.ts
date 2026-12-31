import { MarkdownRenderer, Notice } from 'obsidian';

import type { InboxMessage, InboxThread } from '@/core/messaging/InboxFiles';
import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import { AccessibleModal, setModalAccessibility } from '@/shared/modals/AccessibleModal';

import { button, showContext, timeLabel } from './inboxControls';
import { renderForwardPicker } from './InboxForwardPicker';

export interface InboxDraft {
  text: string;
  forwardTo?: InboxDestination;
  messageId: string;
  destination: InboxDestination | 'reply';
}

export class InboxReader extends AccessibleModal {
  private readonly markdown = new MarkdownRenderScope();
  private readonly history: HTMLElement;
  private readonly composer: HTMLFieldSetElement;
  private readonly chats = new Map<string, ConversationMeta>();
  private draft: InboxDraft;
  private phase: 'opening' | 'ready' | 'sending' | 'closed' = 'opening';

  constructor(
    private readonly host: ChatFeatureHost,
    private thread: InboxThread,
    private forwards: readonly InboxThread[],
    private readonly drafts: Map<string, InboxDraft>,
    private readonly navigation: SessionSurfaceNavigation,
    private readonly release: () => void,
  ) {
    super(host.app);
    this.modalEl.addClass('claudian-inbox-modal');
    this.history = this.contentEl.createDiv({
      cls: 'claudian-inbox-thread', attr: { role: 'region', 'aria-label': t('chat.inbox.conversation'), tabindex: '0' },
    });
    this.composer = this.contentEl.createEl('fieldset', { cls: 'claudian-inbox-compose' });
    this.draft = drafts.get(thread.id) ?? { text: '', messageId: this.latest.id, destination: 'reply' };
  }

  get threadId() { return this.thread.id; }

  private get latest(): InboxMessage {
    return [...this.thread.messages].reverse().find(m => m.author.kind === 'agent')!;
  }

  override onOpen(): void {
    this.markdown.load();
    this.setTitle(this.thread.subject);
    void this.prepare().catch(() => {
      if (this.phase !== 'closed') {
        new Notice(t('chat.inbox.unavailable'));
        this.close();
      }
    });
  }

  private async prepare() {
    const chats = await this.host.loadConversationList();
    if (this.phase === 'closed') return;
    for (const chat of chats) this.chats.set(chat.id, chat);
    if (!this.sender && this.draft.destination === 'reply') this.draft.destination = this.newChat();
    this.phase = 'ready';
    this.header();
    if (this.thread.source) this.quote(this.history, this.thread.source.history, t('chat.inbox.source'));
    this.renderMessages();
    this.renderComposer();
    this.read();
  }

  private read() {
    if (this.thread.unread) {
      void this.host.inbox.markRead(this.threadId, this.thread.messages.at(-1)!.id)
        .catch(() => new Notice(t('chat.inbox.changeFailed')));
    }
  }

  private get sender() { return this.chats.get(this.thread.sessionId); }

  private header() {
    this.titleEl.empty();
    const sender = this.sender;
    const from = this.titleEl.createDiv({ cls: 'claudian-inbox-from' });
    const author = this.latest.author;
    if (sender) {
      this.chatLink(from, sender, sender.title);
      showContext(from, this.host, sender);
    } else if (author.kind === 'agent') {
      from.createSpan({ text: author.title });
      from.createSpan({ text: t('chat.inbox.deleted') });
    }
    const heading = this.titleEl.createEl('h2', { text: this.thread.subject });
    setModalAccessibility(this.modalEl, heading);
    const tools = this.titleEl.createDiv({ cls: 'claudian-inbox-tools' });
    const unread = button(tools, t('chat.inbox.readLater'), () => this.change(this.host.inbox.markUnread(this.threadId)));
    unread.empty();
    unread.addClass('claudian-inbox-mark-unread');
    const archived = this.thread.archived;
    button(tools, t(archived ? 'chat.inbox.restore' : 'chat.sessions.archive'),
      () => this.change(this.host.inbox.setArchived(this.threadId, !archived)), archived ? 'archive-restore' : 'archive');
  }

  private chatLink(parent: HTMLElement, chat: ConversationMeta, label: string) {
    const name = button(parent, label, () => {
      this.close();
      void this.navigation.openConversation(chat.id).catch(() => new Notice(t('chat.inbox.unavailable')));
    });
    name.disabled = !!chat.isArchived;
  }

  private change(operation: Promise<void>) {
    void operation.then(() => this.close(), () => new Notice(t('chat.inbox.changeFailed')));
  }

  /** Keep a draft addressed to the message the user saw, even if another post arrives. */
  update(thread: InboxThread, forwards: readonly InboxThread[]) {
    const changed = forwards.length !== this.forwards.length;
    this.forwards = forwards;
    const previous = this.thread;
    this.thread = thread;
    if (this.phase !== 'ready') return;
    if (previous.archived !== thread.archived) this.header();
    if (previous.messages.at(-1)?.id === thread.messages.at(-1)?.id) {
      if (changed) this.renderMessages(this.atBottom());
      return;
    }
    const follow = this.atBottom();
    if (!this.draft.text && follow) this.draft.messageId = this.latest.id;
    this.renderMessages(follow);
    this.renderComposer(this.composer.contains(this.composer.ownerDocument.activeElement));
    if (follow) this.read();
  }

  private atBottom() {
    return this.history.scrollHeight - this.history.scrollTop - this.history.clientHeight < 8;
  }

  private renderMessages(follow = true) {
    const latest = this.latest;
    const previous = this.history.scrollTop;
    // The immutable prefix stays mounted, including its Markdown components and links.
    this.history.querySelector('.claudian-inbox-divider')?.remove();
    const rendered = this.history.querySelectorAll<HTMLElement>('.claudian-inbox-message');
    const pending: Promise<void>[] = [];
    this.thread.messages.forEach((message, i) => {
      const mine = message.author.kind === 'user';
      const row = rendered[i] ?? this.history.createEl('article', {
        cls: 'claudian-inbox-message claudian-message claudian-message-' + (mine ? 'user' : 'assistant'),
        attr: { 'aria-label': mine ? t('chat.inbox.you') : message.author.title },
      });
      if (!rendered[i]) {
        const body = row.createDiv({ cls: 'claudian-message-content markdown-rendered' });
        pending.push(MarkdownRenderer.render(this.app, message.text, body, '', this.markdown)
          .catch(() => body.setText(message.text)));
      }
      if (message === latest) {
        const line = this.history.createDiv({ cls: 'claudian-inbox-divider', attr: { role: 'separator' } });
        line.createEl('time', { text: this.stamp(message) });
        if (!i) line.addClass('claudian-inbox-time-only');
        row.before(line);
      } else if (!row.querySelector('.claudian-message-actions')) {
        const actions = row.createDiv({ cls: 'claudian-message-actions claudian-user-msg-actions' });
        if (mine) actions.createEl('time', { text: this.stamp(message) });
        if (!mine && this.sender) button(actions, t('chat.inbox.earlierReply'), () => this.target(message, 'reply'), 'reply');
        button(actions, t('chat.inbox.earlierForward'), () => this.target(message, this.newChat()), 'forward');
        if (!mine) actions.createEl('time', { cls: 'claudian-message-timestamp', text: this.stamp(message) });
      }
    });
    this.history.querySelectorAll(':scope > .claudian-inbox-forward').forEach(el => el.remove());
    if (this.forwards.length) {
      const chats = new Map(this.host.getConversationList().map(chat => [chat.id, chat]));
      for (const forwarded of this.forwards) {
        const chat = chats.get(forwarded.sessionId);
        if (!chat) continue;
        const event = this.history.createDiv({ cls: 'claudian-inbox-forward' });
        this.chatLink(event, chat, t('chat.inbox.forwarded', { chat: chat.title || t('chat.inbox.newChat') }));
        showContext(event, this.host, chat);
      }
    }
    this.history.scrollTop = follow ? this.history.scrollHeight : previous;
    const top = this.history.scrollTop;
    if (follow) void Promise.all(pending).then(() => {
      if (this.history.scrollTop === top) this.history.scrollTop = this.history.scrollHeight;
    });
  }

  private stamp(message: InboxMessage) {
    return timeLabel(message.at, true) + ' · ' + timeLabel(message.at);
  }

  private quote(container: HTMLElement, items: readonly InboxMessage[], label: string) {
    const details = container.createEl('details', { cls: 'claudian-inbox-quote' });
    details.createEl('summary', { text: label });
    details.addEventListener('toggle', () => {
      if (!details.open || details.querySelector('ol')) return;
      const list = details.createEl('ol', { attr: { tabindex: '0' } });
      for (const { author, text } of items) {
        const item = list.createEl('li');
        item.createEl('strong', { text: author.kind === 'user' ? t('chat.inbox.you') : author.title });
        item.createDiv({ text });
      }
    });
  }

  private newChat(): InboxDestination {
    const project = this.host.projects.get(this.sender?.projectId);
    return project && !project.isArchived ? { kind: 'new_chat', projectId: project.id } : { kind: 'new_chat' };
  }

  private target(message: InboxMessage, destination: InboxDraft['destination']) {
    if (this.phase !== 'ready') return;
    this.draft.messageId = message.id;
    if (this.draft.destination !== 'reply') this.draft.forwardTo = this.draft.destination;
    this.draft.destination = destination;
    this.renderComposer();
  }

  private renderComposer(focus = true) {
    const follow = this.atBottom();
    const { destination, messageId } = this.draft;
    const replying = destination === 'reply';
    const index = this.thread.messages.findIndex(m => m.id === messageId);
    const message = this.thread.messages[index];
    const included = [...(this.thread.source?.history ?? []), ...this.thread.messages.slice(0, index + 1)];
    const box = this.composer;
    box.empty();
    const top = box.createDiv({ cls: 'claudian-inbox-to' });
    const toggle = top.createDiv({ cls: 'claudian-inbox-toggle' });
    const reply = button(toggle, t('chat.inbox.reply'), () => this.target(message, 'reply'));
    reply.disabled = !this.sender || message.author.kind === 'user';
    reply.setAttribute('aria-pressed', String(replying));
    button(toggle, t('chat.inbox.forward'), () => this.target(message, replying ? this.draft.forwardTo ?? this.newChat() : destination))
      .setAttribute('aria-pressed', String(!replying));
    if (!replying) {
      renderForwardPicker(top, this.host, this.chats, destination, next => this.target(message, next));
    }
    if (message.id !== this.latest.id) {
      const reset = button(top, t('chat.inbox.latest'), () => this.target(this.latest, this.sender ? 'reply' : this.newChat()));
      reset.setText(this.stamp(message) + ' ×');
    }
    const recipient = replying ? this.sender : destination.kind === 'existing' ? this.chats.get(destination.sessionId) : null;
    if (recipient?.isArchived) box.createDiv({ cls: 'claudian-inbox-note', text: t('chat.inbox.restores') });
    const text = box.createEl('textarea', {
      attr: { rows: '1', 'aria-label': t(replying ? 'chat.inbox.reply' : 'chat.inbox.forward'),
        placeholder: t(replying ? 'chat.inbox.write' : 'chat.inbox.instruction') },
    });
    text.value = this.draft.text;
    const foot = box.createDiv({ cls: 'claudian-inbox-foot' });
    this.quote(foot, included, t(included.length === 1 ? 'chat.inbox.oneIncluded' : 'chat.inbox.included', { count: included.length }));
    const group = foot.createSpan({ cls: 'claudian-inbox-send-group' });
    const archive = button(group, t('chat.inbox.sendArchive'), () => void this.send(true));
    archive.addClass('claudian-inbox-secondary');
    const send = button(group, t('chat.inbox.send'), () => void this.send(false));
    send.addClass('claudian-inbox-send');
    const resize = () => {
      const stick = this.atBottom();
      this.draft.text = text.value;
      send.disabled = archive.disabled = !text.value.trim();
      text.setCssProps({ height: 'auto' });
      text.setCssProps({ height: text.scrollHeight + 'px' });
      if (stick) this.history.scrollTop = this.history.scrollHeight;
    };
    text.addEventListener('input', resize);
    text.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
        event.preventDefault();
        void this.send(event.shiftKey);
      }
    });
    resize();
    if (focus) {
      text.focus({ preventScroll: true });
      text.setSelectionRange(text.value.length, text.value.length);
    }
    if (follow) this.history.scrollTop = this.history.scrollHeight;
  }

  private async send(archive: boolean) {
    const { destination, text, messageId } = this.draft;
    if (this.phase !== 'ready' || !text.trim()) return;
    this.phase = 'sending';
    this.drafts.delete(this.threadId);
    this.composer.disabled = true;
    const ref = { threadId: this.threadId, messageId };
    const inbox = this.host.inbox;
    try {
      const result = await (destination === 'reply' ? inbox.reply(ref, text) : inbox.forward(ref, text, destination));
      this.draft.text = '';
      this.draft = { text: '', destination: this.sender ? 'reply' : this.newChat(), messageId: this.latest.id };
      new Notice(t(!result.historySaved ? 'chat.inbox.historyFailed' : result.status === 'queued' ? 'chat.inbox.queued' : 'chat.inbox.sent'));
      if (archive) this.change(inbox.setArchived(this.threadId, true));
    } catch {
      if (!this.modalEl.isConnected && !this.drafts.has(this.threadId)) this.drafts.set(this.threadId, this.draft);
      new Notice(t('chat.inbox.sendFailed'));
    } finally {
      if (this.phase === 'sending') {
        this.phase = 'ready';
        this.composer.disabled = false;
        this.renderMessages();
        this.renderComposer();
      }
    }
  }

  override onClose(): void {
    if (this.phase === 'closed') return;
    if (this.phase !== 'sending' && this.draft.text.trim()) this.drafts.set(this.threadId, this.draft);
    else this.drafts.delete(this.threadId);
    this.phase = 'closed';
    this.markdown.unload();
    this.release();
  }
}
