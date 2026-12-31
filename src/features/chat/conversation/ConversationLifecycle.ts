import { Notice } from 'obsidian';

import type {
  Conversation,
  ConversationMeta,
  ConversationPlacement,
  ProjectMutations,
  ProjectReader,
} from '@/core/types';
import type { ChatTabManagerHost, ChatViewHost, TabId } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

/** One task in the session list: chats sharing a folder in the same live project, or outside any. */
export interface TaskGroup {
  readonly taskFolderPath: string;
  readonly projectId?: string;
}

/** A session group whose members the lifecycle resolves itself, rather than taking the ones a list showed. */
export type SessionGroup =
  | { readonly kind: 'project'; readonly projectId: string }
  | { readonly kind: 'task'; readonly task: TaskGroup };

type SessionMembership = Readonly<Pick<ConversationMeta, 'projectId' | 'chatMembership'>>;
type LifecycleConversation = SessionMembership & Readonly<Pick<ConversationMeta, 'id' | 'isArchived'>>;

/** Application conversation writes the lifecycle applies after its tab policy. */
export interface ConversationLifecycleStore {
  ensureAllConversationMetadataLoaded(): Promise<void>;
  getConversationList(): readonly LifecycleConversation[];
  deleteConversation(id: string): Promise<void>;
  deleteConversationsIf(
    ids: readonly string[],
    shouldDelete: (conversation: LifecycleConversation) => boolean,
  ): Promise<void>;
  restoreConversation(id: string): Promise<void>;
  setConversationsPlacement(ids: readonly string[], placement: ConversationPlacement): Promise<void>;
  restoreConversations(ids: readonly string[]): Promise<void>;
  restoreConversationsIf(shouldRestore: (conversation: LifecycleConversation) => boolean): Promise<void>;
  archiveProjectIfEmpty(projectId: string): Promise<void>;
  archiveConversationsIf(
    ids: readonly string[],
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
    onCommitted?: () => void,
  ): Promise<number>;
}

/** The session pool operations the lifecycle coordinates with. */
export interface ConversationLifecycleSessions {
  /** The live session, whose pending session messages the lifecycle discards. */
  get(conversationId: string): { readonly mailbox: { clear(): void } | null } | null;
  /** Every live session; drafts among them follow the task they were started in. */
  getAll(): readonly {
    readonly peekModel: { readonly conversationController: { leaveTask(task: TaskGroup): void } } | null;
  }[];
  isRunning(conversationId: string): boolean;
  retire(conversationId: string): Promise<void>;
  whenSettled(conversationId: string): Promise<boolean>;
}

export interface ConversationLifecycleDeps {
  readonly sessions: ConversationLifecycleSessions;
  readonly conversations: ConversationLifecycleStore;
  readonly projects: Pick<ProjectReader, 'get'> & Pick<ProjectMutations, 'setArchived'>;
  readonly views: { getAllViews(): readonly ChatViewHost[] };
}

interface BoundTab {
  readonly manager: ChatTabManagerHost;
  readonly tabId: TabId;
}

export type ArchivableConversation = Readonly<Pick<Conversation, 'id' | 'isPinned' | 'lastActivityAt' | 'projectId'>>;

/**
 * The single owner of archive, restore, pin, project placement, and delete across every chat view. A session
 * counts as running while its runtime has foreground or background work, including without a view. An archived
 * project keeps no active member: it is archived after all of them, and restoring any of them restores it first.
 */
export class ConversationLifecycle {
  constructor(private readonly deps: ConversationLifecycleDeps) {}

  /** Includes session work with no attached tab. */
  isRunning(conversationId: string): boolean {
    return this.deps.sessions.isRunning(conversationId);
  }

  /** Pins or unpins sessions in one batch; pinning affects only the session list. */
  async setPinned(conversationIds: readonly string[], isPinned: boolean): Promise<void> {
    await this.deps.conversations.setConversationsPlacement(conversationIds, { isPinned });
  }

  /**
   * Moves sessions into a live project (`projectId`), out of any (`null`), and pins or unpins them, in one write per
   * session and one list refresh. Omitted fields stay; an unknown project rejects.
   */
  async setPlacement(conversationIds: readonly string[], placement: ConversationPlacement): Promise<void> {
    await this.deps.conversations.setConversationsPlacement(conversationIds, placement);
  }

