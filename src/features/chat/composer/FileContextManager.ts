import type { TFile } from 'obsidian';

import { isValidSessionMetadataId } from '@/core/bootstrap/storagePaths';
import type { ConversationMeta } from '@/core/types';
import type { Profiles } from '@/core/types/Profile';
import { formatComposerMention } from '@/features/chat/composer/composerMentions';
import { formatComposerWikilink } from '@/features/chat/composer/composerWikilinks';
import { MentionSource } from '@/shared/composer-dropdown/MentionSource';
import type { FolderMentionItem } from '@/shared/mention/types';
import type { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

/**
 * Owns composer mention selection over the shared view cache.
 * Linked content state and presentation belong to LinkedContentController.
 */
export class FileContextManager {
  private readonly mentionSource: MentionSource;

  /** The view-owned provider is required: the view registers and releases its vault listeners. */
  constructor(private readonly mentionDataProvider: VaultMentionDataProvider, sessions?: {
    profiles?: Pick<Profiles, 'list'>;
    getConversationList(): readonly ConversationMeta[];
    getCurrentConversationId(): string | null | undefined;
  }) {
    this.mentionSource = new MentionSource({
      getCachedVaultFolders: () => this.mentionDataProvider.getCachedVaultFolders(),
      getCachedVaultFiles: () => this.mentionDataProvider.getCachedVaultFiles(),
    }, {
      formatVaultFileMention: formatComposerWikilink,
      getProfileItems: () => sessions?.profiles?.list().map(({ id, name, description }) => ({
        id: `profile:${id}`, kind: 'value', label: name, icon: 'user-round', detail: description,
        replacement: formatComposerMention(name, id, 'profile'),
      })) ?? [],
      getSessionItems: sessions ? () => sessions.getConversationList()
        .filter(row => !row.isArchived && !row.isLegacySession && row.hasSessionReference !== false
          && isValidSessionMetadataId(row.id)
          && row.id !== sessions.getCurrentConversationId())
        .map(row => ({
          id: `session:${row.id}`, kind: 'value' as const, label: row.title, icon: 'message-circle-more',
          replacement: formatComposerMention(row.title, row.id, 'session'),
          mtime: row.lastActivityAt,
        })) : undefined,
    });
  }

  getCachedVaultFiles(): readonly TFile[] {
    return this.mentionDataProvider.getCachedVaultFiles();
  }

  getCachedVaultFolders(): readonly FolderMentionItem[] {
    return this.mentionDataProvider.getCachedVaultFolders();
  }

  getMentionSource(): MentionSource {
    return this.mentionSource;
  }

  destroy(): void {
    this.mentionSource.destroy();
  }
}
