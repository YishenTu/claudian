import { TFolder } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { renderProjectPicker } from '@/features/chat/scheduled/ProjectPicker';
import { renderRecipientPicker } from '@/features/chat/session-manager/SessionRecipientPicker';
import type { InboxDestination } from '@/features/chat/session-messaging/ChatInbox';
import { t } from '@/i18n/i18n';
import type { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

export function startLabel(kind: 'new_chat' | 'quick_chat') {
  return t(kind === 'quick_chat' ? 'chat.context.quickChat' : 'chat.inbox.newChat');
}

export function renderForwardPicker(
  address: HTMLElement,
  host: ChatFeatureHost,
  menus: ToolbarMenuGroup,
  chats: ReadonlyMap<string, ConversationMeta>,
  current: () => InboxDestination,
  choose: (next: InboxDestination) => void,
  /** A task that agents manage starts one kind of chat, and cannot restore an archived one. */
  only?: 'new_chat' | 'quick_chat',
) {
  let project: HTMLElement | undefined;
  const start = (kind: 'new_chat' | 'quick_chat') => {
    const destination = current();
    if (destination.kind === kind) return;
    choose({ kind, projectId: destination.kind === 'existing' ? undefined : destination.projectId });
    showProject();
  };
  const kinds = only ? [only] : host.settings.enableExperimentalChat ? ['new_chat', 'quick_chat'] as const : ['new_chat'] as const;
  renderRecipientPicker(address, host, menus, {
    current: () => {
      const destination = current();
      if (destination.kind === 'existing') {
        const chat = chats.get(destination.sessionId);
        return { name: chat?.title ?? t('chat.inbox.deleted'), chat };
      }
      return { name: startLabel(destination.kind) };
    },
    chats: () => [...chats.values()].filter(chat => !only || !chat.isArchived),
    starts: kinds.map(kind => ({ label: startLabel(kind), choose: () => start(kind) })),
    chooseChat: sessionId => {
      project?.remove();
      choose({ kind: 'existing', sessionId });
    },
  });
  showProject();

  function showProject() {
    project?.remove();
    const destination = current();
    if (destination.kind === 'existing') return;
    const folders = new Map<string | undefined, Set<string>>();
    if (destination.kind === 'new_chat' && host.settings.enableExperimentalChat) {
      for (const chat of chats.values()) {
        const folder = chat.chatMembership?.taskFolderPath;
        if (!folder || !(host.app.vault.getAbstractFileByPath(folder) instanceof TFolder)) continue;
        const paths = folders.get(chat.projectId) ?? new Set<string>();
        paths.add(folder);
        folders.set(chat.projectId, paths);
      }
    }
    project = renderProjectPicker(address, host, menus, () => {
      const target = current();
      return target.kind === 'existing' ? {} : target;
    }, placement => choose({ kind: destination.kind, ...placement }), folders);
  }
}
