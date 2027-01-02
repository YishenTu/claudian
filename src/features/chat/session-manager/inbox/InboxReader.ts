import { Notice } from 'obsidian';

import { type InboxMessage, type InboxThread, lastInboxMessage, previewedHistory } from '@/core/messaging/InboxFiles';
import type { NewSessionSetup } from '@/core/messaging/MailboxFile';
import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { MarkdownContentRenderer } from '@/features/chat/rendering/markdown/MarkdownContentRenderer';
import { getImagePreview } from '@/features/chat/rendering/markdown/previewableImages';
import { LETTER_PICKER } from '@/features/chat/scheduled/letterEditor';
import { LetterModal } from '@/features/chat/scheduled/LetterModal';
import { NewSessionPicker } from '@/features/chat/scheduled/NewSessionPicker';
import type { SessionSurfaceNavigation } from '@/features/chat/session-manager/SessionSurfaceShared';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import { t } from '@/i18n/i18n';
import { MarkdownRenderScope } from '@/shared/components/MarkdownRenderScope';
import { setModalAccessibility } from '@/shared/modals/AccessibleModal';
import { ImagePreviewModal } from '@/shared/modals/ImagePreviewModal';
import { registerFileLinkHandler } from '@/utils/fileLink';

import { drawPostageStamp, tintSky } from '../../scheduled/postageStamp';
import { createSendNote } from '../../scheduled/sendNote';
import type { SendTimePicker } from '../../scheduled/SendTimePicker';
import { scheduleError, taskActions } from '../../scheduled/taskActions';
import type { ListedTask } from '../../session-messaging/ScheduledTasks';
import { button, sentAt, showContext } from './inboxControls';
import { renderForwardPicker } from './InboxForwardPicker';
import { actionLabel, type DeliveryTime, type MailNavigation, mailTime, savedDestination, savedTime, scheduledTarget } from './mailDelivery';

export interface InboxDraft {
  text: string;
  time?: DeliveryTime;
  forwardTo?: InboxDestination;
  setup?: NewSessionSetup;
  /** Captured on selecting a forward, independent of recipient and draft edits. */
  forwardIds?: readonly string[];
  messageId: string;
  destination: InboxDestination | 'reply';
}

export class InboxReader extends LetterModal {
  private readonly markdown = new MarkdownRenderScope();
  private readonly renderer: MarkdownContentRenderer;
  private readonly history: HTMLElement;
  private readonly composer: HTMLFieldSetElement;
  private readonly chats = new Map<string, ConversationMeta>();
  private draft: InboxDraft;
  private picker?: SendTimePicker;
  private phase: 'opening' | 'ready' | 'sending' | 'closed' = 'opening';

  constructor(
    private readonly host: ChatFeatureHost,
    private thread: InboxThread,
    private forwards: readonly InboxThread[],
    private readonly drafts: Map<string, InboxDraft>,
    private readonly navigation: SessionSurfaceNavigation,
    private readonly mail: MailNavigation,
    private readonly series: string | undefined,
    private readonly release: () => void,
    private readonly task?: ListedTask,
    private readonly scheduledReplyId?: string,
  ) {
    super(host.app);
    this.modalEl.addClass('claudian-inbox-modal');
    this.history = this.contentEl.createDiv({
      cls: 'claudian-inbox-thread', attr: { role: 'region', 'aria-label': t('chat.inbox.conversation'), tabindex: '0' },
    });
    this.renderer = new MarkdownContentRenderer(this.app, this.markdown, this.history, () => host.settings);
    this.composer = this.contentEl.createEl('fieldset', { cls: 'claudian-inbox-compose claudian-mail-reply claudian-letter' });
    this.modalEl.addEventListener('pointerdown', event => {
      if (!this.preview?.contains(event.target as Node)) this.closePreview();
    });
    this.draft = task?.mail && task.mail.kind !== 'compose' ? {
      text: task.message.text, messageId: task.mail.ref.messageId, time: savedTime(task),
      setup: 'newSession' in task ? task.newSession : undefined,
      destination: task.mail.kind === 'reply' ? 'reply' : savedDestination(host, task),
    } : drafts.get(thread.id) ?? { text: '', messageId: this.latest.id, destination: 'reply' };
  }

