import { Menu, Notice, TFile } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta, SessionManagerOrganization, SessionManagerSort } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getObsidianLanguage } from '@/features/chat/session-manager/ProvisionalNoteNames';
import { createSessionHeaderMenuAction, showMenuAt } from '@/features/chat/session-manager/sessionControls';
import { getConversationModelLabel } from '@/features/chat/utils/conversationModelLabel';
import { t } from '@/i18n/i18n';

export function sessionOrganization(host: ChatFeatureHost): SessionManagerOrganization {
  if (host.settings.enableExperimentalChat) {
    return host.settings.experimentalChatOrganization === 'list' ? 'list' : 'linked-content';
  }
  return host.settings.sessionManagerOrganization === 'linked-content' ? 'linked-content' : 'list';
}

export function sessionSort(host: ChatFeatureHost): SessionManagerSort {
  return host.settings.sessionManagerSort === 'created' ? 'created' : 'last-updated';
}

/** How the session sidebar arranges and describes sessions, for every list that looks like it. */
export function sessionPanelOptions(host: ChatFeatureHost) {
  const organization = sessionOrganization(host);
  return {
    organization,
    groupByRecency: organization === 'list',
    sort: sessionSort(host),
    language: getObsidianLanguage(host.settings.locale),
    contentIsNote: (contentPath: string) => {
      const target = host.app.vault.getAbstractFileByPath(contentPath);
      return target instanceof TFile && target.extension.toLocaleLowerCase() === 'md';
    },
    showOpenStateLabels: false,
    showOpenStateActions: false,
    showMetadataPopover: true,
    showLineageFolds: true,
    pinnedLinkedContentPaths: new Set(host.settings.pinnedLinkedContentPaths ?? []),
    getProviderIcon: (conversation: ConversationMeta) => {
      try {
        return ProviderRegistry.getChatUIConfig(conversation.providerId).getProviderIcon?.();
      } catch {
        return undefined;
      }
    },
    getModelLabel: (conversation: ConversationMeta) => getConversationModelLabel(conversation, host.settings),
  };
}

export function createSessionOptionsMenu(actions: HTMLElement, plugin: ChatFeatureHost): void {
  createSessionHeaderMenuAction(actions, 'ellipsis', t('chat.sessions.options.label'), showOptionsMenu);

  function showOptionsMenu(anchor: HTMLElement, event?: MouseEvent): Menu {
    const menu = new Menu().setUseNativeMenu(false);
    const organization = sessionOrganization(plugin);
    const sort = sessionSort(plugin);

    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.organize'))
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.oneList'))
      .setChecked(organization === 'list')
      .onClick(() => setOrganization('list')));
    menu.addItem(item => item
      .setTitle(plugin.settings.enableExperimentalChat ? t('chat.sessions.options.byTask') : t('chat.sessions.options.byLinkedContent'))
      .setChecked(organization === 'linked-content')
      .onClick(() => setOrganization('linked-content')));
    menu.addSeparator();
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.sortBy'))
      .setIsLabel(true));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.lastActivity'))
      .setChecked(sort === 'last-updated')
      .onClick(() => setSort('last-updated')));
    menu.addItem(item => item
      .setTitle(t('chat.sessions.options.created'))
      .setChecked(sort === 'created')
      .onClick(() => setSort('created')));

    showMenuAt(menu, anchor, event);
    return menu;
  }

  function setOrganization(organization: SessionManagerOrganization): void {
    void plugin.mutateSettings((settings) => {
      if (settings.enableExperimentalChat) settings.experimentalChatOrganization = organization;
      else settings.sessionManagerOrganization = organization;
    })
      .catch(() => new Notice(t('chat.sessions.errors.organize')));
  }

  function setSort(sort: SessionManagerSort): void {
    void plugin.mutateSettings((settings) => {
      settings.sessionManagerSort = sort;
    })
      .catch(() => new Notice(t('chat.sessions.errors.sort')));
  }
}
