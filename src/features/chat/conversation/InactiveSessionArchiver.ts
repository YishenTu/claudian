import { Notice } from 'obsidian';

import type { ConversationMeta, SessionAutoArchiveAfter } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { SerialQueue } from '@/utils/SerialQueue';

const DAY_MS = 86_400_000;
const AUTO_ARCHIVE_AFTER_DAYS: Record<SessionAutoArchiveAfter, number | null> = {
  off: null,
  '7d': 7,
  '14d': 14,
  '30d': 30,
};

type InactiveSessionArchiverHost = Pick<
  ChatFeatureHost,
  'settings' | 'getConversationList' | 'getWorkspaceConversationIds'
> & {
  readonly projects: Pick<ChatFeatureHost['projects'], 'get'>;
  readonly conversationLifecycle: Pick<ChatFeatureHost['conversationLifecycle'], 'archiveIf'>;
};

/**
 * Archives unpinned sessions that have been inactive past the configured threshold. Sessions in a project are
 * skipped unless the user includes them.
 */
export class InactiveSessionArchiver {
  private readonly queue = new SerialQueue();
  private disposed = false;

  constructor(
    private readonly host: InactiveSessionArchiverHost,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Starts a run from a trigger that cannot await it; failures surface as a notice. */
  request(): void {
    if (this.disposed) return;
    void this.run().catch(() => {
      new Notice(t('chat.lifecycleFeedback.autoFailed'));
    });
  }

  /** Stops accepting triggers; a run already admitted finishes on its own. */
  dispose(): void {
    this.disposed = true;
  }

  /** Serialized so overlapping triggers never archive from a stale list. */
  run(): Promise<void> {
    return this.queue.run(() => this.archiveInactive());
  }

  private async archiveInactive(): Promise<void> {
    const after = this.host.settings.sessionAutoArchiveAfter ?? 'off';
    const days = AUTO_ARCHIVE_AFTER_DAYS[after] ?? null;
    if (days === null) return;

    const cutoff = this.now().getTime() - days * DAY_MS;
    const includeProjectSessions = this.host.settings.sessionAutoArchiveProjectSessions === true;
    const isEligible = (
      conversation: Readonly<Pick<ConversationMeta, 'id' | 'isPinned' | 'lastActivityAt' | 'projectId'>>,
      openIds: ReadonlySet<string>,
    ): boolean => (
      !conversation.isPinned
      && conversation.lastActivityAt < cutoff
      && !openIds.has(conversation.id)
      && (includeProjectSessions || this.host.projects.get(conversation.projectId) === null)
    );
    const openIds = this.host.getWorkspaceConversationIds();
    const candidateIds = this.host.getConversationList()
      .filter(conversation => !conversation.isArchived && isEligible(conversation, openIds))
      .map(conversation => conversation.id);
    if (candidateIds.length === 0) return;

    // Eligibility is rechecked at each write so pending pins or newly opened tabs win.
    const archivedCount = await this.host.conversationLifecycle.archiveIf(
      candidateIds,
      conversation => isEligible(conversation, this.host.getWorkspaceConversationIds()),
    );
    if (archivedCount === 0) return;
    new Notice(t(archivedCount === 1
      ? 'chat.lifecycleFeedback.autoOne'
      : 'chat.lifecycleFeedback.autoOther', { count: archivedCount }));
  }
}