  get threadId() { return this.thread.id; }

  private get latest(): InboxMessage {
    return this.thread.messages.at(-1)!;
  }

  override onOpen(): void {
    super.onOpen();
    this.markdown.load();
    this.markdown.register(registerFileLinkHandler(this.app, this.history));
    const images = new ImagePreviewModal();
    this.markdown.register(() => images.close());
    this.markdown.registerDomEvent(this.history, 'click', event => {
      const preview = getImagePreview(event.target as HTMLElement);
      if (preview) images.open(this.history.ownerDocument, preview, this.app.keymap);
    });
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
    if (!this.task && !this.sender && this.draft.destination === 'reply') this.draft.destination = this.newChat();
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
    const author = this.thread.messages.find(m => m.author.kind === 'agent')?.author;
    const at = new Date(this.latest.at);
    tintSky(this.modalEl, at);
    drawPostageStamp(this.titleEl.createDiv({ cls: 'claudian-mail-stamp' }), at);
    if (sender) {
      this.chatLink(from, sender, sender.title);
      showContext(from, this.host, sender);
    } else {
      if (author?.kind === 'agent') from.createSpan({ cls: 'claudian-inbox-from-name', text: author.title });
      from.createSpan({ text: t('chat.inbox.deleted') });
    }
    const heading = this.titleEl.createEl('h2', { text: this.thread.subject });
    setModalAccessibility(this.modalEl, heading);
    const byline = this.titleEl.createDiv({ cls: 'claudian-mail-byline' });
    const state = this.latest.failed ? 'chat.inbox.notDelivered'
      : this.latest.author.kind === 'user' ? 'chat.inbox.sentFolder' : 'chat.inbox.received';
    byline.createSpan({ text: t(state) + ' · ' + sentAt(this.latest.at) });
    const id = this.series;
    if (id) button(byline, t('chat.inbox.series'), () => {
      this.close();
      this.mail.scheduled(id);
    });
    const reply = this.scheduledReplyId;
    if (reply) button(byline, t('chat.inbox.editReply'), () => {
      this.close();
      this.mail.scheduled(reply);
    });
    if (!author) return;
    const tools = this.titleEl.createDiv({ cls: 'claudian-inbox-tools' });
    const unread = button(tools, '', () => this.change(this.host.inbox.markUnread(this.threadId)));
    unread.addClass('claudian-mail-icon', 'claudian-inbox-mark-unread');
    unread.setAttribute('aria-label', t('chat.inbox.readLater'));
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
    const changed = forwards.length !== this.forwards.length
      || thread.messages.some((message, index) => message.failed !== this.thread.messages[index]?.failed);
    this.forwards = forwards;
    const previous = this.thread;
    this.thread = thread;
    if (this.phase === 'opening' || this.phase === 'closed') return;
    const last = previous.messages.at(-1);
    if (previous.archived !== thread.archived || last?.id !== this.latest.id || last?.failed !== this.latest.failed) this.header();
    if (this.phase === 'sending') return;
    if (last?.id === this.latest.id) {
      if (changed) {
        this.renderMessages(this.atBottom());
        this.renderComposer(this.composer.contains(this.composer.ownerDocument.activeElement));
      }
      return;
    }
    const follow = this.atBottom();
    // Only an untouched reply follows incoming mail. Never extend a forward or a selected earlier quote.
    if (!this.task && this.draft.destination === 'reply' && !this.draft.text && follow && this.draft.messageId === last?.id) {
      this.draft.messageId = this.latest.id;
    }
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
        // The letters already there when the sheet opens stay still.
        row.toggleClass('claudian-inbox-message--new', rendered.length > 0);
        const body = row.createDiv({ cls: 'claudian-message-content markdown-rendered' });
        pending.push(this.renderer.render(body, message.text));
      }
      if (message === latest) {
        if (!i) return;
        const line = this.history.createDiv({ cls: 'claudian-inbox-divider', attr: { role: 'separator' } });
        row.before(line);
      } else if (!row.querySelector('.claudian-message-actions')) {
        const actions = row.createDiv({ cls: 'claudian-message-actions claudian-user-msg-actions' });
        if (!mine) actions.createEl('time', { text: sentAt(message.at) });
        if (!mine && this.sender) button(actions, t('chat.inbox.earlierReply'), () => this.target(message, 'reply'), 'reply');
        button(actions, t('chat.inbox.earlierForward'), () => this.target(message, this.forwardDestination), 'forward');
        if (mine) actions.createEl('time', { text: sentAt(message.at) });
      }
      if (message !== latest && message.failed && !row.querySelector('.claudian-mail-failed')) {
        row.createEl('small', { cls: 'claudian-mail-failed', text: t('chat.inbox.notDelivered') });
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

  /** The quote opened over the letter to check what a reply includes. */
  private get preview() {
    return this.composer.querySelector<HTMLDetailsElement>('.claudian-inbox-quote[open]');
  }

  private closePreview(): boolean {
    const { preview } = this;
    if (!preview) return false;
    preview.open = false;
    return true;
  }

  protected override backOut(): boolean {
    if (super.backOut()) return true;
    const summary = this.preview?.querySelector('summary');
    if (!this.closePreview()) return false;
    summary?.focus();
    return true;
  }

  private newChat(): InboxDestination {
    const project = this.host.projects.get(this.sender?.projectId);
    return project && !project.isArchived ? { kind: 'new_chat', projectId: project.id } : { kind: 'new_chat' };
  }

  private get forwardDestination(): InboxDestination {
    return this.draft.destination === 'reply' ? this.draft.forwardTo ?? this.newChat() : this.draft.destination;
  }

  private target(message: InboxMessage, destination: InboxDraft['destination']) {
    if (this.phase !== 'ready') return;
    this.draft.messageId = message.id;
    this.draft.forwardIds = undefined;
    if (this.draft.destination !== 'reply') this.draft.forwardTo = this.draft.destination;
    this.draft.destination = destination;
    this.renderComposer();
  }

  /** Send now operates on the saved task, so offer it only for an unchanged quote and delivery. */
  private unchanged(task: ListedTask) {
    const { destination, text, time, messageId } = this.draft;
    const { mail } = task;
    if (!mail || mail.kind === 'compose' || mail.ref.messageId !== messageId || task.message.text !== text
      || task.at !== time?.at.toISOString()) return false;
    if (destination === 'reply') return mail.kind === 'reply';
    if (mail.kind !== 'forward') return false;
    const saved = savedDestination(this.host, task);
    if (destination.kind === 'existing') return saved.kind === 'existing' && saved.sessionId === destination.sessionId;
    // A picker edit replaces the immutable setup. Send now must never run the old saved version.
    return 'newSession' in task && task.newSession === this.draft.setup
      && saved.kind === destination.kind && saved.projectId === destination.projectId && saved.taskFolderPath === destination.taskFolderPath;
  }

  private renderComposer(focus = true) {
    const follow = this.atBottom();
    const { destination, messageId } = this.draft;
    const replying = destination === 'reply';
    const message = this.thread.messages.find(item => item.id === messageId)!;
    this.picker?.close(false);
    this.menus.destroy();
    const box = this.composer;
    box.empty();
    let included: InboxMessage[];
    try {
      const eligible = this.host.inbox.quote(this.thread, messageId);
      included = !replying && this.draft.forwardIds ? previewedHistory(eligible, this.draft.forwardIds) : eligible;
    } catch {
      box.createDiv({ text: t('chat.inbox.quoteUnavailable'), attr: { role: 'alert' } });
      const retry = button(box, t('common.retry'), () => this.renderComposer());
      if (focus) retry.focus({ preventScroll: true });
      return;
    }
    const blocked = !replying && included.at(-1)?.id !== messageId;
    const ids = included.map(item => item.id);
    if (!replying && !blocked) this.draft.forwardIds = ids;
    const top = box.createDiv({ cls: 'claudian-inbox-to' });
    const toggle = top.createDiv({ cls: 'claudian-inbox-toggle' });
    const replyLabel = t(message.author.kind === 'user' ? 'chat.inbox.followUp' : 'chat.inbox.reply');
    const reply = button(toggle, replyLabel, () => this.target(message, 'reply'));
    reply.disabled = !this.sender;
    reply.setAttribute('aria-pressed', String(replying));
    button(toggle, t('chat.inbox.forward'), () => this.target(message, this.forwardDestination))
      .setAttribute('aria-pressed', String(!replying));
    const picker = this.picker = mailTime(this.host, top, box, this.draft.time, !!this.task, false, time => {
      this.draft.time = time;
      update();
    });
    const showNote = createSendNote(top, picker, false);
    const controls = box.createDiv({ cls: LETTER_PICKER });
    let setup: NewSessionPicker | undefined;
    const showSetup = () => {
      const target = this.draft.destination;
      const hidden = target === 'reply' || target.kind === 'existing';
      controls.toggleClass('claudian-hidden', hidden);
      if (hidden || setup) return;
      setup = new NewSessionPicker(controls, this.host, this.menus, () => picker.immediate, this.draft.setup, value => {
        this.draft.setup = value;
        update();
      });
      // Pin the displayed profile through thread refreshes and switches to Reply.
      if (this.host.settings.newChatProfileId) this.draft.setup ??= setup.value;
    };
    if (!replying) {
      const address = box.createDiv({ cls: 'claudian-inbox-to claudian-mail-address' });
      renderForwardPicker(address, this.host, this.menus, this.chats, () => this.forwardDestination, next => {
        this.draft.destination = next;
        showSetup();
        update();
      });
    }
    if (message.id !== this.latest.id) {
      button(box, sentAt(message.at) + ' · ' + t('chat.inbox.includeLatest'), () => this.target(this.latest, this.draft.destination))
        .addClass('claudian-mail-until');
    }
    if (blocked) box.createDiv({ cls: 'claudian-inbox-note', text: t('chat.inbox.forwardUnavailable'), attr: { role: 'alert' } });
    const restore = box.createDiv({ cls: 'claudian-inbox-note', text: t('chat.inbox.restores') });
    const text = box.createEl('textarea', {
      attr: { rows: '1', 'aria-label': replying ? replyLabel : t('chat.inbox.forward'),
        placeholder: t(!replying ? 'chat.inbox.instruction' : message.author.kind === 'user' ? 'chat.inbox.writeFollowUp' : 'chat.inbox.write') },
    });
    text.value = this.draft.text;
    box.append(controls);
    showSetup();
    const foot = box.createDiv({ cls: 'claudian-inbox-foot' });
    if (included.length) this.quote(foot, included, t(included.length === 1 ? 'chat.inbox.oneIncluded' : 'chat.inbox.included', { count: included.length }));
    const group = foot.createSpan({ cls: 'claudian-inbox-send-group' });
    const actions = this.task && this.unchanged(this.task) ? taskActions(group, this.host, this.task, () => this.close()) : null;
    const archive = button(group, t('chat.inbox.sendArchive'), () => void this.send(true, ids, setup));
    const send = button(group, t('chat.inbox.send'), () => void this.send(false, ids, setup));
    send.addClass('claudian-inbox-send');
    if (actions) send.remove();
    const edited = () => {
      if (actions?.isConnected) actions.replaceWith(send);
    };
    const update = () => {
      const target = this.draft.destination;
      const recipient = target === 'reply' ? this.sender : target.kind === 'existing' ? this.chats.get(target.sessionId) : null;
      restore.toggleClass('claudian-hidden', !recipient?.isArchived);
      actionLabel(send, picker, !!this.task);
      if (picker.immediate && !this.thread.archived && this.thread.messages.some(item => item.author.kind === 'agent')) send.before(archive);
      else archive.remove();
      if (this.task && !this.unchanged(this.task)) edited();
      sync();
    };
    /** Runs as the user writes too, since the time can pass meanwhile. */
    const sync = () => {
      const target = this.draft.destination;
      const missingProvider = target !== 'reply' && target.kind !== 'existing' && !setup?.provider;
      send.disabled = archive.disabled = showNote() || blocked || missingProvider || !text.value.trim();
    };
    update();
    const resize = () => {
      const stick = this.atBottom();
      this.draft.text = text.value;
      sync();
      text.setCssProps({ height: 'auto' });
      text.setCssProps({ height: text.scrollHeight + 'px' });
      if (stick) this.history.scrollTop = this.history.scrollHeight;
    };
    text.addEventListener('input', () => { resize(); edited(); });
    text.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
        event.preventDefault();
        if (send.isConnected && !send.disabled) void this.send(event.shiftKey && archive.isConnected, ids, setup);
      }
    });
    resize();
    if (focus) {
      text.focus({ preventScroll: true });
      text.setSelectionRange(text.value.length, text.value.length);
    }
    if (follow) this.history.scrollTop = this.history.scrollHeight;
  }

  private async send(archive: boolean, ids: readonly string[], setup?: NewSessionPicker) {
    const { destination, text, messageId } = this.draft;
    if (this.phase !== 'ready' || !text.trim()) return;
    const picker = this.picker;
    if (!picker) return;
    if (!picker.immediate && picker.at.getTime() <= Date.now()) {
      new Notice(t('chat.scheduled.passed'));
      return;
    }
    const immediate = picker.immediate && destination !== 'reply' && destination.kind !== 'existing'
      ? setup?.forImmediateSend() : undefined;
    if (immediate === null) return;
    picker.close(false);
    this.phase = 'sending';
    if (!this.task) this.drafts.delete(this.threadId);
    this.composer.disabled = true;
    const ref = { threadId: this.threadId, messageId };
    const inbox = this.host.inbox;
    const archiveThrough = archive ? lastInboxMessage(this.thread, 'agent')?.id : undefined;
    try {
      if (!picker.immediate) {
        const task = this.task;
        const target = destination === 'reply' ? { recipientId: this.thread.sessionId }
          : scheduledTarget(this.host, destination, this.draft.setup);
        const id = await this.host.scheduledPrompts.save({
          ...target, title: this.thread.subject, text, at: picker.at.toISOString(),
          mail: { kind: destination === 'reply' ? 'reply' : 'forward', ref },
        }, task);
        if (this.modalEl.isConnected) {
          this.close();
          this.mail.scheduled(id);
        }
        return;
      }
      const recipient = destination === 'reply' || destination.kind === 'existing'
        ? destination : { ...destination, ...immediate };
      const result = await (recipient === 'reply' ? inbox.reply(ref, text) : inbox.forward(ref, text, recipient, ids));
      this.draft.text = '';
      this.draft = { text: '', destination: this.sender ? 'reply' : this.newChat(), messageId: this.latest.id };
      new Notice(t(result.historySaved ? 'chat.inbox.sent' : 'chat.inbox.historyFailed'));
      if (archiveThrough) this.change(inbox.setArchived(this.threadId, true, archiveThrough));
    } catch (error) {
      if (!this.task && !this.modalEl.isConnected && !this.drafts.has(this.threadId)) this.drafts.set(this.threadId, this.draft);
      new Notice(picker.immediate ? t('chat.inbox.sendFailed') : scheduleError(error, 'chat.scheduled.saveFailed'));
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
    this.picker?.close(false);
    if (!this.task) {
      if (this.phase !== 'sending' && this.draft.text.trim()) this.drafts.set(this.threadId, this.draft);
      else this.drafts.delete(this.threadId);
    }
    this.phase = 'closed';
    super.onClose();
    this.renderer.dispose();
    this.markdown.unload();
    this.release();
  }
}
