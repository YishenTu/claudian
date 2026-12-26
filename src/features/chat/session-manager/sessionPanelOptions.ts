import { TFile } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta, SessionManagerOrganization, SessionManagerSort } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getObsidianLanguage } from '@/features/chat/session-manager/ProvisionalNoteNames';
import { getConversationModelLabel } from '@/features/chat/utils/conversationModelLabel';

export function sessionOrganization(host: ChatFeatureHost): SessionManagerOrganization {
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
