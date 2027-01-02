import { Notice } from 'obsidian';

import type { InboxThread } from '@/core/messaging/InboxFiles';
import type { NewSessionSetup } from '@/core/messaging/MailboxFile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { createLetterEditor } from '@/features/chat/scheduled/letterEditor';
import { LetterModal } from '@/features/chat/scheduled/LetterModal';
import { NewSessionPicker } from '@/features/chat/scheduled/NewSessionPicker';
import { tintSky } from '@/features/chat/scheduled/postageStamp';
import { createSendNote } from '@/features/chat/scheduled/sendNote';
import type { SendTimePicker } from '@/features/chat/scheduled/SendTimePicker';
import { scheduleError, taskActions } from '@/features/chat/scheduled/taskActions';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';
import { t } from '@/i18n/i18n';

import { button, sentAt } from './inboxControls';
import { renderForwardPicker } from './InboxForwardPicker';
import {
  actionLabel, type DeliveryTime, laterTime, type MailNavigation, mailTime, savedDestination, savedTime, scheduledTarget, startKind,
} from './mailDelivery';

export interface LetterDraft {
  subject: string;
  text: string;
  destination: InboxDestination;
  setup?: NewSessionSetup;
  time: DeliveryTime;
}

/** Writes a letter, or changes what is scheduled. A task without `mail` stays one that agents can manage. */
export class NewLetter extends LetterModal {
  private readonly draft: LetterDraft;
  private picker?: SendTimePicker;
  private setup?: NewSessionPicker;
  private phase: 'opening' | 'ready' | 'sending' | 'closed' = 'opening';

  constructor(
    private readonly host: ChatFeatureHost,
    private readonly task: ListedTask | undefined,
    draft: LetterDraft | undefined,
    /** Starts at a later time instead of now. */
    later: boolean,
    private readonly mail: MailNavigation,
    private readonly last: InboxThread | undefined,
    private readonly release: (draft?: LetterDraft) => void,
  ) {
    super(host.app);
    this.draft = task ? {
      subject: task.title, text: task.message.text, destination: savedDestination(host, task),
      setup: 'newSession' in task ? task.newSession : undefined, time: savedTime(task),
    } : draft ?? {
      subject: '', text: '', destination: { kind: 'new_chat' }, time: { ...laterTime(), immediate: !later },
    };
  }

  override onOpen() {
    super.onOpen();
    this.modalEl.addClass('claudian-inbox-modal', 'claudian-mail-editor');
    this.setTitle(t(this.task ? 'chat.scheduled.title' : 'chat.inbox.newLetter'));
    void this.prepare().catch(() => {
      if (this.phase === 'closed') return;
      new Notice(t('chat.inbox.unavailable'));
      this.close();
    });
  }

