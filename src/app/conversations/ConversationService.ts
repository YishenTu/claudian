import type {
  ChatContextUpdate,
  ChatParticipants,
  Conversation,
  ConversationCreateInput,
  ConversationMatchFields,
  ConversationMeta,
  ConversationMetadataSnapshot,
  ConversationMutablePatch,
  ConversationPlacement,
  ConversationSummary,
  ProjectMutations,
  ProjectReader,
} from '@/core/types';
import { SerialQueue } from '@/utils/SerialQueue';

import type { PinnedLinkedContentPathCoordinator } from '../settings/PinnedLinkedContentPathCoordinator';
import type { ConversationRepository } from './ConversationRepository';
import type { NativeSessionArchiveSync } from './NativeSessionArchiveSync';
import type { SessionMetadataLoader } from './SessionMetadataLoader';

export interface ConversationServiceDeps {
  readonly repository: ConversationRepository;
  /** Omitted only when this conversation domain has no projects. */
  readonly projects?: Pick<ProjectReader, 'get'> & Pick<ProjectMutations, 'setArchived'>;
  readonly sessionMetadata: Pick<SessionMetadataLoader, 'ensureLoaded' | 'ensureAllLoaded'>;
  readonly pinnedLinkedContentPaths: PinnedLinkedContentPathCoordinator;
  readonly nativeSessionArchives: Pick<NativeSessionArchiveSync, 'sync'>;
  /** Publishes a committed list change; projection failures never roll the commit back. */
  onConversationListChanged(): void;
}

/**
 * Application conversation operations. Mutations go through the repository,
 * then publish one list change; archive state changes are mirrored to native
 * provider sessions after they commit.
 */
export class ConversationService {
  // Creation, Vault renames, placement, restore and final project archive share this ordering point.
  // Tab closure and provider callbacks stay outside it.
  readonly #mutationQueue = new SerialQueue();

  constructor(private readonly deps: ConversationServiceDeps) {}

  notifyConversationListChanged(): void {
    this.deps.onConversationListChanged();
  }

  async createConversation(options?: ConversationCreateInput): Promise<Conversation> {
    const conversation = await this.#orderMutation(() => this.deps.repository.create(options));
    this.notifyConversationListChanged();
    return conversation;
  }

  async assignConversationToCurrentDevice(id: string): Promise<boolean> {
    const assigned = await this.deps.repository.assignToCurrentDevice(id);
    if (assigned) this.notifyConversationListChanged();
    return assigned;
  }

  async deleteConversation(id: string): Promise<void> {
    await this.deps.repository.delete(id);
    this.notifyConversationListChanged();
  }

