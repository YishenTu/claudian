import type { LaterRecipient, NewSessionRecipient, NewSessionSetup } from '@/core/messaging/MailboxFile';
import type { RepeatRule } from '@/core/messaging/RepeatRule';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { readDefaultSetup } from '@/features/chat/scheduled/NewSessionPicker';
import { atMinutes, localDay } from '@/features/chat/scheduled/scheduleDates';
import { SendTimePicker } from '@/features/chat/scheduled/SendTimePicker';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import type { ListedTask } from '@/features/chat/session-messaging/ScheduledTasks';
import { t } from '@/i18n/i18n';

export interface MailNavigation {
  scheduled(id: string): void;
  sent(threadId: string): void;
}

export type DeliveryTime = { at: Date; immediate: boolean; repeat?: RepeatRule };

export function savedTime(task: ListedTask): DeliveryTime {
  return { at: task.at ? new Date(task.at) : new Date(), immediate: false, repeat: task.repeat };
}

/** The kind of chat a task starts. One that agents manage always starts a chat without a task folder. */
export function startKind(host: ChatFeatureHost, chat: NewSessionRecipient['chat'], isMail: boolean): 'new_chat' | 'quick_chat' {
  return chat ?? (!isMail && host.settings.enableExperimentalChat ? 'quick_chat' : 'new_chat');
}

export function savedDestination(host: ChatFeatureHost, task: ListedTask): InboxDestination {
  if ('recipientId' in task) return { kind: 'existing', sessionId: task.recipientId };
  const { projectId, taskFolderPath } = task.newSession;
  return { kind: startKind(host, task.newSession.chat, !!task.mail), projectId, taskFolderPath };
}

export function scheduledTarget(
  host: ChatFeatureHost, destination: InboxDestination, setup?: NewSessionSetup, isMail = true,
): LaterRecipient {
  if (destination.kind === 'existing') return { recipientId: destination.sessionId };
  const chosen = setup ?? readDefaultSetup(host);
  const base = 'profileId' in chosen
    ? { profileId: chosen.profileId, provider: chosen.provider, model: chosen.model, reasoning: chosen.reasoning,
      permissionMode: chosen.permissionMode, projectId: destination.projectId }
    : { provider: chosen.provider, model: chosen.model, reasoning: chosen.reasoning,
      permissionMode: chosen.permissionMode, projectId: destination.projectId };
  if (!isMail) return { newSession: base };
  return destination.kind === 'quick_chat'
    ? { newSession: { ...base, chat: 'quick_chat' } }
    : { newSession: { ...base, chat: 'new_chat', taskFolderPath: destination.taskFolderPath } };
}

/** What a letter for later starts at. */
export function laterTime(): DeliveryTime {
  return { at: atMinutes(localDay(new Date(), 1), 9 * 60), immediate: false };
}

let nextTimeId = 0;

export function mailTime(
  host: ChatFeatureHost, rowEl: HTMLElement, stampHostEl: HTMLElement, saved: DeliveryTime | undefined,
  editing: boolean, allowRepeat: boolean, change: (time: DeliveryTime) => void,
): SendTimePicker {
  const labelEl = rowEl.createSpan({ cls: 'claudian-hidden', text: t('chat.scheduled.sendTime'), attr: { id: `claudian-mail-time-${nextTimeId++}` } });
  const busyDays = new Set<number>();
  try {
    for (const task of host.scheduledPrompts.list()) if (task.at) busyDays.add(localDay(new Date(task.at)).getTime());
  } catch {
    // The calendar is optional. An unreadable schedule must not prevent immediate delivery.
  }
  const { at, immediate, repeat } = saved ?? { ...laterTime(), immediate: true };
  const picker = new SendTimePicker({
    rowEl, labelEl, stampHostEl, keymap: host.app.keymap, busyDays,
    editing, allowRepeat, immediate, at, repeat,
    onChange: () => change({ at: picker.at, repeat: picker.repeat, immediate: picker.immediate }),
  });
  return picker;
}

export function actionLabel(send: HTMLButtonElement, picker: SendTimePicker, editing: boolean) {
  send.setText(t(editing ? 'common.save' : picker.immediate ? 'chat.inbox.send' : 'chat.scheduled.schedule'));
}