  private async prepare() {
    const chats = new Map((await this.host.loadConversationList()).map(chat => [chat.id, chat]));
    if (this.phase === 'closed') return;
    const { task, draft, host } = this;
    const isMail = !task || !!task.mail;
    const { box, envelope, address, subject, timeRow, text, foot, controls } = createLetterEditor(this, isMail);
    subject.value = draft.subject;
    text.value = draft.text;
    const actions = task && taskActions(foot, host, task, () => this.close());
    const send = button(foot, '', () => void this.submit(box));
    send.addClass('claudian-inbox-send');
    if (actions) send.remove();
    const update = () => {
      if (actions?.isConnected) actions.replaceWith(send);
      sync();
    };
    const picker = this.picker = mailTime(host, timeRow, envelope, draft.time, !!task, true, time => {
      draft.time = time;
      update();
    });
    const showNote = createSendNote(timeRow, picker, task?.at === null);
    const restore = timeRow.createDiv({ cls: 'claudian-inbox-note' });
    /** Runs as the user writes too, since the time can pass meanwhile. */
    const sync = (saved = false) => {
      actionLabel(send, picker, !!task);
      tintSky(this.modalEl, picker.immediate ? new Date() : picker.at);
      const to = draft.destination;
      const archived = to.kind === 'existing' && chats.get(to.sessionId)?.isArchived;
      const blocked = archived && (!isMail || (!saved && !!picker.repeat));
      restore.toggleClass('claudian-hidden', !archived);
      restore.setText(t(blocked ? 'chat.scheduled.activeRequired' : 'chat.inbox.restores'));
      const missingProvider = to.kind !== 'existing' && !this.setup?.provider;
      send.disabled = showNote() || !!blocked || missingProvider || !draft.subject.trim() || !draft.text.trim();
    };
    if (this.last) {
      const last = this.last;
      button(timeRow, t('chat.inbox.lastSent') + ' · ' + sentAt(last.messages[0].at), () => {
        this.close();
        this.mail.sent(last.id);
      });
    }
    const show = () => {
      const { destination } = draft;
      const existing = destination.kind === 'existing';
      controls.toggleClass('claudian-hidden', existing);
      if (!existing && !this.setup) this.setup = new NewSessionPicker(controls, host, this.menus, () => picker.immediate, draft.setup, update);
    };
    renderForwardPicker(address, host, this.menus, chats, () => draft.destination, next => {
      draft.destination = next;
      show();
      update();
    }, task && !task.mail ? startKind(host, undefined, false) : undefined);
    show();
    sync(!!task);
    const edit = () => {
      draft.subject = subject.value;
      draft.text = text.value;
      update();
    };
    subject.addEventListener('input', edit);
    text.addEventListener('input', edit);
    text.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        if (send.isConnected && !send.disabled) void this.submit(box);
      }
    });
    this.phase = 'ready';
    (subject.value ? text : subject).focus();
  }

  private async submit(box: HTMLFieldSetElement) {
    const { draft: { subject, text, destination }, picker, host, task } = this;
    const isMail = !task || !!task.mail;
    if (this.phase !== 'ready' || !picker || !subject.trim() || !text.trim()) return;
    if (!picker.immediate && picker.at.getTime() <= Date.now()) {
      new Notice(t('chat.scheduled.passed'));
      return;
    }
    const setup = destination.kind === 'existing' ? undefined
      : picker.immediate ? this.setup?.forImmediateSend() : this.setup?.value;
    if (setup === null) return;
    this.phase = 'sending';
    box.disabled = true;
    picker.close(false);
    let show: (() => void) | undefined;
    try {
      if (picker.immediate) {
        const result = await host.inbox.compose({ ...destination, ...setup }, subject, text);
        if (result.historySaved) show = () => this.mail.sent(result.threadId);
        new Notice(t(result.historySaved ? 'chat.inbox.sent' : 'chat.inbox.historyFailed'));
      } else {
        const id = await host.scheduledPrompts.save({
          ...scheduledTarget(host, destination, setup, isMail), title: subject.trim(), text: text.trim(),
          ...(isMail && { mail: { kind: 'compose' } }),
          ...(picker.repeat ? { repeat: picker.repeat } : { at: picker.at.toISOString() }),
        }, task);
        if (!task) show = () => this.mail.scheduled(id);
      }
    } catch (error) {
      if (!this.modalEl.isConnected) return;
      this.phase = 'ready';
      box.disabled = false;
      new Notice(picker.immediate ? t('chat.inbox.sendFailed') : scheduleError(error, 'chat.scheduled.saveFailed'));
      return;
    }
    if (this.modalEl.isConnected) {
      super.close();
      show?.();
    }
  }

  override close() {
    if (this.phase !== 'sending') super.close();
  }

  override onClose() {
    this.picker?.close(false);
    super.onClose();
    const keep = this.phase !== 'sending' && (this.draft.text || this.draft.subject);
    this.phase = 'closed';
    if (keep && this.setup) this.draft.setup = this.setup.value;
    this.release(keep ? this.draft : undefined);
  }
}