  /** Deletes the sessions `shouldDelete` accepts, then refreshes views once. */
  async deleteConversationsIf(
    ids: readonly string[],
    shouldDelete: (conversation: ConversationMeta) => boolean,
  ): Promise<void> {
    const requested = new Set(ids);
    let deleting = Promise.resolve();
    // Restores and moves already underway commit first. All are checked before any is removed, because a worker takes
    // its project and task from its orchestrator. Deletion runs feature callbacks, so it finishes outside this order.
    await this.#orderMutation(async () => {
      const eligibleIds = this.getConversationList()
        .filter(conversation => requested.has(conversation.id) && shouldDelete(conversation))
        .map(conversation => conversation.id);
      deleting = this.#mutateConversations(eligibleIds, id => this.deps.repository.delete(id));
    });
    await deleting;
  }

  async renameConversation(id: string, title: string, source?: 'user' | 'fallback'): Promise<void> {
    await this.deps.repository.rename(id, title, source);
    this.notifyConversationListChanged();
  }

  async updateChatContext(id: string, change: ChatContextUpdate): Promise<void> {
    await this.#orderMutation(() => this.deps.repository.updateChatContext(id, change));
    this.notifyConversationListChanged();
  }

  async completeConversationTitleGeneration(id: string, expectedTitle: string, title: string | null): Promise<void> {
    await this.deps.repository.completeTitleGeneration(id, expectedTitle, title);
    this.notifyConversationListChanged();
  }

  /** Publishes only when the update changes what the conversation list shows, not for transcript or usage progress. */
  async updateConversation(
    id: string,
    updates: ConversationMutablePatch,
    options?: { retainHistory?: boolean },
  ): Promise<void> {
    if (await this.deps.repository.update(id, updates, options)) this.notifyConversationListChanged();
  }

  /** One write per conversation and one list refresh; see `ConversationRepository.setPlacement`. */
  async setConversationsPlacement(ids: readonly string[], placement: ConversationPlacement): Promise<void> {
    const { repository, sessionMetadata } = this.deps;
    await this.#orderMutation(async () => {
      if (placement.projectId !== undefined && repository.missingOrchestrators(ids).length) {
        await sessionMetadata.ensureLoaded(ids);
      }
      try {
        await repository.setPlacement(ids, placement);
      } finally {
        this.notifyConversationListChanged();
      }
    });
  }

  async setLinkedContentPinned(contentPath: string, isPinned: boolean): Promise<void> {
    const changed = await this.deps.pinnedLinkedContentPaths.setPinned(contentPath, isPinned);
    if (changed) {
      this.notifyConversationListChanged();
    }
  }

  async restoreConversation(id: string): Promise<void> {
    const changed = await this.#orderMutation(async () => {
      await this.#restoreProjectsOf([id]);
      return this.deps.repository.setArchived(id, false);
    });
    this.notifyConversationListChanged();
    if (changed) await this.deps.nativeSessionArchives.sync([id]);
  }

  restoreConversations(ids: readonly string[]): Promise<void> {
    return this.#restoreAll(() => ids);
  }

  /** Restores the sessions `shouldRestore` accepts once restores and moves already underway commit. */
  restoreConversationsIf(shouldRestore: (conversation: ConversationMeta) => boolean): Promise<void> {
    return this.#restoreAll(() => this.getConversationList().filter(shouldRestore).map(conversation => conversation.id));
  }

  async #restoreAll(selectIds: () => readonly string[]): Promise<void> {
    const restoredIds: string[] = [];
    try {
      await this.#orderMutation(async () => {
        const ids = selectIds();
        await this.#restoreProjectsOf(ids);
        await this.#mutateConversations(ids, async (id) => {
          if (await this.deps.repository.setArchived(id, false)) restoredIds.push(id);
        });
      });
    } finally {
      await this.deps.nativeSessionArchives.sync(restoredIds);
    }
  }

  /** Rechecks membership and holds off new admissions through the durable project archive write. */
  async archiveProjectIfEmpty(projectId: string): Promise<void> {
    await this.#orderMutation(async () => {
      if (this.deps.repository.list().some(record => record.projectId === projectId && !record.isArchived)) return;
      await this.deps.projects?.setArchived(projectId, true);
    });
  }

  async #restoreProjectsOf(conversationIds: readonly string[]): Promise<void> {
    const { repository, projects, sessionMetadata } = this.deps;
    if (repository.missingOrchestrators(conversationIds).length) {
      await sessionMetadata.ensureLoaded(conversationIds);
    }
    if (!projects) return;
    // Unresolved workers have no effective project. Their individual restore rejects without blocking the rest.
    const projectIds = new Set<string>();
    for (const id of conversationIds) {
      const project = projects.get(repository.getSummary(id)?.projectId);
      if (project?.isArchived) projectIds.add(project.id);
    }
    for (const projectId of projectIds) await projects.setArchived(projectId, false);
  }

  #orderMutation<T>(mutate: () => Promise<T>): Promise<T> {
    return this.#mutationQueue.run(mutate);
  }

  /** `onCommitted` runs once every archive is saved, without waiting for provider sessions, which can take a while. */
  async archiveConversationsIf(
    ids: readonly string[],
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
    onCommitted?: () => void,
  ): Promise<number> {
    const archivedIds: string[] = [];
    try {
      await this.#mutateConversations(ids, async (id) => {
        if (await this.deps.repository.archiveIf(id, shouldArchive)) archivedIds.push(id);
      });
      onCommitted?.();
    } finally {
      await this.deps.nativeSessionArchives.sync(archivedIds);
    }
    return archivedIds.length;
  }

  /** Reconciles linked content identity and pinned paths after a Vault rename; publication is the caller's. */
  async applyVaultRename(
    oldPath: string,
    newPath: string,
    includeDescendants: boolean,
  ): Promise<void> {
    // Admit both writes in event order. A delete can arrive while the conversation writes are pending.
    const results = await Promise.allSettled([
      this.#orderMutation(() => this.deps.repository.rewriteLinkedContentPaths(oldPath, newPath, { includeDescendants })),
      this.deps.pinnedLinkedContentPaths.rewritePaths(oldPath, newPath, includeDescendants),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  /** Unpins deleted Vault content; conversations keep their identity for Missing content. */
  async applyVaultDeletion(path: string, includeDescendants: boolean): Promise<void> {
    await this.deps.pinnedLinkedContentPaths.removePaths(path, includeDescendants);
  }

  getConversationById(id: string): Promise<Conversation | null> {
    return this.deps.repository.loadHistory(id);
  }

  loadConversationForSession(id: string): Promise<Conversation | null> {
    return this.deps.repository.loadHistory(id, { forSession: true });
  }

  withRecoveredModel<T>(id: string, accept: (summary: ConversationSummary | null) => Promise<T>): Promise<T> {
    return this.deps.repository.withRecoveredModel(id, accept);
  }

  getReconciledConversation(id: string): Promise<ConversationMetadataSnapshot | null> {
    return this.deps.repository.ensureReconciled(id);
  }

  getConversationSummary(id: string): ConversationSummary | null {
    return this.deps.repository.getSummary(id);
  }

  getConversationMetadata(id: string): ConversationMetadataSnapshot | null {
    return this.deps.repository.getMetadataSync(id);
  }

  getConversationList(): ConversationMeta[] {
    return this.deps.repository.list();
  }

  findConversations(matches: (conversation: ConversationMatchFields) => boolean): ConversationMeta[] {
    return this.deps.repository.find(matches);
  }

  /** One-shot reads join the scan. Known rows remain available if storage is incomplete. */
  async loadConversationList(): Promise<ConversationMeta[]> {
    await this.ensureAllConversationMetadataLoaded().catch(() => undefined);
    return this.getConversationList();
  }

  async loadChatParticipants(
    callerId: string,
    path: string | undefined,
    isRunning: (id: string) => boolean,
  ): Promise<ChatParticipants> {
    const complete = await this.deps.sessionMetadata.ensureAllLoaded('chat-ownership').then(() => true, () => false);
    const result = this.deps.repository.listChatParticipants(callerId, path, isRunning);
    return complete ? result : { ...result, incomplete: true };
  }

  ensureAllConversationMetadataLoaded(): Promise<void> {
    return this.deps.sessionMetadata.ensureAllLoaded();
  }

  async ensureConversationMetadataLoaded(conversationIds: readonly string[]): Promise<void> {
    await this.deps.sessionMetadata.ensureLoaded(conversationIds);
  }

  /** Applies independent per-session writes, then refreshes views once. */
  async #mutateConversations(
    ids: readonly string[],
    mutate: (id: string) => Promise<void>,
  ): Promise<void> {
    const results = await Promise.allSettled(ids.map(mutate));
    this.notifyConversationListChanged();
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
  }
}