  /** Archives after closing the session's idle tabs, or restores it without opening one. */
  async setArchived(conversationId: string, isArchived: boolean): Promise<void> {
    if (!isArchived) {
      await this.deps.conversations.restoreConversation(conversationId);
      return;
    }
    if (!await this.#closeTabsBeforeArchive(conversationId)) {
      new Notice(t('chat.lifecycleFeedback.runningArchive'));
      return;
    }
    await this.#archiveAndClear([conversationId], conversation =>
      !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0);
  }

  /** Archives a batch, skipping sessions that are running or reopened before their write. */
  async archive(conversationIds: readonly string[]): Promise<void> {
    await this.#archiveClosing(conversationIds);
  }

  /**
   * Archives a task's idle sessions. A task has no record of its own, so it counts as archived once no active chat is
   * left in it. Unsent drafts then leave the task, as they leave an archived project.
   */
  async archiveTask(task: TaskGroup): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    const isMember = this.#membershipOf({ kind: 'task', task });
    await this.#archiveClosing(this.#memberIds(isMember, false).filter(id => !this.isRunning(id)), isMember, () => {
      if (this.#memberIds(isMember, false).length > 0) return;
      for (const session of this.deps.sessions.getAll()) session.peekModel?.conversationController.leaveTask(task);
    });
  }

  /** Archives every active member, then the project; it stays active when any member is skipped. */
  async archiveProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    const isMember = this.#membershipOf({ kind: 'project', projectId });
    if (await this.#archiveClosing(this.#memberIds(isMember, false), isMember) === 0) {
      await this.deps.conversations.archiveProjectIfEmpty(projectId);
    }
  }

  /** Restores the project, then its archived members. */
  async restoreProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    await this.deps.projects.setArchived(projectId, false);
    await this.restoreGroup({ kind: 'project', projectId });
  }

  /** Restores a group's archived members. */
  async restoreGroup(group: SessionGroup): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    const isMember = this.#membershipOf(group);
    await this.deps.conversations.restoreConversationsIf(conversation => !!conversation.isArchived && isMember(conversation));
  }

  /** A group's archived members, including any the startup scan had not listed yet. */
  async archivedMemberIds(group: SessionGroup): Promise<string[]> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    return this.#memberIds(this.#membershipOf(group), true);
  }

  /**
   * Returns how many sessions were skipped. One that `isMember` no longer accepts at its write left the group and is
   * not counted. `onCommitted` runs before provider sessions are archived to match.
   */
  async #archiveClosing(
    conversationIds: readonly string[],
    isMember: (conversation: SessionMembership) => boolean = () => true,
    onCommitted?: () => void,
  ): Promise<number> {
    const closedIds: string[] = [];
    for (const conversationId of conversationIds) {
      if (await this.#closeTabsBeforeArchive(conversationId)) closedIds.push(conversationId);
    }
    // A session can be reopened or moved while later tabs close; recheck at each archive write.
    const movedIds = new Set<string>();
    const archivedCount = closedIds.length === 0
      ? 0
      : await this.#archiveAndClear(
          closedIds,
          (conversation) => {
            if (!isMember(conversation)) {
              movedIds.add(conversation.id);
              return false;
            }
            return !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0;
          },
          onCommitted,
        );
    const skippedCount = conversationIds.length - archivedCount - movedIds.size;
    if (skippedCount > 0) {
      new Notice(t(skippedCount === 1
        ? 'chat.lifecycleFeedback.archiveSkippedOne'
        : 'chat.lifecycleFeedback.archiveSkippedOther', { count: skippedCount }));
    }
    return skippedCount;
  }

  /** Archives closed sessions whose `shouldArchive` still holds at each write. */
  archiveIf(
    conversationIds: readonly string[],
    shouldArchive: (conversation: ArchivableConversation) => boolean,
  ): Promise<number> {
    return this.#archiveAndClear(conversationIds, conversation =>
      !this.isRunning(conversation.id) && shouldArchive(conversation));
  }

  async #archiveAndClear(
    ids: readonly string[],
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
    onCommitted?: () => void,
  ): Promise<number> {
    try {
      return await this.deps.conversations.archiveConversationsIf(ids, shouldArchive, onCommitted);
    } finally {
      // Persistence may commit part of a batch before failing. Read committed metadata only,
      // outside its write queue, and revalidate so a concurrent restore keeps its mailbox.
      const archived = new Set(this.deps.conversations.getConversationList()
        .filter(conversation => conversation.isArchived).map(conversation => conversation.id));
      for (const id of ids) {
        if (archived.has(id)) this.deps.sessions.get(id)?.mailbox?.clear();
      }
    }
  }

  async restore(conversationIds: readonly string[]): Promise<void> {
    await this.deps.conversations.restoreConversations(conversationIds);
  }

  /** The one membership rule per group, for choosing members and for rechecking them when a change is written. */
  #membershipOf(group: SessionGroup): (conversation: SessionMembership) => boolean {
    if (group.kind === 'project') return conversation => conversation.projectId === group.projectId;
    const { taskFolderPath, projectId } = group.task;
    return conversation => conversation.chatMembership?.taskFolderPath === taskFolderPath
      && this.deps.projects.get(conversation.projectId)?.id === projectId;
  }

  #memberIds(isMember: (conversation: SessionMembership) => boolean, isArchived: boolean): string[] {
    return this.deps.conversations.getConversationList()
      .filter(conversation => !!conversation.isArchived === isArchived && isMember(conversation))
      .map(conversation => conversation.id);
  }

  /**
   * Deletes sessions in order, skipping any whose runtimes are running. Tabs bound to a
   * deleted session are reset by the deletion callback, not here.
   */
  async delete(conversationIds: readonly string[]): Promise<void> {
    let skippedCount = 0;
    for (const conversationId of conversationIds) {
      if (this.isRunning(conversationId)) {
        skippedCount += 1;
        continue;
      }
      await this.deps.conversations.deleteConversation(conversationId);
    }
    this.#noticeSkippedDeletion(conversationIds.length, skippedCount);
  }

  /**
   * Deletes sessions chosen in the archive. One restored since, or moved out of `group`, is kept: the user did not
   * confirm deleting it there.
   */
  async deleteArchived(conversationIds: readonly string[], group?: SessionGroup): Promise<void> {
    const isMember = group ? this.#membershipOf(group) : () => true;
    let skippedCount = 0;
    await this.deps.conversations.deleteConversationsIf(conversationIds, (conversation) => {
      if (!conversation.isArchived || !isMember(conversation)) return false;
      if (!this.isRunning(conversation.id)) return true;
      skippedCount += 1;
      return false;
    });
    this.#noticeSkippedDeletion(conversationIds.length, skippedCount);
  }

  #noticeSkippedDeletion(requestedCount: number, skippedCount: number): void {
    if (skippedCount === 0) return;
    new Notice(requestedCount === 1
      ? t('chat.lifecycleFeedback.runningDelete')
      : t(skippedCount === 1
          ? 'chat.lifecycleFeedback.deleteSkippedOne'
          : 'chat.lifecycleFeedback.deleteSkippedOther', { count: skippedCount }));
  }

  /**
   * Repository deletion callback: returns every view's tabs bound to the record to a blank draft.
   * User deletion skips running sessions, so a running session here is a provider-reported missing
   * session deleted from inside its own turn. That turn is awaiting this callback and returns its
   * unsent input to the composer when it settles; the tabs reset afterwards and carry that input.
   */
  async resetDeletedConversationTabs(conversationId: string): Promise<void> {
    this.deps.sessions.get(conversationId)?.mailbox?.clear();
    if (this.deps.sessions.isRunning(conversationId)) {
      void this.deps.sessions.whenSettled(conversationId)
        .then(settled => settled ? this.#retireDeletedSession(conversationId) : undefined)
        .catch((error: unknown) => {
          new Notice(error instanceof Error ? error.message : t('chat.lifecycleFeedback.deletedCloseFallback'));
        });
      return;
    }
    await this.#retireDeletedSession(conversationId);
  }

  async #retireDeletedSession(conversationId: string): Promise<void> {
    const errors: unknown[] = [];
    for (const manager of this.#managers()) {
      try {
        await manager.resetConversationTabs(conversationId);
      } catch (error) {
        errors.push(error);
      }
    }
    // A tab that failed to reset still shows the session; it is disposed once that tab lets go.
    try { await this.deps.sessions.retire(conversationId); }
    catch (error) { errors.push(error); }
    if (errors.length > 0) {
      const first = errors[0];
      throw first instanceof Error ? first : new Error(String(first));
    }
  }

  /** Closes every tab showing the session; returns false without closing anything when it is running. */
  async #closeTabsBeforeArchive(conversationId: string): Promise<boolean> {
    const boundTabs = this.#boundTabs(conversationId);
    // Running sessions cannot be archived, including detached main and side work.
    if (this.isRunning(conversationId)) return false;

    for (const { manager, tabId } of boundTabs) {
      if (!await manager.closeTab(tabId)) {
        throw new Error('Failed to close the session before archiving');
      }
    }
    return true;
  }

  #boundTabs(conversationId: string): BoundTab[] {
    const boundTabs: BoundTab[] = [];
    for (const manager of this.#managers()) {
      for (const tab of manager.getTabIdentities()) {
        if (tab.conversationId === conversationId) boundTabs.push({ manager, tabId: tab.id });
      }
    }
    return boundTabs;
  }

  #managers(): ChatTabManagerHost[] {
    const managers = new Set<ChatTabManagerHost>();
    for (const view of this.deps.views.getAllViews()) {
      const manager = view.getTabManager();
      if (manager) managers.add(manager);
    }
    return [...managers];
  }
}
