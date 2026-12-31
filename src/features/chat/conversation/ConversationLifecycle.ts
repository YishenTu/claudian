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

/** Application conversation writes the lifecycle applies after its tab policy. */
export interface ConversationLifecycleStore {
  ensureAllConversationMetadataLoaded(): Promise<void>;
  getConversationList(): readonly Pick<ConversationMeta, 'id' | 'isArchived' | 'projectId' | 'chatMembership'>[];
  deleteConversation(id: string): Promise<void>;
  restoreConversation(id: string): Promise<void>;
  setConversationsPlacement(ids: readonly string[], placement: ConversationPlacement): Promise<void>;
  restoreConversations(ids: readonly string[]): Promise<void>;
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
    const { conversations, projects, sessions } = this.deps;
    await conversations.ensureAllConversationMetadataLoaded();
    const activeIds = (): string[] => conversations.getConversationList()
      .filter(conversation => !conversation.isArchived
        && conversation.chatMembership?.taskFolderPath === task.taskFolderPath
        && projects.get(conversation.projectId)?.id === task.projectId)
      .map(conversation => conversation.id);
    await this.#archiveClosing(activeIds().filter(id => !this.isRunning(id)), () => {
      if (activeIds().length > 0) return;
      for (const session of sessions.getAll()) session.peekModel?.conversationController.leaveTask(task);
    });
  }

  /** Archives every active member, then the project; it stays active when any member is skipped. */
  async archiveProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    const memberIds = this.#memberIds(projectId, false);
    if (await this.#archiveClosing(memberIds) === memberIds.length) {
      await this.deps.conversations.archiveProjectIfEmpty(projectId);
    }
  }

  /** Restores the project, then its archived members. */
  async restoreProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    await this.deps.projects.setArchived(projectId, false);
    const memberIds = this.#memberIds(projectId, true);
    if (memberIds.length > 0) await this.deps.conversations.restoreConversations(memberIds);
  }

  /** Returns how many sessions were archived. `onCommitted` runs before provider sessions are archived to match. */
  async #archiveClosing(conversationIds: readonly string[], onCommitted?: () => void): Promise<number> {
    const closedIds: string[] = [];
    for (const conversationId of conversationIds) {
      if (await this.#closeTabsBeforeArchive(conversationId)) closedIds.push(conversationId);
    }
    // A session can be reopened while later tabs close; recheck at each archive write.
    const archivedCount = closedIds.length === 0
      ? 0
      : await this.#archiveAndClear(
          closedIds,
          conversation => !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0,
          onCommitted,
        );
    const skippedCount = conversationIds.length - archivedCount;
    if (skippedCount > 0) {
      new Notice(t(skippedCount === 1
        ? 'chat.lifecycleFeedback.archiveSkippedOne'
        : 'chat.lifecycleFeedback.archiveSkippedOther', { count: skippedCount }));
    }
    return archivedCount;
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

  #memberIds(projectId: string, isArchived: boolean): string[] {
    return this.deps.conversations.getConversationList()
      .filter(conversation => conversation.projectId === projectId && !!conversation.isArchived === isArchived)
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
    if (skippedCount === 0) return;
    new Notice(conversationIds.length === 1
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
